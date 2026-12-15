const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

const app = require('../src/app');
const { resolveProviderConfigs } = require('../src/services/aiTranscribeService');
const AuthSession = require('../src/models/AuthSession');
const Notification = require('../src/models/Notification');
const Thought = require('../src/models/Thought');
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

const clearAiProviderKeys = () => {
  for (const key of [
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'GOOGLE_AI_API_KEY',
    'GENAI_API_KEY',
    'GEMINI_KEY',
    'AI_API_KEY',
    'VITE_GEMINI_API_KEY',
    'GROQ_API_KEY',
    'GROQ_KEY',
    'OPENAI_API_KEY',
    'OPENAI_KEY',
    'AI_TRANSCRIBE_PROVIDER',
  ]) {
    delete process.env[key];
  }
};

describe('POST /api/ai/transcribe Speech-to-Text', () => {
  it('exposes unauthenticated boolean configuration status on GET /api/ai/transcribe/status and /api/health', async () => {
    clearAiProviderKeys();

    const emptyStatus = await requestApp('/api/ai/transcribe/status');
    assert.equal(emptyStatus.status, 200);
    assert.equal(emptyStatus.json.success, true);
    assert.deepEqual(emptyStatus.json.data, {
      geminiConfigured: false,
      groqConfigured: false,
      openaiConfigured: false,
    });

    process.env.VITE_GEMINI_API_KEY = 'secret_vite_gemini_value_never_expose';
    process.env.GROQ_KEY = 'secret_groq_value_never_expose';

    const configuredStatus = await requestApp('/api/ai/transcribe/status');
    assert.equal(configuredStatus.status, 200);
    assert.deepEqual(configuredStatus.json.data, {
      geminiConfigured: true,
      groqConfigured: true,
      openaiConfigured: false,
    });
    assert.equal(configuredStatus.text.includes('secret_vite_gemini_value_never_expose'), false);
    assert.equal(configuredStatus.text.includes('secret_groq_value_never_expose'), false);

    const healthRes = await requestApp('/api/health');
    assert.equal(healthRes.status, 200);
    assert.deepEqual(healthRes.json.data.aiTranscribe, {
      geminiConfigured: true,
      groqConfigured: true,
      openaiConfigured: false,
    });
    assert.equal(healthRes.text.includes('secret_vite_gemini_value_never_expose'), false);
  });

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
    clearAiProviderKeys();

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

    // Omitting mimeType with raw base64 defaults to audio/m4a -> audio/mp4 for Gemini
    const omittedMimeRes = await requestApp('/api/ai/transcribe', {
      method: 'POST',
      headers,
      body: JSON.stringify({ dataBase64: audioBase64 }),
    });
    assert.equal(omittedMimeRes.status, 200);
    assert.equal(capturedGeminiBody.contents[0].parts[1].inlineData.mimeType, 'audio/mp4');

    // Network/provider failure returns clean 502 JSON without crashing
    stubMethod(global, 'fetch', async (url, opts) => {
      if (String(url).includes('generativelanguage.googleapis.com')) {
        throw new Error('ECONNRESET');
      }
      return originalFetch(url, opts);
    });
    const networkErrRes = await requestApp('/api/ai/transcribe', {
      method: 'POST',
      headers,
      body: JSON.stringify({ mimeType: 'audio/ogg;codecs=opus', dataBase64: audioBase64 }),
    });
    assert.equal(networkErrRes.status, 502);
    assert.equal(networkErrRes.json.success, false);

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

  it('supports alternate provider env keys and falls back automatically when a provider fails', async () => {
    const { headers } = setupAuthStubs();
    clearAiProviderKeys();

    process.env.AI_API_KEY = 'alt_gemini_key';
    process.env.GROQ_KEY = 'alt_groq_key';
    process.env.OPENAI_KEY = 'alt_openai_key';

    assert.deepEqual(
      resolveProviderConfigs().map((c) => c.provider),
      ['gemini', 'groq', 'openai']
    );

    const originalFetch = global.fetch;
    const callOrder = [];
    stubMethod(global, 'fetch', async (url, opts) => {
      const target = String(url);
      if (target.includes('generativelanguage.googleapis.com')) {
        callOrder.push('gemini');
        return { ok: false, status: 429, text: async () => 'Quota exceeded' };
      }
      if (target.includes('api.groq.com')) {
        callOrder.push('groq');
        assert.equal(opts.headers.Authorization, 'Bearer alt_groq_key');
        return { ok: false, status: 400, text: async () => 'Unsupported format' };
      }
      if (target.includes('api.openai.com')) {
        callOrder.push('openai');
        assert.equal(opts.headers.Authorization, 'Bearer alt_openai_key');
        return {
          ok: true,
          status: 200,
          json: async () => ({ text: '  Haan bilkul, fallback kaam kar gaya.  ' }),
        };
      }
      return originalFetch(url, opts);
    });

    const res = await requestApp('/api/ai/transcribe', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        mimeType: 'audio/x-m4a;codecs=mp4a.40.2',
        dataBase64: `data:audio/x-m4a;base64,${Buffer.from('m4a-bytes').toString('base64')}`,
      }),
    });

    assert.deepEqual(callOrder, ['gemini', 'groq', 'openai']);
    assert.equal(res.status, 200);
    assert.equal(res.json.success, true);
    assert.deepEqual(res.json.data, { text: 'Haan bilkul, fallback kaam kar gaya.' });
  });

  it('supports Groq/OpenAI Whisper fallback when configured', async () => {
    const { headers } = setupAuthStubs();
    clearAiProviderKeys();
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

    // 1. Base64 uploads across supported audio MIME types normalize to type: 'audio'
    for (const mime of [
      'audio/m4a',
      'audio/mp4',
      'audio/x-m4a',
      'audio/aac',
      'audio/webm',
      'audio/ogg',
      'audio/mpeg',
      'audio/wav',
    ]) {
      const ext = mime.split('/')[1].replace('x-', '').replace('mpeg', 'mp3');
      const res = await requestApp('/api/uploads', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          name: `clip.${ext}`,
          mimeType: mime,
          dataBase64: audioBytes.toString('base64'),
        }),
      });
      assert.equal(res.status, 201);
      assert.equal(res.json.success, true);
      assert.equal(res.json.data.upload.type, 'audio');
      assert.ok(res.json.data.upload.id);
      assert.ok(res.json.data.upload.size);
      assert.ok(res.json.data.upload.url.startsWith('/uploads/'));
    }

    // Also normalize video/webm with type: 'audio' hint (browser MediaRecorder voice note)
    const mediaRecorderRes = await requestApp('/api/uploads', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        name: 'voice-note.webm',
        mimeType: 'video/webm;codecs=opus',
        type: 'audio',
        dataBase64: audioBytes.toString('base64'),
      }),
    });
    assert.equal(mediaRecorderRes.status, 201);
    assert.equal(mediaRecorderRes.json.data.upload.type, 'audio');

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

    // 4b. HEAD returns headers without body
    const headRes = await requestApp(uploadUrl, { method: 'HEAD' });
    assert.equal(headRes.status, 200);
    assert.equal(headRes.headers.get('accept-ranges'), 'bytes');
    assert.equal(headRes.headers.get('content-type'), 'audio/mp4');
    assert.equal(headRes.headers.get('content-length'), '16');
    assert.equal(headRes.buffer.length, 0);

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

describe('POST /api/thoughts Simplified Composer Compatibility', () => {
  it('treats category, solverType, and urgency as optional when omitted, null, empty, or General Consultation', async () => {
    const { headers, userId } = setupAuthStubs();
    const createdPayloads = [];

    stubMethod(Notification, 'create', async () => null);
    stubMethod(Thought, 'create', async (doc) => {
      createdPayloads.push(doc);
      return {
        _id: new mongoose.Types.ObjectId(),
        ...doc,
        toJSON() {
          return { _id: this._id, ...doc };
        },
      };
    });

    for (const categoryInput of [undefined, null, '', '   ', 'null', 'General', 'General Consultation']) {
      const body = {
        message: 'Quick voice-note thought from simplified composer',
        solverType: '',
        urgency: null,
        attachments: [
          {
            name: 'voice-note.m4a',
            size: '16 B',
            type: 'audio',
            url: '/uploads/507f1f77bcf86cd799439099',
          },
        ],
      };
      if (categoryInput !== undefined) {
        body.category = categoryInput;
      }

      const res = await requestApp('/api/thoughts', {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
      });

      assert.equal(res.status, 201);
      assert.equal(res.json.success, true);
      assert.equal(res.json.data.thought.category, 'other');
      assert.equal(res.json.data.thought.solverType, 'human');
      assert.equal(res.json.data.thought.urgency, 'Standard');
      assert.equal(String(res.json.data.thought.user._id), String(userId));
    }

    assert.equal(createdPayloads.length, 7);
    assert.ok(createdPayloads.every((doc) => doc.category === 'other'));
  });
});
