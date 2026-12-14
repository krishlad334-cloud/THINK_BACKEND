const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

const app = require('../src/app');
const AuthSession = require('../src/models/AuthSession');
const Upload = require('../src/models/Upload');
const User = require('../src/models/User');
const sessionManager = require('../src/utils/sessionManager');

const originalMethods = [];
const envSnapshot = { ...process.env };

const stubMethod = (target, key, impl) => {
  originalMethods.push({ target, key, original: target[key] });
  target[key] = impl;
};

afterEach(() => {
  while (originalMethods.length > 0) {
    const { target, key, original } = originalMethods.pop();
    target[key] = original;
  }
  for (const key of Object.keys(process.env)) {
    if (!(key in envSnapshot)) delete process.env[key];
  }
  Object.assign(process.env, envSnapshot);
});

const requestApp = async (path, { method = 'GET', headers = {}, body = null } = {}) => {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers,
      body,
    });
    const arrayBuffer = await response.arrayBuffer();
    const buf = Buffer.from(arrayBuffer);
    const text = buf.toString('utf8');
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: response.status, headers: response.headers, buffer: buf, text, json };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
};

const setupAuthStubs = (secretKey = 'test_voice_transcribe_secret_1234567890') => {
  process.env.JWT_SECRET = secretKey;
  stubMethod(mongoose.connection, 'readyState', 1);

  const userId = new mongoose.Types.ObjectId();
  const sid = '8'.repeat(48);
  const tabSecret = 'voice-tab-secret-1234567890';
  const token = jwt.sign({ id: String(userId), role: 'user', sid }, secretKey);

  stubMethod(AuthSession, 'findOne', async () => ({
    _id: new mongoose.Types.ObjectId(),
    sid,
    user: userId,
    tabBound: true,
    tabSecretHash: sessionManager.hashTabSecret(tabSecret),
    isActive: true,
    revokedAt: null,
    expiresAt: new Date(Date.now() + 60000),
    lastActivityAt: new Date(),
  }));
  stubMethod(User, 'findById', async () => ({ _id: userId, name: 'Voice User', role: 'user' }));

  return {
    userId,
    headers: {
      Authorization: `Bearer ${token}`,
      'X-Tab-Secret': tabSecret,
      'X-Session-Id': sid,
      'Content-Type': 'application/json',
    },
  };
};

describe('POST /api/ai/transcribe Speech-to-Text', () => {
  it('requires authentication and validates base64 / size bounds cleanly', async () => {
    const { headers } = setupAuthStubs();

    const unauth = await requestApp('/api/ai/transcribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dataBase64: Buffer.from('abc').toString('base64') }),
    });
    assert.equal(unauth.status, 401);

    const missing = await requestApp('/api/ai/transcribe', {
      method: 'POST',
      headers,
      body: JSON.stringify({ mimeType: 'audio/webm' }),
    });
    assert.equal(missing.status, 400);
    assert.equal(missing.json.success, false);

    const invalidBase64 = await requestApp('/api/ai/transcribe', {
      method: 'POST',
      headers,
      body: JSON.stringify({ dataBase64: '!!!not-base64!!!', mimeType: 'audio/webm' }),
    });
    assert.equal(invalidBase64.status, 400);

    // > 15 MB decoded rejected with 400
    const over15Mb = Buffer.alloc(15 * 1024 * 1024 + 8, 65).toString('base64');
    const tooBig = await requestApp('/api/ai/transcribe', {
      method: 'POST',
      headers,
      body: JSON.stringify({ dataBase64: over15Mb, mimeType: 'audio/webm' }),
    });
    assert.equal(tooBig.status, 400);
    assert.equal(tooBig.json.success, false);
  });

  it('returns 503 when AI keys are missing and transcribes via Gemini with codec stripping', async () => {
    const { headers } = setupAuthStubs();
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_AI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.GROQ_API_KEY;
    delete process.env.OPENAI_API_KEY;

    const audioBase64 = Buffer.from('sample-audio-bytes').toString('base64');
    const unconfiguredRes = await requestApp('/api/ai/transcribe', {
      method: 'POST',
      headers,
      body: JSON.stringify({ mimeType: 'audio/webm;codecs=opus', dataBase64: audioBase64 }),
    });
    assert.equal(unconfiguredRes.status, 503);
    assert.equal(unconfiguredRes.json.success, false);

    // Configure Gemini key and stub outbound Gemini API call
    process.env.GEMINI_API_KEY = 'fake_gemini_key_123';
    const originalFetch = global.fetch;
    let capturedGeminiBody = null;
    stubMethod(global, 'fetch', async (url, opts) => {
      if (String(url).includes('generativelanguage.googleapis.com')) {
        capturedGeminiBody = JSON.parse(opts.body);
        return {
          ok: true,
          status: 200,
          json: async () => ({
            candidates: [
              {
                content: {
                  parts: [{ text: '  Hello, mujhe thoda guidance chahiye.  ' }],
                },
              },
            ],
          }),
        };
      }
      return originalFetch(url, opts);
    });

    const dataUrl = `data:audio/x-m4a;codecs=mp4a.40.2;base64,${audioBase64}`;
    const okRes = await requestApp('/api/ai/transcribe', {
      method: 'POST',
      headers,
      body: JSON.stringify({ mimeType: 'audio/x-m4a;codecs=mp4a.40.2', dataBase64: dataUrl }),
    });
    assert.equal(okRes.status, 200);
    assert.equal(okRes.json.success, true);
    assert.deepEqual(okRes.json.data, { text: 'Hello, mujhe thoda guidance chahiye.' });
    assert.equal(
      capturedGeminiBody.contents[0].parts[1].inlineData.mimeType,
      'audio/mp4'
    );
    assert.equal(capturedGeminiBody.contents[0].parts[1].inlineData.data, audioBase64);

    // Also verify >10MB JSON body passes Express 25mb body parser cleanly (11MB decoded ~14.7MB base64)
    const elevenMbBase64 = Buffer.alloc(11 * 1024 * 1024, 66).toString('base64');
    const largeOkRes = await requestApp('/api/ai/transcribe', {
      method: 'POST',
      headers,
      body: JSON.stringify({ mimeType: 'audio/webm;codecs=opus', dataBase64: elevenMbBase64 }),
    });
    assert.equal(largeOkRes.status, 200);
    assert.equal(capturedGeminiBody.contents[0].parts[1].inlineData.mimeType, 'audio/webm');

    // Rate limited 429 from AI returns clean 503 JSON
    stubMethod(global, 'fetch', async (url, opts) => {
      if (String(url).includes('generativelanguage.googleapis.com')) {
        return { ok: false, status: 429, text: async () => 'Rate limit' };
      }
      return originalFetch(url, opts);
    });
    const rateLimitedRes = await requestApp('/api/ai/transcribe', {
      method: 'POST',
      headers,
      body: JSON.stringify({ mimeType: 'audio/ogg', dataBase64: audioBase64 }),
    });
    assert.equal(rateLimitedRes.status, 503);
    assert.equal(rateLimitedRes.json.success, false);
  });

  it('supports Groq/OpenAI Whisper fallback when configured', async () => {
    const { headers } = setupAuthStubs();
    delete process.env.GEMINI_API_KEY;
    process.env.GROQ_API_KEY = 'fake_groq_key_123';

    const originalFetch = global.fetch;
    let calledGroq = false;
    stubMethod(global, 'fetch', async (url, opts) => {
      if (String(url).includes('api.groq.com')) {
        calledGroq = true;
        assert.equal(opts.headers.Authorization, 'Bearer fake_groq_key_123');
        return {
          ok: true,
          status: 200,
          json: async () => ({ text: 'Whisper transcript result' }),
        };
      }
      return originalFetch(url, opts);
    });

    const res = await requestApp('/api/ai/transcribe', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        mimeType: 'audio/mpeg',
        dataBase64: Buffer.from('mp3-bytes').toString('base64'),
      }),
    });
    assert.equal(calledGroq, true);
    assert.equal(res.status, 200);
    assert.equal(res.json.data.text, 'Whisper transcript result');
  });
});

describe('Multipart Audio Uploads, Range Streaming & CORS', () => {
  it('accepts multipart/form-data audio uploads, base64 audio/aac & audio/wav, and serves 206 byte ranges', async () => {
    const { headers } = setupAuthStubs();
    const audioBytes = Buffer.from('0123456789ABCDEF');
    const savedDocs = [];

    stubMethod(Upload, 'create', async (doc) => {
      const created = { _id: new mongoose.Types.ObjectId(), ...doc };
      savedDocs.push(created);
      return created;
    });
    stubMethod(Upload, 'findById', async (id) =>
      savedDocs.find((d) => String(d._id) === String(id)) || null
    );

    // 1. Base64 audio/aac and audio/wav
    for (const mime of ['audio/aac', 'audio/wav']) {
      const res = await requestApp('/api/uploads', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          name: `clip.${mime === 'audio/aac' ? 'aac' : 'wav'}`,
          mimeType: mime,
          dataBase64: audioBytes.toString('base64'),
        }),
      });
      assert.equal(res.status, 201);
      assert.equal(res.json.data.upload.type, 'audio');
    }

    // 2. Multipart/form-data upload (binary audio/x-m4a)
    const boundary = '----OverThinkTestBoundary12345';
    const multipartBody = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="voice-note.m4a"\r\nContent-Type: audio/x-m4a\r\n\r\n`
      ),
      audioBytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);

    const multipartHeaders = { ...headers };
    multipartHeaders['Content-Type'] = `multipart/form-data; boundary=${boundary}`;

    const mpRes = await requestApp('/api/uploads', {
      method: 'POST',
      headers: multipartHeaders,
      body: multipartBody,
    });
    assert.equal(mpRes.status, 201);
    assert.equal(mpRes.json.success, true);
    assert.equal(mpRes.json.data.upload.type, 'audio');
    assert.equal(mpRes.json.data.upload.name, 'voice-note.m4a');
    const uploadUrl = mpRes.json.data.upload.url;

    // 3. Full GET sets Accept-Ranges: bytes and audio/mp4 Content-Type
    const fullGet = await requestApp(`/api${uploadUrl}`);
    assert.equal(fullGet.status, 200);
    assert.equal(fullGet.headers.get('accept-ranges'), 'bytes');
    assert.equal(fullGet.headers.get('content-type'), 'audio/mp4');
    assert.equal(fullGet.headers.get('content-length'), '16');
    assert.equal(fullGet.buffer.toString('utf8'), '0123456789ABCDEF');

    // 4. Range GET returns 206 Partial Content with Content-Range
    const rangeGet = await requestApp(uploadUrl, {
      headers: { Range: 'bytes=0-4' },
    });
    assert.equal(rangeGet.status, 206);
    assert.equal(rangeGet.headers.get('content-range'), 'bytes 0-4/16');
    assert.equal(rangeGet.headers.get('content-length'), '5');
    assert.equal(rangeGet.buffer.toString('utf8'), '01234');

    // 5. Out-of-bounds range returns 416
    const badRangeGet = await requestApp(uploadUrl, {
      headers: { Range: 'bytes=50-60' },
    });
    assert.equal(badRangeGet.status, 416);

    // 6. CORS preflight allows Range header and exposes Content-Range
    const preflight = await requestApp(uploadUrl, {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://think-here.vercel.app',
        'Access-Control-Request-Method': 'GET',
        'Access-Control-Request-Headers': 'Authorization, Content-Type, Range',
      },
    });
    assert.equal(preflight.status, 204);
    assert.ok(
      (preflight.headers.get('access-control-allow-headers') || '').toLowerCase().includes('range')
    );
    assert.ok(
      (preflight.headers.get('access-control-expose-headers') || '')
        .toLowerCase()
        .includes('content-range')
    );
  });
});
