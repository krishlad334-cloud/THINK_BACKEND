const mongoose = require('mongoose');

let listenersRegistered = false;

const LOCAL_MONGO_URI_REGEX = /^mongodb:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i;

/**
 * Resolve the MongoDB connection URI from environment variables.
 * Supports MONGO_URI (primary) and MONGODB_URI (MongoDB Atlas onboarding default).
 */
const getMongoUri = () => String(process.env.MONGO_URI || process.env.MONGODB_URI || '').trim();

/**
 * Check whether the configured MongoDB URI points to a local loopback host.
 */
const isLocalMongoUri = (uri) => LOCAL_MONGO_URI_REGEX.test(String(uri || '').trim());

/**
 * Determine whether the URI omits an explicit database name path.
 */
const hasMissingDbName = (uri) => {
  try {
    const parsed = new URL(uri);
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
    };
    if (hasMissingDbName(uri)) {
      connectOptions.dbName = 'overthink';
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

module.exports = connectDB;
