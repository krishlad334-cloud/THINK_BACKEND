const mongoose = require('mongoose');

const authSessionSchema = new mongoose.Schema(
  {
    sid: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      index: true,
    },
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    tabSecretHash: {
      type: String,
      default: null,
    },
    tabBound: {
      type: Boolean,
      default: false,
    },
    isActive: {
      type: Boolean,
      default: true,
      index: true,
    },
    revokedAt: {
      type: Date,
      default: null,
    },
    revokedReason: {
      type: String,
      default: null,
      trim: true,
      maxlength: 80,
    },
    lastActivityAt: {
      type: Date,
      default: Date.now,
    },
    userAgent: {
      type: String,
      default: '',
      maxlength: 512,
    },
    createdIp: {
      type: String,
      default: '',
      maxlength: 120,
    },
    expiresAt: {
      type: Date,
      required: true,
    },
  },
  {
    timestamps: true,
  }
);

authSessionSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
authSessionSchema.index({ user: 1, isActive: 1 });

module.exports = mongoose.model('AuthSession', authSessionSchema);
