const mongoose = require('mongoose');

let listenersRegistered = false;

const DEFAULT_DB_NAME = 'OverThink';
const LOCAL_MONGO_URI_REGEX = /^mongodb:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i;
const MONGO_URI_PARTS_REGEX = /^(mongodb(?:\+srv)?:\/\/)([^/?#]+)(.*)$/i;
const PERCENT_ENCODED_TOKEN_REGEX = /(%[0-9A-Fa-f]{2})/g;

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

const getRawMongoUri = () => cleanRawUri(process.env.MONGO_URI || process.env.MONGODB_URI || '');

const getMongoUri = () => normalizeMongoUri(getRawMongoUri());

const isLocalMongoUri = (uri) => LOCAL_MONGO_URI_REGEX.test(normalizeMongoUri(uri));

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

const connectDB = async ({ exitOnFailure = true } = {}) => {
  const rawUri = getRawMongoUri();
  const uri = getMongoUri();

  if (!uri) {
    const err = new Error('MONGO_URI (or MONGODB_URI) is not set in environment variables.');
    console.error('FATAL:', err.message);
    if (exitOnFailure) process.exit(1);
    throw err;
  }

  if (!/^mongodb(?:\+srv)?:\/\//i.test(uri)) {
    const err = new Error('MONGO_URI must start with "mongodb://" or "mongodb+srv://".');
    console.error('FATAL:', err.message);
    if (exitOnFailure) process.exit(1);
    throw err;
  }

  if (/<username>|<password>|<cluster-host>|%3Cusername%3E|%3Cpassword%3E|%3Ccluster-host%3E/i.test(rawUri)) {
    const err = new Error(
      'MONGO_URI still contains placeholder text (<username>, <password>, or <cluster-host>).'
    );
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
    if (process.env.RENDER && isLocalMongoUri(uri)) {
      console.error(
        'Hint: MONGO_URI points to localhost/127.0.0.1 on Render. Set MONGO_URI to your mongodb+srv:// Atlas URI.'
      );
    } else if (!isLocalMongoUri(uri)) {
      console.error(
        'Hint: Check MongoDB Atlas Network Access (allow your IP or 0.0.0.0/0), cluster status, and database credentials.'
      );
    }

    if (exitOnFailure) {
      process.exit(1);
    }
    throw error;
  }
};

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
connectDB.isLocalMongoUri = isLocalMongoUri;

module.exports = connectDB;
