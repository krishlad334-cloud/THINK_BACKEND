const mongoose = require('mongoose');

let listenersRegistered = false;

const DEFAULT_DB_NAME = 'OverThink';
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
 * Normalize a MongoDB URI from environment variables.
 * Automatically percent-encodes unescaped '@' or reserved characters in credentials.
 */
const normalizeMongoUri = (rawUri) => {
  const trimmed = String(rawUri || '')
    .trim()
    .replace(/^(['"])(.*)\1$/, '$2')
    .trim();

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
 * Resolve and normalize the MongoDB connection URI from environment variables.
 * Supports MONGO_URI (primary) and MONGODB_URI (MongoDB Atlas onboarding default).
 */
const getMongoUri = () => normalizeMongoUri(process.env.MONGO_URI || process.env.MONGODB_URI || '');

/**
 * Check whether the configured MongoDB URI points to a local loopback host.
 */
const isLocalMongoUri = (uri) => LOCAL_MONGO_URI_REGEX.test(normalizeMongoUri(uri));

/**
 * Determine whether the URI omits an explicit database name path.
 */
const hasMissingDbName = (uri) => {
  try {
    const parsed = new URL(normalizeMongoUri(uri));
    return !parsed.pathname || parsed.pathname === '/';
  } catch (_err) {
    return false;
  }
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

const connectDB = async ({ exitOnFailure = true } = {}) => {
  const uri = getMongoUri();

  if (!uri) {
    console.error('FATAL: MONGO_URI (or MONGODB_URI) is not set in environment variables.');
    process.exit(1);
  }

  registerConnectionListeners();

  try {
    mongoose.set('strictQuery', true);

    const connectOptions = {
      serverSelectionTimeoutMS: 10000,
      socketTimeoutMS: 45000,
      heartbeatFrequencyMS: 10000,
      maxIdleTimeMS: 60000,
      maxPoolSize: 10,
      retryWrites: true,
      retryReads: true,
    };
    if (hasMissingDbName(uri)) {
      connectOptions.dbName = DEFAULT_DB_NAME;
    }

    const conn = await mongoose.connect(uri, connectOptions);

    const portPart = conn.connection.port ? `:${conn.connection.port}` : '';
    console.log(`MongoDB connected: ${conn.connection.host}${portPart}/${conn.connection.name}`);

    return conn;
  } catch (err) {
    console.error('MongoDB connection failed:', err.message);

    const onRender = Boolean(process.env.RENDER);
    const isProd = process.env.NODE_ENV === 'production';
    const localUri = isLocalMongoUri(uri);

    if (onRender && localUri) {
      console.error(
        'Hint: MONGO_URI points to localhost/127.0.0.1 on Render, where no local MongoDB server exists. Set MONGO_URI in Render Environment Variables to your mongodb+srv:// Atlas URI.'
      );
    } else if (onRender || isProd) {
      console.error(
        'Hint: Verify MONGO_URI on Render uses your mongodb+srv:// Atlas URI (not localhost) and MongoDB Atlas Network Access allows 0.0.0.0/0.'
      );
    } else if (localUri && String(err.message).includes('ECONNREFUSED')) {
      console.error(
        'Hint: Local MongoDB is not running on 127.0.0.1:27017. Start the local MongoDB service/task, or set MONGO_URI to your mongodb+srv:// Atlas URI.'
      );
    }

    if (exitOnFailure) {
      process.exit(1);
    }
    throw err;
  }
};

connectDB.getMongoUri = getMongoUri;
connectDB.isLocalMongoUri = isLocalMongoUri;
connectDB.normalizeMongoUri = normalizeMongoUri;

module.exports = connectDB;
