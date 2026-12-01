const mongoose = require('mongoose');

let listenersRegistered = false;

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
  const uri = process.env.MONGO_URI;

  if (!uri || !String(uri).trim()) {
    console.error('FATAL: MONGO_URI is not set in environment variables.');
    process.exit(1);
  }

  registerConnectionListeners();

  try {
    mongoose.set('strictQuery', true);

    const conn = await mongoose.connect(uri, {
      serverSelectionTimeoutMS: 10000,
    });

    const portPart = conn.connection.port ? `:${conn.connection.port}` : '';
    console.log(`MongoDB connected: ${conn.connection.host}${portPart}/${conn.connection.name}`);

    return conn;
  } catch (err) {
    console.error('MongoDB connection failed:', err.message);
    if (process.env.NODE_ENV === 'production') {
      console.error(
        'Hint: Verify MONGO_URI on Render uses your mongodb+srv:// Atlas URI (not localhost) and MongoDB Atlas Network Access allows 0.0.0.0/0.'
      );
    }
    if (exitOnFailure) {
      process.exit(1);
    }
    throw err;
  }
};

module.exports = connectDB;
