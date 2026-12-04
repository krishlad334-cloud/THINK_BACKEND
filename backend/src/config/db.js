const mongoose = require('mongoose');

let listenersRegistered = false;

const DEFAULT_DB_NAME = 'OverThink';
const LOCAL_MONGO_URI_REGEX = /^mongodb:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i;
const MONGO_SCHEME_REGEX = /^(mongodb(?:\+srv)?:\/\/)(.+)$/i;
const MONGO_AUTHORITY_HOST_REGEX =
  /^(?:localhost|\[::1\]|[0-9]{1,3}(?:\.[0-9]{1,3}){3}|[A-Za-z0-9.-]+\.[A-Za-z]{2,})(?::\d+)?(?:,(?:localhost|\[::1\]|[0-9]{1,3}(?:\.[0-9]{1,3}){3}|[A-Za-z0-9.-]+\.[A-Za-z]{2,})(?::\d+)?)*$/;
const PERCENT_ENCODED_TOKEN_REGEX = /(%[0-9A-Fa-f]{2})/g;

const splitMongoUriParts = (uri) => {
  const schemeMatch = uri.match(MONGO_SCHEME_REGEX);
  if (!schemeMatch) return null;

  const [, scheme, rest] = schemeMatch;
  const lastAtIndex = rest.lastIndexOf('@');

  if (lastAtIndex !== -1) {
    const afterAt = rest.slice(lastAtIndex + 1);
    const suffixMatch = afterAt.match(/^([^/?#]+)(.*)$/);
    if (suffixMatch && MONGO_AUTHORITY_HOST_REGEX.test(suffixMatch[1])) {
      return {
        scheme,
        userInfo: rest.slice(0, lastAtIndex),
        hosts: suffixMatch[1],
        suffix: suffixMatch[2] || '',
      };
    }
  }

  const noAuthMatch = rest.match(/^([^/?#]+)(.*)$/);
  if (!noAuthMatch) return null;
  return {
    scheme,
    userInfo: null,
    hosts: noAuthMatch[1],
    suffix: noAuthMatch[2] || '',
  };
};

const encodeCredentialComponent = (value) =>
  String(value || '')
    .split(PERCENT_ENCODED_TOKEN_REGEX)
    .map((segment) => (/^%[0-9A-Fa-f]{2}$/.test(segment) ? segment : encodeURIComponent(segment)))
    .join('');

const cleanRawUri = (rawUri) =>
  String(rawUri || '')
    .trim()
    .replace(/^(['"])(.*)\1$/, '$2')
    .trim();

/**
 * Percent-encodes MongoDB URI username/password components while preserving valid escapes.
 */
const normalizeMongoUri = (rawUri) => {
  const trimmed = cleanRawUri(rawUri);
  if (!trimmed) return '';

  const parts = splitMongoUriParts(trimmed);
  if (!parts || parts.userInfo === null) return trimmed;

  const { scheme, userInfo, hosts, suffix } = parts;
  const colonIndex = userInfo.indexOf(':');

  if (colonIndex === -1) {
    return `${scheme}${encodeCredentialComponent(userInfo)}@${hosts}${suffix}`;
  }

  const username = userInfo.slice(0, colonIndex);
  const password = userInfo.slice(colonIndex + 1);
  return `${scheme}${encodeCredentialComponent(username)}:${encodeCredentialComponent(password)}@${hosts}${suffix}`;
};

const getRawMongoUri = () => cleanRawUri(process.env.MONGO_URI || process.env.MONGODB_URI || '');

const getMongoUri = () => normalizeMongoUri(getRawMongoUri());

const isLocalMongoUri = (uri) => LOCAL_MONGO_URI_REGEX.test(normalizeMongoUri(uri));

const hasMissingDbName = (uri) => {
  const normalized = normalizeMongoUri(uri);
  const parts = splitMongoUriParts(normalized);
  if (!parts) return false;

  const pathOnly = parts.suffix.split(/[?#]/)[0];
  return !pathOnly || pathOnly === '/';
};

/**
 * Validates that MONGO_URI is present, well-formed, and contains no example placeholders.
 */
const validateMongoConfig = () => {
  const rawUri = getRawMongoUri();
  const uri = getMongoUri();

  if (!uri) {
    throw new Error('MONGO_URI (or MONGODB_URI) is not set in environment variables.');
  }

  if (!/^mongodb(?:\+srv)?:\/\//i.test(uri)) {
    throw new Error('MONGO_URI must start with "mongodb://" or "mongodb+srv://".');
  }

  if (/<username>|<password>|<cluster-host>|%3Cusername%3E|%3Cpassword%3E|%3Ccluster-host%3E/i.test(rawUri)) {
    throw new Error(
      'MONGO_URI still contains placeholder text (<username>, <password>, or <cluster-host>).'
    );
  }

  if (process.env.RENDER && isLocalMongoUri(uri)) {
    throw new Error(
      'MONGO_URI points to localhost/127.0.0.1 on Render. Set MONGO_URI to your mongodb+srv:// Atlas URI.'
    );
  }

  return uri;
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

/**
 * Establishes a Mongoose connection to MongoDB using validated configuration.
 */
const connectDB = async ({ exitOnFailure = true } = {}) => {
  let uri;
  try {
    uri = validateMongoConfig();
  } catch (err) {
    console.error('FATAL:', err.message);
    if (exitOnFailure) process.exit(1);
    throw err;
  }

  registerConnectionListeners();

  try {
    mongoose.set('strictQuery', true);

    const options = {
      serverSelectionTimeoutMS: 10000,
      connectTimeoutMS: 10000,
      socketTimeoutMS: 45000,
      maxPoolSize: 10,
      retryWrites: true,
      retryReads: true,
    };

    if (hasMissingDbName(uri)) {
      options.dbName = DEFAULT_DB_NAME;
    }

    const conn = await mongoose.connect(uri, options);
    const portPart = conn.connection.port ? `:${conn.connection.port}` : '';
    console.log(`MongoDB connected: ${conn.connection.host}${portPart}/${conn.connection.name}`);
    return conn;
  } catch (error) {
    console.error('MongoDB Connection Failed:', error.message);
    if (!isLocalMongoUri(uri)) {
      console.error(
        'Hint: Check MongoDB Atlas Network Access (allow your IP or 0.0.0.0/0 for Render), cluster status, and database credentials.'
      );
    }

    if (exitOnFailure) {
      process.exit(1);
    }
    throw error;
  }
};

/**
 * Gracefully disconnects Mongoose when the process shuts down.
 */
const closeDB = async () => {
  try {
    if (mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
      console.log('MongoDB connection closed.');
    }
  } catch (err) {
    console.error('Error closing MongoDB connection:', err.message);
  }
};

connectDB.closeDB = closeDB;
connectDB.getMongoUri = getMongoUri;
connectDB.normalizeMongoUri = normalizeMongoUri;
connectDB.hasMissingDbName = hasMissingDbName;
connectDB.isLocalMongoUri = isLocalMongoUri;
connectDB.validateMongoConfig = validateMongoConfig;

module.exports = connectDB;
