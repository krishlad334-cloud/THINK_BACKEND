const mongoose = require('mongoose');

const uploadSchema = new mongoose.Schema(
  {
    owner: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      required: true,
      index: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
      maxlength: 255,
    },
    mimeType: {
      type: String,
      trim: true,
      default: 'application/octet-stream',
    },
    sizeBytes: {
      type: Number,
      default: 0,
    },
    sizeLabel: {
      type: String,
      trim: true,
      default: '',
    },
    type: {
      type: String,
      enum: ['image', 'video', 'audio', 'document'],
      default: 'document',
    },
    data: {
      type: Buffer,
      required: true,
    },
  },
  {
    timestamps: true,
  }
);

module.exports = mongoose.model('Upload', uploadSchema);
