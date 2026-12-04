const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const connectDB = require('../src/config/db');
const { validateStartupEnv } = require('../src/config/env');
const { normalizeOriginEntry, isOriginAllowed } = require('../src/config/cors');

const envSnapshot = { ...process.env };

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in envSnapshot)) delete process.env[key];
  }
  Object.assign(process.env, envSnapshot);
});

describe('Database URI & Config Validation', () => {
  it('encodes special characters in MongoDB credentials without breaking valid escapes', () => {
    const raw = 'mongodb+srv://admin:p@ss#word%20!@cluster0.mongodb.net/OverThink?retryWrites=true';
    const normalized = connectDB.normalizeMongoUri(raw);
    assert.equal(
      normalized,
      'mongodb+srv://admin:p%40ss%23word%20!@cluster0.mongodb.net/OverThink?retryWrites=true'
    );
  });

  it('detects missing database path in MongoDB URIs', () => {
    assert.equal(connectDB.hasMissingDbName('mongodb+srv://user:pass@cluster.mongodb.net/?retryWrites=true'), true);
    assert.equal(connectDB.hasMissingDbName('mongodb+srv://user:pass@cluster.mongodb.net/OverThink'), false);
  });

  it('rejects placeholder, missing, invalid-scheme, and Render localhost URIs', () => {
    delete process.env.MONGO_URI;
    delete process.env.MONGODB_URI;
    assert.throws(() => connectDB.validateMongoConfig(), /not set/);

    process.env.MONGO_URI = 'http://localhost:27017/OverThink';
    assert.throws(() => connectDB.validateMongoConfig(), /must start with/);

    process.env.MONGO_URI = 'mongodb+srv://<username>:<password>@<cluster-host>/OverThink';
    assert.throws(() => connectDB.validateMongoConfig(), /placeholder text/);

    process.env.MONGO_URI = 'mongodb://127.0.0.1:27017/OverThink';
    process.env.RENDER = 'true';
    assert.throws(() => connectDB.validateMongoConfig(), /localhost\/127\.0\.0\.1 on Render/);
  });
});

describe('Startup Env Validation', () => {
  it('rejects missing or placeholder JWT_SECRET and accepts strong secret', () => {
    delete process.env.JWT_SECRET;
    assert.throws(() => validateStartupEnv(), /JWT_SECRET is not set/);

    process.env.JWT_SECRET = 'replace_with_a_strong_random_secret';
    assert.throws(() => validateStartupEnv(), /example placeholder/);

    process.env.JWT_SECRET = 'a'.repeat(64);
    process.env.PORT = '6000';
    const cfg = validateStartupEnv();
    assert.equal(cfg.port, 6000);
    assert.equal(cfg.host, '0.0.0.0');
  });
});

describe('CORS Configuration', () => {
  it('normalizes configured origin URLs and allows expected origins', () => {
    assert.equal(normalizeOriginEntry('"https://think-here.vercel.app/"'), 'https://think-here.vercel.app');
    assert.equal(isOriginAllowed('https://think-here.vercel.app'), true);
    assert.equal(isOriginAllowed('https://think-here-git-feat-ui.vercel.app'), true);
    assert.equal(isOriginAllowed('http://192.168.1.42:5173'), true);
    assert.equal(isOriginAllowed('https://evil.example.com'), false);
  });

  it('blocks null origin in production while allowing non-production', () => {
    process.env.NODE_ENV = 'development';
    assert.equal(isOriginAllowed('null'), true);

    process.env.NODE_ENV = 'production';
    assert.equal(isOriginAllowed('null'), false);
  });
});
