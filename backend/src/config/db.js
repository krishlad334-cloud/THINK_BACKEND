const mongoose = require('mongoose');

let listenersRegistered = false;

const DEFAULT_DB_NAME = 'OverThink';
const DEFAULT_LOCAL_MONGO_URI = 'mongodb://127.0.0.1:27017/overthink';
const LOCAL_MONGO_URI_REGEX = /^mongodb:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i;
const MONGO_URI_PARTS_REGEX = /^(mongodb(?:\+srv)?:\/\/)([^/?#]+)(.*)$/i;
const PERCENT_ENCODED_TOKEN_REGEX = /(%[0-9A-Fa-f]{2})/g;

/**
 * Percent-encode credential parts (username/password) without double-encoding existing %XX sequences.
 */
const encodeCredentialComponent = (value) =>
  String(value || '')
    .split(PERCENT_ENCODED_TOKEN_REGEX)
    .map((segment) => (/^%[0-9A-Fa-f]{2}$/.test(segment) ? segment : encodeURIComponent(segment)))
    .join('');

/**
 * Strip surrounding whitespace/quotes from a raw URI env var without mutating characters.
 */
const cleanRawUri = (rawUri) =>
  String(rawUri || '')
    .trim()
    .replace(/^(['"])(.*)\1$/, '$2')
    .trim();

/**
 * Normalize a MongoDB URI from environment variables.
 * Automatically percent-encodes unescaped '@' or reserved characters in credentials.
 */
const normalizeMongoUri = (rawUri) => {
  const trimmed = cleanRawUri(rawUri);
  if (!trimmed) return '';

  const match = trimmed.match(MONGO_URI_PARTS_REGEX);
  if (!match) return trimmed;

  const [, scheme, authority, suffix] = match;
  const lastAtIndex = authority.lastIndexOf('@');
  if (lastAtIndex === -1) return trimmed;

  const userInfo = authority.slice(0, lastAtIndex);
  const hosts = authority.slice(lastAtIndex + 1);
  const colonIndex = userInfo.indexOf(':');

  if (colonIndex === -1) {
    return `${scheme}${encodeCredentialComponent(userInfo)}@${hosts}${suffix}`;
  }

  const username = userInfo.slice(0, colonIndex);
  const password = userInfo.slice(colonIndex + 1);
  return `${scheme}${encodeCredentialComponent(username)}:${encodeCredentialComponent(password)}@${hosts}${suffix}`;
};

/**
 * Resolve raw configured MongoDB URI before credential encoding (useful for placeholder checks).
 */
const getRawMongoUri = () => cleanRawUri(process.env.MONGO_URI || process.env.MONGODB_URI || '');

/**
 * Resolve and normalize the MongoDB connection URI from environment variables.
 * Supports MONGO_URI (primary) and MONGODB_URI (MongoDB Atlas onboarding default).
 */
const getMongoUri = () => normalizeMongoUri(getRawMongoUri());

/**
 * Resolve local MongoDB fallback URI for non-production development environments.
 */
const getLocalFallbackUri = () =>
  normalizeMongoUri(process.env.LOCAL_MONGO_URI || process.env.MONGO_LOCAL_URI || DEFAULT_LOCAL_MONGO_URI);

/**
 * Check whether the configured MongoDB URI points to a local loopback host.
 */
const isLocalMongoUri = (uri) => LOCAL_MONGO_URI_REGEX.test(normalizeMongoUri(uri));

/**
 * Determine whether the URI omits an explicit database name path.
 * Works for both mongodb+srv:// and multi-host mongodb:// URIs.
 */
const hasMissingDbName = (uri) => {
  const normalized = normalizeMongoUri(uri);
  const match = normalized.match(MONGO_URI_PARTS_REGEX);
  if (!match) return false;

  const suffix = match[3] || '';
  const pathOnly = suffix.split(/[?#]/)[0];
  return !pathOnly || pathOnly === '/';
};

const registerConnectionListeners = () => {
  if (listenersRegistered) return;
  listenersRegistered = true;

  mongoose.connection.on('error', (err) => {
    console.error('MongoDB runtime error:', err.message);
  });

  mongoose.connection.on('disconnected', () => {
    console.warn('MongoDB disconnected.');
  });

  mongoose.connection.on('reconnected', () => {
    console.log('MongoDB reconnected.');
  });
};

const buildConnectOptions = (uri, overrideDbName = null) => {
  const options = {
    serverSelectionTimeoutMS: 10000,
    connectTimeoutMS: 10000,
    socketTimeoutMS: 45000,
    heartbeatFrequencyMS: 10000,
    maxIdleTimeMS: 60000,
    maxPoolSize: 10,
    retryWrites: true,
    retryReads: true,
  };

  if (overrideDbName) {
    options.dbName = overrideDbName;
  } else if (hasMissingDbName(uri)) {
    options.dbName = DEFAULT_DB_NAME;
  }

  return options;
};

/**
 * Avoid MongoDB error 13297 (DatabaseDifferCase) when an existing database differs only by case
 * (for example, local `overthink` vs URI `/OverThink`).
 */
const resolveExistingDbCase = async (uri, conn) => {
  try {
    const currentName = conn.connection.name;
    if (!currentName) return conn;

    const result = await conn.connection.db
      .admin()
      .listDatabases({ nameOnly: true, authorizedDatabases: true });

    const matched = (result?.databases || []).find(
      (db) => db?.name && db.name.toLowerCase() === currentName.toLowerCase() && db.name !== currentName
    );

    if (!matched) return conn;

    console.warn(
      `MongoDB database "${matched.name}" already exists with different casing than "${currentName}". Switching to "${matched.name}" to avoid DatabaseDifferCase errors.`
    );
    await mongoose.disconnect();
    return await mongoose.connect(uri, buildConnectOptions(uri, matched.name));
  } catch (_err) {
    // Restricted Atlas users without listDatabases privileges safely skip this check.
    return conn;
  }
};

const safeDisconnect = async () => {
  try {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
  } catch (_err) {
    // Ignore cleanup disconnect errors
  }
};

const logFailureHint = (err, uri, onRender, isProd) => {
  const localUri = isLocalMongoUri(uri);

  if (onRender && localUri) {
    console.error(
      'Hint: MONGO_URI points to localhost/127.0.0.1 on Render, where no local MongoDB server exists. Set MONGO_URI in Render Environment Variables to your mongodb+srv:// Atlas URI.'
    );
  } else if (onRender || isProd) {
    console.error(
      'Hint: Verify MONGO_URI on Render uses your mongodb+srv:// Atlas URI (not localhost), your cluster is active (not paused), and MongoDB Atlas Network Access allows 0.0.0.0/0.'
    );
  } else if (localUri && String(err.message).includes('ECONNREFUSED')) {
    console.error(
      'Hint: Local MongoDB is not running on 127.0.0.1:27017. Start the local MongoDB service/process, or set MONGO_URI to your mongodb+srv:// Atlas URI.'
    );
  } else if (!localUri) {
    console.error(
      'Hint: MongoDB Atlas rejected or timed out the connection. Ensure your current IP (or 0.0.0.0/0 for Render) is allowed in Atlas Network Access and the cluster is active.'
    );
  }
};

const connectWithUri = async (uri) => {
  await safeDisconnect();
  let conn = await mongoose.connect(uri, buildConnectOptions(uri));
  conn = await resolveExistingDbCase(uri, conn);
  return conn;
};

const connectDB = async ({ exitOnFailure = true } = {}) => {
  const uri = getMongoUri();

  if (!uri) {
    console.error('FATAL: MONGO_URI (or MONGODB_URI) is not set in environment variables.');
    process.exit(1);
  }

  registerConnectionListeners();

  const onRender = Boolean(process.env.RENDER);
  const isProd = process.env.NODE_ENV === 'production';

  try {
    mongoose.set('strictQuery', true);

    const conn = await connectWithUri(uri);
    const portPart = conn.connection.port ? `:${conn.connection.port}` : '';
    console.log(`MongoDB connected: ${conn.connection.host}${portPart}/${conn.connection.name}`);

    return conn;
  } catch (err) {
    await safeDisconnect();
    console.error('MongoDB connection failed:', err.message);
    logFailureHint(err, uri, onRender, isProd);

    const canTryLocalFallback =
      !onRender &&
      !isProd &&
      !isLocalMongoUri(uri) &&
      process.env.ALLOW_LOCAL_DB_FALLBACK !== 'false';

    if (canTryLocalFallback) {
      const localFallbackUri = getLocalFallbackUri();
      console.warn(`Attempting development fallback to local MongoDB (${localFallbackUri})...`);
      try {
        const fallbackConn = await connectWithUri(localFallbackUri);
        const portPart = fallbackConn.connection.port ? `:${fallbackConn.connection.port}` : '';
        console.log(
          `MongoDB connected (local fallback): ${fallbackConn.connection.host}${portPart}/${fallbackConn.connection.name}`
        );
        return fallbackConn;
      } catch (fallbackErr) {
        await safeDisconnect();
        console.error('Local MongoDB fallback also failed:', fallbackErr.message);
      }
    }

    if (exitOnFailure) {
      process.exit(1);
    }
    throw err;
  }
};

connectDB.getRawMongoUri = getRawMongoUri;
connectDB.getMongoUri = getMongoUri;
connectDB.getLocalFallbackUri = getLocalFallbackUri;
connectDB.isLocalMongoUri = isLocalMongoUri;
connectDB.normalizeMongoUri = normalizeMongoUri;

module.exports = connectDB;
