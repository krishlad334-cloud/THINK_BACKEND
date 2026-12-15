/**
 * Speech-to-text transcription service supporting Gemini multimodal audio,
 * Groq Whisper, and OpenAI Whisper via native Node 20+ fetch/FormData.
 */
const { AppError } = require('../middleware/errorHandler');

const MAX_TRANSCRIBE_BYTES = 15 * 1024 * 1024;
const PROVIDER_TIMEOUT_MS = 45000;

const ALLOWED_TRANSCRIBE_MIMES = new Set([
  'audio/m4a',
  'audio/mp4',
  'audio/x-m4a',
  'audio/webm',
  'audio/ogg',
  'audio/mpeg',
  'audio/mp3',
  'audio/wav',
  'audio/x-wav',
  'audio/aac',
  'audio/opus',
  'audio/flac',
  'video/webm',
]);

const MIME_FOR_AI_MAP = {
  'audio/m4a': 'audio/mp4',
  'audio/x-m4a': 'audio/mp4',
  'audio/mp3': 'audio/mpeg',
  'audio/x-wav': 'audio/wav',
  'audio/opus': 'audio/ogg',
  'video/webm': 'audio/webm',
};

const EXT_BY_MIME = {
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/aac': 'aac',
  'audio/flac': 'flac',
};

const TRANSCRIPTION_PROMPT =
  'Transcribe the spoken audio verbatim. Support English, Hindi, and Hinglish naturally. Output ONLY the clean transcript text with no extra commentary, labels, timestamps, or markdown formatting. If the audio is silent or has no speech, output an empty string.';

const stripMimeCodecs = (rawMime) =>
  String(rawMime || '')
    .split(';')[0]
    .trim()
    .toLowerCase();

const parseAudioBase64Input = ({ dataBase64, mimeType }) => {
  const rawData = typeof dataBase64 === 'string' ? dataBase64.trim() : '';
  if (!rawData) {
    throw new AppError('Audio dataBase64 is required.', 400);
  }

  const dataUrlMatch = rawData.match(/^data:([^;,]+)(?:;[^;,]+)*;base64,(.*)$/is);
  const inferredMime = dataUrlMatch ? stripMimeCodecs(dataUrlMatch[1]) : '';
  const rawRequested = stripMimeCodecs(mimeType);
  const requestedMime =
    rawRequested === 'null' || rawRequested === 'undefined' ? '' : rawRequested;
  const effectiveRequested =
    requestedMime === 'application/octet-stream' && inferredMime ? '' : requestedMime;
  const baseMime = effectiveRequested || inferredMime || 'audio/m4a';

  if (!baseMime.startsWith('audio/') && !ALLOWED_TRANSCRIBE_MIMES.has(baseMime)) {
    throw new AppError(`Unsupported audio mimeType '${baseMime}'.`, 400);
  }

  const base64MarkerIndex = rawData.indexOf(';base64,');
  const base64Body = dataUrlMatch
    ? dataUrlMatch[2]
    : base64MarkerIndex !== -1
      ? rawData.slice(base64MarkerIndex + 8)
      : rawData;

  const compactBase64 = base64Body.replace(/\s+/g, '');
  if (!compactBase64 || !/^[A-Za-z0-9+/=]+$/.test(compactBase64)) {
    throw new AppError('Audio dataBase64 must be a valid base64 string.', 400);
  }

  const buffer = Buffer.from(compactBase64, 'base64');
  if (!buffer || buffer.length === 0) {
    throw new AppError('Audio dataBase64 could not be decoded.', 400);
  }
  if (buffer.length > MAX_TRANSCRIBE_BYTES) {
    throw new AppError('Audio clip exceeds the 15 MB transcription limit.', 400);
  }

  const normalizedMime = MIME_FOR_AI_MAP[baseMime] || baseMime;
  return {
    buffer,
    cleanBase64: compactBase64,
    originalMime: baseMime,
    normalizedMime,
  };
};

const cleanTranscriptText = (rawText) => {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return '';
  return trimmed
    .replace(/^```(?:text|txt|markdown)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
};

const firstNonEmptyEnv = (...names) => {
  for (const name of names) {
    const val = String(process.env[name] || '').trim();
    if (val && !val.startsWith('replace_with_')) return val;
  }
  return '';
};

const resolveProviderKeys = () => ({
  geminiKey: firstNonEmptyEnv(
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'GOOGLE_AI_API_KEY',
    'GENAI_API_KEY',
    'GEMINI_KEY',
    'AI_API_KEY',
    'VITE_GEMINI_API_KEY'
  ),
  groqKey: firstNonEmptyEnv('GROQ_API_KEY', 'GROQ_KEY'),
  openaiKey: firstNonEmptyEnv('OPENAI_API_KEY', 'OPENAI_KEY'),
});

const getTranscribeProviderStatus = () => {
  const { geminiKey, groqKey, openaiKey } = resolveProviderKeys();
  return {
    geminiConfigured: Boolean(geminiKey),
    groqConfigured: Boolean(groqKey),
    openaiConfigured: Boolean(openaiKey),
  };
};

const resolveProviderConfigs = () => {
  const { geminiKey, groqKey, openaiKey } = resolveProviderKeys();

  const preferred = String(process.env.AI_TRANSCRIBE_PROVIDER || '')
    .trim()
    .toLowerCase();

  const candidates = [];
  if (preferred === 'gemini' && geminiKey) candidates.push({ provider: 'gemini', apiKey: geminiKey });
  if (preferred === 'groq' && groqKey) candidates.push({ provider: 'groq', apiKey: groqKey });
  if (preferred === 'openai' && openaiKey) candidates.push({ provider: 'openai', apiKey: openaiKey });

  if (geminiKey && !candidates.some((c) => c.provider === 'gemini')) {
    candidates.push({ provider: 'gemini', apiKey: geminiKey });
  }
  if (groqKey && !candidates.some((c) => c.provider === 'groq')) {
    candidates.push({ provider: 'groq', apiKey: groqKey });
  }
  if (openaiKey && !candidates.some((c) => c.provider === 'openai')) {
    candidates.push({ provider: 'openai', apiKey: openaiKey });
  }

  return candidates;
};

const transcribeWithGemini = async ({ apiKey, cleanBase64, normalizedMime }) => {
  const model = String(
    process.env.GEMINI_TRANSCRIBE_MODEL || process.env.GEMINI_MODEL || 'gemini-2.5-flash'
  ).trim();
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PROVIDER_TIMEOUT_MS);
  if (typeof timeout.unref === 'function') timeout.unref();

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { text: TRANSCRIPTION_PROMPT },
              {
                inlineData: {
                  mimeType: normalizedMime,
                  data: cleanBase64,
                },
              },
            ],
          },
        ],
        generationConfig: {
          temperature: 0,
        },
      }),
      signal: controller.signal,
    });

    if (response.status === 429) {
      throw new AppError('Speech-to-text service is temporarily rate-limited. Please try again shortly.', 503);
    }
    if (!response.ok) {
      const errBody = await response.text().catch(() => '');
      throw new AppError(
        `Speech-to-text provider failed (HTTP ${response.status}).${errBody ? '' : ''}`,
        response.status >= 500 ? 503 : 502
      );
    }

    const payload = await response.json();
    const parts = payload?.candidates?.[0]?.content?.parts || [];
    const text = parts
      .map((part) => (typeof part?.text === 'string' ? part.text : ''))
      .join(' ');
    return cleanTranscriptText(text);
  } catch (err) {
    if (err instanceof AppError) throw err;
    if (err?.name === 'AbortError') {
      throw new AppError('Speech-to-text request timed out. Please try again.', 503);
    }
    throw new AppError('Unable to reach speech-to-text service right now.', 502);
  } finally {
    clearTimeout(timeout);
  }
};

const transcribeWithWhisperEndpoint = async ({ endpoint, apiKey, model, buffer, normalizedMime }) => {
  const ext = EXT_BY_MIME[normalizedMime] || 'webm';
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: normalizedMime }), `audio.${ext}`);
  form.append('model', model);
  form.append('response_format', 'json');

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), PROVIDER_TIMEOUT_MS);
  if (typeof timeout.unref === 'function') timeout.unref();

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
      body: form,
      signal: controller.signal,
    });

    if (response.status === 429) {
      throw new AppError('Speech-to-text service is temporarily rate-limited. Please try again shortly.', 503);
    }
    if (!response.ok) {
      throw new AppError(
        `Speech-to-text provider failed (HTTP ${response.status}).`,
        response.status >= 500 ? 503 : 502
      );
    }

    const payload = await response.json();
    return cleanTranscriptText(payload?.text || '');
  } catch (err) {
    if (err instanceof AppError) throw err;
    if (err?.name === 'AbortError') {
      throw new AppError('Speech-to-text request timed out. Please try again.', 503);
    }
    throw new AppError('Unable to reach speech-to-text service right now.', 502);
  } finally {
    clearTimeout(timeout);
  }
};

const invokeProvider = async (providerConfig, parsed) => {
  if (providerConfig.provider === 'gemini') {
    return transcribeWithGemini({
      apiKey: providerConfig.apiKey,
      cleanBase64: parsed.cleanBase64,
      normalizedMime: parsed.normalizedMime,
    });
  }

  if (providerConfig.provider === 'groq') {
    const model = String(process.env.GROQ_WHISPER_MODEL || 'whisper-large-v3-turbo').trim();
    return transcribeWithWhisperEndpoint({
      endpoint: 'https://api.groq.com/openai/v1/audio/transcriptions',
      apiKey: providerConfig.apiKey,
      model,
      buffer: parsed.buffer,
      normalizedMime: parsed.normalizedMime,
    });
  }

  const model = String(process.env.OPENAI_WHISPER_MODEL || 'whisper-1').trim();
  return transcribeWithWhisperEndpoint({
    endpoint: 'https://api.openai.com/v1/audio/transcriptions',
    apiKey: providerConfig.apiKey,
    model,
    buffer: parsed.buffer,
    normalizedMime: parsed.normalizedMime,
  });
};

const transcribeAudioPayload = async ({ dataBase64, mimeType }) => {
  const parsed = parseAudioBase64Input({ dataBase64, mimeType });
  const providerConfigs = resolveProviderConfigs();

  if (providerConfigs.length === 0) {
    throw new AppError(
      'Speech-to-text service is not configured. Add GEMINI_API_KEY, GROQ_API_KEY, or OPENAI_API_KEY.',
      503
    );
  }

  let lastErr = null;
  for (let i = 0; i < providerConfigs.length; i += 1) {
    const providerConfig = providerConfigs[i];
    try {
      return await invokeProvider(providerConfig, parsed);
    } catch (err) {
      lastErr = err;
      if (i < providerConfigs.length - 1) {
        console.warn(
          `[AI Transcribe Fallback] Provider '${providerConfig.provider}' failed (${err.message}); trying '${providerConfigs[i + 1].provider}'.`
        );
      }
    }
  }

  throw lastErr;
};

module.exports = {
  MAX_TRANSCRIBE_BYTES,
  stripMimeCodecs,
  parseAudioBase64Input,
  getTranscribeProviderStatus,
  resolveProviderConfigs,
  transcribeAudioPayload,
};
