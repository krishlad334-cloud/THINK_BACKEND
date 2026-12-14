const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const USER_ROLES = ['user', 'client', 'consultant', 'admin'];

const serviceItemSchema = new mongoose.Schema(
  {
    id: { type: String, trim: true },
    title: { type: String, required: true, trim: true, maxlength: 160 },
    price: { type: Number, min: 0, default: 150 },
    duration: { type: String, trim: true, maxlength: 80, default: '60 min Consultation' },
  },
  { _id: false }
);

const experienceItemSchema = new mongoose.Schema(
  {
    id: { type: String, trim: true },
    company: { type: String, required: true, trim: true, maxlength: 120 },
    role: { type: String, required: true, trim: true, maxlength: 120 },
    period: { type: String, trim: true, maxlength: 80, default: '' },
    description: { type: String, trim: true, maxlength: 500, default: '' },
  },
  { _id: false }
);

const educationItemSchema = new mongoose.Schema(
  {
    id: { type: String, trim: true },
    school: { type: String, required: true, trim: true, maxlength: 160 },
    degree: { type: String, required: true, trim: true, maxlength: 160 },
    year: { type: String, trim: true, maxlength: 20, default: '' },
  },
  { _id: false }
);

const portfolioItemSchema = new mongoose.Schema(
  {
    id: { type: String, trim: true },
    title: { type: String, required: true, trim: true, maxlength: 160 },
    description: { type: String, trim: true, maxlength: 600, default: '' },
    tag: { type: String, trim: true, maxlength: 60, default: 'Case Study' },
    link: { type: String, trim: true, maxlength: 300, default: '' },
  },
  { _id: false }
);

const preferencesSchema = new mongoose.Schema(
  {
    inPlatformMasking: { type: Boolean, default: true },
    timerAlerts: { type: Boolean, default: true },
    emailNotifications: { type: Boolean, default: true },
  },
  { _id: false }
);

const pushTokenSchema = new mongoose.Schema(
  {
    token: { type: String, required: true, trim: true, maxlength: 4096 },
    platform: {
      type: String,
      enum: ['ios', 'android', 'web', 'expo', 'unknown'],
      default: 'unknown',
    },
    provider: {
      type: String,
      enum: ['expo', 'fcm', 'unknown'],
      default: 'unknown',
    },
    updatedAt: { type: Date, default: Date.now },
  },
  { _id: false }
);

const userSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      required: [true, 'Name is required'],
      trim: true,
      minlength: [2, 'Name must be at least 2 characters'],
      maxlength: [100, 'Name cannot exceed 100 characters'],
    },
    email: {
      type: String,
      required: [true, 'Email is required'],
      unique: true,
      lowercase: true,
      trim: true,
      match: [/^\S+@\S+\.\S+$/, 'Please provide a valid email address'],
    },
    mobile: {
      type: String,
      trim: true,
      unique: true,
      sparse: true,
    },
    password: {
      type: String,
      required: [true, 'Password is required'],
      minlength: [6, 'Password must be at least 6 characters'],
      select: false,
    },
    role: {
      type: String,
      enum: USER_ROLES,
      default: 'user',
    },
    avatar: {
      type: String,
      trim: true,
      maxlength: [1000000, 'Profile image payload is too large'],
      default: '',
    },
    headline: {
      type: String,
      trim: true,
      maxlength: 140,
      default: '',
    },
    bio: {
      type: String,
      trim: true,
      maxlength: 1000,
      default: '',
    },
    location: {
      type: String,
      trim: true,
      maxlength: 120,
      default: '',
    },
    hourlyRate: {
      type: String,
      trim: true,
      default: '',
    },
    responseTime: {
      type: String,
      trim: true,
      maxlength: 60,
      default: '',
    },
    skills: {
      type: [String],
      default: [],
    },
    services: {
      type: [serviceItemSchema],
      default: [],
    },
    experience: {
      type: [experienceItemSchema],
      default: [],
    },
    education: {
      type: [educationItemSchema],
      default: [],
    },
    certifications: {
      type: [String],
      default: [],
    },
    portfolio: {
      type: [portfolioItemSchema],
      default: [],
    },
    preferences: {
      type: preferencesSchema,
      default: () => ({
        inPlatformMasking: true,
        timerAlerts: true,
        emailNotifications: true,
      }),
    },
    fcmTokens: {
      type: [String],
      default: [],
      select: false,
    },
    pushTokens: {
      type: [pushTokenSchema],
      default: [],
      select: false,
    },
    savedThoughts: {
      type: [String],
      default: [],
    },
    savedJobIds: {
      type: [String],
      default: [],
    },
    mutedThoughtIds: {
      type: [String],
      default: [],
    },
    resumeProfile: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    isVerified: {
      type: Boolean,
      default: true,
    },
    assessmentPassed: {
      type: Boolean,
      default: false,
    },
    assessmentScore: {
      type: String,
      default: '',
    },
    resetPasswordOtpHash: {
      type: String,
      default: null,
      select: false,
    },
    resetPasswordOtpExpiresAt: {
      type: Date,
      default: null,
      select: false,
    },
    resetPasswordOtpAttempts: {
      type: Number,
      default: 0,
      select: false,
    },
  },
  {
    timestamps: true,
  }
);

userSchema.pre('save', async function hashPassword() {
  if (!this.isModified('password')) return;
  const salt = await bcrypt.genSalt(12);
  this.password = await bcrypt.hash(this.password, salt);
});

userSchema.methods.comparePassword = async function comparePassword(candidatePassword) {
  return bcrypt.compare(candidatePassword, this.password);
};

userSchema.set('toJSON', {
  transform: (_doc, ret) => {
    delete ret.password;
    delete ret.fcmTokens;
    delete ret.pushTokens;
    delete ret.resetPasswordOtpHash;
    delete ret.resetPasswordOtpExpiresAt;
    delete ret.resetPasswordOtpAttempts;
    delete ret.__v;
    return ret;
  },
});

userSchema.index({ role: 1, isVerified: -1, createdAt: -1 });
userSchema.index({ role: 1, assessmentPassed: 1, isVerified: -1, createdAt: -1 });
userSchema.index({ isVerified: 1 });

module.exports = mongoose.model('User', userSchema);
module.exports.USER_ROLES = USER_ROLES;
