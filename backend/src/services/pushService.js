/**
 * Safe, non-blocking background push notification dispatcher.
 * Supports Expo Push API (https://exp.host/--/api/v2/push/send),
 * optional firebase-admin (when credentials & package exist), and
 * legacy FCM_SEND_URL HTTP endpoints. Fails silently when unconfigured.
 */
const mongoose = require('mongoose');
const User = require('../models/User');
const { isUserOnline } = require('../realtime/ioRegistry');

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
const EXPO_TOKEN_REGEX = /^(?:ExponentPushToken|ExpoPushToken)\[[^\]]+\]$/;

let firebaseAdminApp = null;
let firebaseAdminInitAttempted = false;

const isExpoToken = (token) => EXPO_TOKEN_REGEX.test(String(token || '').trim());

const getFirebaseMessaging = () => {
  if (firebaseAdminApp) {
    try {
      return firebaseAdminApp.messaging();
    } catch {
      return null;
    }
  }
  if (firebaseAdminInitAttempted) return null;
  firebaseAdminInitAttempted = true;

  const rawJson = String(process.env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  const projectId = String(process.env.FIREBASE_PROJECT_ID || '').trim();
  const clientEmail = String(process.env.FIREBASE_CLIENT_EMAIL || '').trim();
  const privateKey = String(process.env.FIREBASE_PRIVATE_KEY || '')
    .replace(/\\n/g, '\n')
    .trim();

  if (!rawJson && !(projectId && clientEmail && privateKey)) {
    return null;
  }

  let serviceAccount = null;
  try {
    serviceAccount = rawJson
      ? JSON.parse(rawJson)
      : { projectId, clientEmail, privateKey };
  } catch (err) {
    console.warn('[PushService] Invalid FIREBASE_SERVICE_ACCOUNT_JSON ignored:', err.message);
    return null;
  }

  try {
    // Optional peer dependency: only loaded when credentials are configured
    // eslint-disable-next-line global-require
    const admin = require('firebase-admin');
    firebaseAdminApp =
      admin.apps && admin.apps.length > 0
        ? admin.apps[0]
        : admin.initializeApp({
            credential: admin.credential.cert(serviceAccount),
          });
    return firebaseAdminApp.messaging();
  } catch {
    return null;
  }
};

const collectUserTokens = async (userId, preloadedUser = null) => {
  let userDoc = preloadedUser;

  const hasPreloadedTokens =
    userDoc &&
    (Array.isArray(userDoc.pushTokens) || Array.isArray(userDoc.fcmTokens));

  if (!hasPreloadedTokens && userId) {
    const isStubbedFind = User.findById !== mongoose.Model.findById;
    if (mongoose.connection.readyState === 1 || isStubbedFind) {
      try {
        const query = User.findById(userId);
        userDoc =
          query && typeof query.select === 'function'
            ? await query.select('+pushTokens +fcmTokens')
            : await query;
      } catch {
        userDoc = null;
      }
    }
  }

  const expoTokens = new Set();
  const fcmTokens = new Set();

  if (Array.isArray(userDoc?.pushTokens)) {
    userDoc.pushTokens.forEach((entry) => {
      const token = String(typeof entry === 'string' ? entry : entry?.token || '').trim();
      if (!token) return;
      if (isExpoToken(token) || entry?.provider === 'expo') {
        expoTokens.add(token);
      } else {
        fcmTokens.add(token);
      }
    });
  }

  if (Array.isArray(userDoc?.fcmTokens)) {
    userDoc.fcmTokens.forEach((rawToken) => {
      const token = String(rawToken || '').trim();
      if (!token) return;
      if (isExpoToken(token)) {
        expoTokens.add(token);
      } else {
        fcmTokens.add(token);
      }
    });
  }

  return {
    expoTokens: [...expoTokens],
    fcmTokens: [...fcmTokens],
  };
};

const stringifyDataValues = (data = {}) => {
  const out = {};
  Object.entries(data || {}).forEach(([k, v]) => {
    if (v === undefined || v === null) return;
    out[String(k)] = typeof v === 'string' ? v : String(v);
  });
  return out;
};

const sendViaExpoPush = async (expoTokens, { title, body, data, priority, channelId }) => {
  if (!expoTokens.length || typeof fetch !== 'function') return { sent: 0 };

  const headers = {
    Accept: 'application/json',
    'Accept-encoding': 'gzip, deflate',
    'Content-Type': 'application/json',
  };
  const accessToken = String(process.env.EXPO_ACCESS_TOKEN || '').trim();
  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }

  const messages = expoTokens.map((to) => ({
    to,
    sound: 'default',
    title: String(title || 'OverThink'),
    body: String(body || ''),
    data: data || {},
    priority: priority === 'high' ? 'high' : 'default',
    ...(channelId ? { channelId } : {}),
  }));

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  if (typeof timeout.unref === 'function') timeout.unref();

  try {
    const response = await fetch(EXPO_PUSH_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(messages),
      signal: controller.signal,
    });
    return { sent: response.ok ? expoTokens.length : 0, status: response.status };
  } catch {
    return { sent: 0 };
  } finally {
    clearTimeout(timeout);
  }
};

const sendViaFcm = async (fcmTokens, { title, body, data, priority, channelId }) => {
  if (!fcmTokens.length) return { sent: 0 };

  const messaging = getFirebaseMessaging();
  if (messaging) {
    try {
      const response = await messaging.sendEachForMulticast({
        tokens: fcmTokens,
        notification: {
          title: String(title || 'OverThink'),
          body: String(body || ''),
        },
        data: stringifyDataValues(data),
        android: {
          priority: priority === 'high' ? 'high' : 'normal',
          ...(channelId ? { notification: { channelId, sound: 'default' } } : {}),
        },
        apns: {
          headers: {
            'apns-priority': priority === 'high' ? '10' : '5',
          },
          payload: {
            aps: {
              sound: 'default',
            },
          },
        },
      });
      return { sent: Number(response?.successCount) || 0 };
    } catch {
      // Fall through to legacy FCM_SEND_URL if configured
    }
  }

  const endpoint = String(process.env.FCM_SEND_URL || '').trim();
  const accessToken = String(
    process.env.FCM_ACCESS_TOKEN || process.env.FCM_SERVER_KEY || ''
  ).trim();
  if (!endpoint || !accessToken || typeof fetch !== 'function') {
    return { sent: 0 };
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  if (typeof timeout.unref === 'function') timeout.unref();

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        registration_ids: fcmTokens,
        priority: priority === 'high' ? 'high' : 'normal',
        notification: {
          title: String(title || 'OverThink'),
          body: String(body || ''),
          sound: 'default',
        },
        data: stringifyDataValues(data),
      }),
      signal: controller.signal,
    });
    return { sent: response.ok ? fcmTokens.length : 0 };
  } catch {
    return { sent: 0 };
  } finally {
    clearTimeout(timeout);
  }
};

/**
 * Dispatches a push notification to an offline user via Expo Push API and/or FCM.
 * Never throws so callers remain non-blocking.
 */
const dispatchPushNotification = async ({
  userId,
  user = null,
  title,
  body,
  data = {},
  priority = 'default',
  channelId = 'default',
  onlyWhenOffline = true,
}) => {
  try {
    const targetId = String(userId || user?._id || '').trim();
    if (!targetId) return { skipped: true, reason: 'missing_user' };

    if (onlyWhenOffline && isUserOnline(targetId)) {
      return { skipped: true, reason: 'user_online' };
    }

    const { expoTokens, fcmTokens } = await collectUserTokens(targetId, user);
    if (expoTokens.length === 0 && fcmTokens.length === 0) {
      return { skipped: true, reason: 'no_tokens' };
    }

    const [expoResult, fcmResult] = await Promise.all([
      sendViaExpoPush(expoTokens, { title, body, data, priority, channelId }),
      sendViaFcm(fcmTokens, { title, body, data, priority, channelId }),
    ]);

    return {
      skipped: false,
      expoSent: expoResult.sent,
      fcmSent: fcmResult.sent,
    };
  } catch {
    return { skipped: true, reason: 'dispatch_error' };
  }
};

module.exports = {
  EXPO_PUSH_URL,
  isExpoToken,
  dispatchPushNotification,
};
