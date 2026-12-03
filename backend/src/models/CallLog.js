const mongoose = require('mongoose');

const callLogSchema = new mongoose.Schema(
  {
    caller: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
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
      enum: ['active', 'ended'],
      default: 'active',
    },
    startedAt: {
      type: Date,
      default: Date.now,
    },
    endedAt: {
      type: Date,
      default: null,
    },
    durationSeconds: {
      type: Number,
      min: 0,
      default: 0,
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (_doc, ret) => {
        delete ret.__v;
        return ret;
      },
    },
  }
);

callLogSchema.index({ caller: 1, startedAt: -1 });

module.exports = mongoose.model('CallLog', callLogSchema);
