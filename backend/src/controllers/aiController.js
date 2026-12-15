const { sendResponse } = require('../utils/response');
const {
  getTranscribeProviderStatus,
  transcribeAudioPayload,
} = require('../services/aiTranscribeService');

const getTranscribeStatus = (_req, res) => {
  return sendResponse(
    res,
    200,
    'Speech-to-text configuration status.',
    getTranscribeProviderStatus()
  );
};

const transcribeAudio = async (req, res, next) => {
  try {
    const dataBase64 = req.body?.dataBase64 || req.body?.audioBase64 || '';
    const mimeType = req.body?.mimeType || '';
    const text = await transcribeAudioPayload({ dataBase64, mimeType });

    return sendResponse(res, 200, 'Audio transcribed successfully.', {
      text: String(text || '').trim(),
    });
  } catch (err) {
    return next(err);
  }
};

module.exports = {
  getTranscribeStatus,
  transcribeAudio,
};
