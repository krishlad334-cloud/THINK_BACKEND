const mongoose = require('mongoose');

const CALL_STATUSES = [
  'ringing',
  'accepted',
  'connecting',
  'connected',
  'active',
  'ended',
  'rejected',
  'missed',
  'cancelled',
  'busy',
  'failed',
];

const mediaStateSchema = new mongoose.Schema(
  {
    audioEnabled: { type: Boolean, default: true },
    videoEnabled: { type: Boolean, default: true },
  },
  { _id: false }
);

const callLogSchema = new mongoose.Schema(
  {
    caller: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
    callee: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    participants: {
      type: [mongoose.Schema.Types.ObjectId],
      ref: 'User',
      default: [],
    },
    conversation: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Conversation',
      default: null,
    },
    thought: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Thought',
      default: null,
    },
    thoughtIdRaw: {
      type: String,
      trim: true,
      default: '',
    },
    callerName: {
      type: String,
      trim: true,
      default: '',
    },
    callerAvatar: {
      type: String,
      trim: true,
      maxlength: [1000000, 'Caller avatar payload is too large'],
      default: '',
    },
    calleeName: {
      type: String,
      trim: true,
      default: '',
    },
    calleeAvatar: {
      type: String,
      trim: true,
      maxlength: [1000000, 'Callee avatar payload is too large'],
      default: '',
    },
    participantName: {
      type: String,
      trim: true,
      default: '',
    },
    participantAvatar: {
      type: String,
      trim: true,
      maxlength: [1000000, 'Participant avatar payload is too large'],
      default: '',
    },
    callType: {
      type: String,
      enum: ['audio', 'video'],
      default: 'video',
    },
    status: {
      type: String,
      enum: CALL_STATUSES,
      default: 'active',
    },
    startedAt: {
      type: Date,
      default: Date.now,
    },
    acceptedAt: {
      type: Date,
      default: null,
    },
    connectedAt: {
      type: Date,
      default: null,
    },
    endedAt: {
      type: Date,
      default: null,
    },
    endedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
    endReason: {
      type: String,
      trim: true,
      default: '',
    },
    durationSeconds: {
      type: Number,
      min: 0,
      default: 0,
    },
    callerMedia: {
      type: mediaStateSchema,
      default: () => ({ audioEnabled: true, videoEnabled: true }),
    },
    calleeMedia: {
      type: mediaStateSchema,
      default: () => ({ audioEnabled: true, videoEnabled: true }),
    },
    iceRestartCount: {
      type: Number,
      min: 0,
      default: 0,
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (_doc, ret) => {
        if (!ret.id && ret._id) {
          ret.id = String(ret._id);
        }
        if (!ret.callId && ret._id) {
          ret.callId = String(ret._id);
        }
        if (!ret.callerId) {
          ret.callerId = ret.caller ? String(ret.caller._id || ret.caller) : null;
        }
        if (!ret.calleeId) {
          ret.calleeId = ret.callee ? String(ret.callee._id || ret.callee) : null;
        }
        if (!ret.conversationId) {
          ret.conversationId = ret.conversation
            ? String(ret.conversation._id || ret.conversation)
            : null;
        }
        if (!ret.thoughtId) {
          if (ret.thought) {
            ret.thoughtId = String(ret.thought._id || ret.thought);
          } else if (ret.thoughtIdRaw) {
            ret.thoughtId = String(ret.thoughtIdRaw);
          } else {
            ret.thoughtId = null;
          }
        }
        if (ret.durationSeconds === undefined || ret.durationSeconds === null) {
          ret.durationSeconds = 0;
        }
        if (!ret.createdAt && ret.startedAt) {
          ret.createdAt = ret.startedAt;
        }
        delete ret.__v;
        return ret;
      },
    },
  }
);

callLogSchema.index({ caller: 1, startedAt: -1 });
callLogSchema.index({ participants: 1, startedAt: -1 });
callLogSchema.index({ callee: 1, status: 1, startedAt: -1 });
callLogSchema.index({ conversation: 1, startedAt: -1 });

module.exports = mongoose.model('CallLog', callLogSchema);
module.exports.CALL_STATUSES = CALL_STATUSES;
