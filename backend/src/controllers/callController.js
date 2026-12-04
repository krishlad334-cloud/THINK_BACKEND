const CallLog = require('../models/CallLog');
const { AppError } = require('../middleware/errorHandler');
const { sendResponse } = require('../utils/response');

const OBJECT_ID_HEX_REGEX = /^[a-fA-F0-9]{24}$/;

const getCalls = async (req, res, next) => {
  try {
    const calls = await CallLog.find({ caller: req.user._id })
      .sort({ startedAt: -1 })
      .limit(50);

    return sendResponse(res, 200, 'Call logs fetched successfully.', {
      calls,
    });
  } catch (err) {
    return next(err);
  }
};

const startCall = async (req, res, next) => {
  try {
    const rawThoughtId = String(req.body.thoughtId || '').trim();
    const isMongoId = OBJECT_ID_HEX_REGEX.test(rawThoughtId);

    const call = await CallLog.create({
      caller: req.user._id,
      thought: isMongoId ? rawThoughtId : null,
      thoughtIdRaw: rawThoughtId,
      participantName: String(req.body.participantName || '').trim(),
      participantAvatar: String(req.body.participantAvatar || '').trim().slice(0, 1000000),
      callType: req.body.callType === 'audio' ? 'audio' : 'video',
      status: 'active',
      startedAt: new Date(),
    });

    return sendResponse(res, 201, 'Call session started.', {
      call,
    });
  } catch (err) {
    return next(err);
  }
};

const endCall = async (req, res, next) => {
  try {
    const call = await CallLog.findOne({ _id: req.params.id, caller: req.user._id });
    if (!call) {
      return next(new AppError('Call log not found.', 404));
    }

    const now = new Date();
    const elapsed = Math.max(
      0,
      Math.round((now.getTime() - new Date(call.startedAt).getTime()) / 1000)
    );

    const rawDuration = req.body.durationSeconds;
    const hasExplicitDuration =
      rawDuration !== undefined &&
      rawDuration !== null &&
      String(rawDuration).trim() !== '' &&
      Number.isFinite(Number(rawDuration));

    call.status = 'ended';
    call.endedAt = now;
    call.durationSeconds = hasExplicitDuration
      ? Math.max(0, Number(rawDuration))
      : elapsed;
    await call.save();

    return sendResponse(res, 200, 'Call session saved.', {
      call,
    });
  } catch (err) {
    return next(err);
  }
};

module.exports = {
  getCalls,
  startCall,
  endCall,
};
