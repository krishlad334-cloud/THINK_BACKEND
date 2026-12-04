/**
 * Startup environment configuration and validation helpers.
 */
const DEFAULT_PORT = 5000;
const DEFAULT_HOST = '0.0.0.0';

const getJwtSecret = () => String(process.env.JWT_SECRET || '').trim();

/**
 * Validates required startup environment variables before binding the HTTP server.
 * @throws {Error} When JWT_SECRET is missing or still uses a placeholder value.
 */
const validateStartupEnv = () => {
  const jwtSecret = getJwtSecret();

  if (!jwtSecret) {
    throw new Error(
      'JWT_SECRET is not set in environment variables. Set JWT_SECRET before starting the server.'
    );
  }

  if (jwtSecret.startsWith('replace_with_')) {
    throw new Error(
      'JWT_SECRET still uses an example placeholder. Set a strong random JWT_SECRET before starting the server.'
    );
  }

  if (process.env.NODE_ENV === 'production' && jwtSecret.length < 32) {
    console.warn(
      'WARNING: JWT_SECRET is shorter than 32 characters in production. Rotate it to a 64+ character random secret.'
    );
  }

  return {
    port: Number(process.env.PORT) || DEFAULT_PORT,
    host: DEFAULT_HOST,
    nodeEnv: process.env.NODE_ENV || 'development',
    jwtSecret,
  };
};

module.exports = {
  DEFAULT_PORT,
  DEFAULT_HOST,
  getJwtSecret,
  validateStartupEnv,
};
