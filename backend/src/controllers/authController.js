const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const Conversation = require('../models/Conversation');
const Thought = require('../models/Thought');
const { AppError } = require('../middleware/errorHandler');
const { sendResponse } = require('../utils/response');
const { sendPasswordResetEmail } = require('../utils/sendEmail');

const RESET_CODE_TTL_MINUTES = 15;
const MAX_RESET_CODE_ATTEMPTS = 5;
const ADMIN_ONLY_PROFILE_FIELDS = ['role', 'isVerified', 'assessmentPassed', 'assessmentScore'];

const hashResetCode = (code) =>
  crypto.createHash('sha256').update(String(code).trim()).digest('hex');

const constantTimeEqualHex = (hexA, hexB) => {
  if (!hexA || !hexB || hexA.length !== hexB.length) return false;
  return crypto.timingSafeEqual(Buffer.from(hexA, 'hex'), Buffer.from(hexB, 'hex'));
};

const signToken = (userId) => {
  return jwt.sign({ id: userId }, process.env.JWT_SECRET, {
    expiresIn: process.env.JWT_EXPIRES_IN || '7d',
  });
};

const sanitizeStringArray = (arr, maxItems = 40, maxLen = 120) => {
  if (!Array.isArray(arr)) return [];
  return arr
    .map((item) => String(item || '').trim().slice(0, maxLen))
    .filter(Boolean)
    .slice(0, maxItems);
};

const sanitizeServices = (arr, fallbackPrice = 150) => {
  if (!Array.isArray(arr)) return [];
  return arr
    .map((srv, idx) => {
      if (typeof srv === 'string') {
        const title = srv.trim().slice(0, 160);
        if (!title) return null;
        return {
          id: `srv-${Date.now()}-${idx}`,
          title,
          price: Number(fallbackPrice) || 150,
          duration: '60 min Consultation',
        };
      }
      if (!srv || typeof srv !== 'object') return null;
      const title = String(srv.title || '').trim().slice(0, 160);
      if (!title) return null;
      const parsedPrice = Number(srv.price);
      return {
        id: String(srv.id || `srv-${Date.now()}-${idx}`).trim(),
        title,
        price: Number.isFinite(parsedPrice) && parsedPrice >= 0 ? parsedPrice : 150,
        duration: String(srv.duration || '60 min Consultation').trim().slice(0, 80),
      };
    })
    .filter(Boolean)
    .slice(0, 20);
};

const sanitizeExperience = (arr) => {
  if (!Array.isArray(arr)) return [];
  return arr
    .map((exp, idx) => {
      if (!exp || typeof exp !== 'object') return null;
      const company = String(exp.company || '').trim().slice(0, 120);
      const role = String(exp.role || '').trim().slice(0, 120);
      if (!company && !role) return null;
      return {
        id: String(exp.id || `exp-${Date.now()}-${idx}`).trim(),
        company: company || 'Organization',
        role: role || 'Specialist',
        period: String(exp.period || '').trim().slice(0, 80),
        description: String(exp.description || '').trim().slice(0, 500),
      };
    })
    .filter(Boolean)
    .slice(0, 20);
};

const sanitizeEducation = (arr) => {
  if (!Array.isArray(arr)) return [];
  return arr
    .map((edu, idx) => {
      if (!edu || typeof edu !== 'object') return null;
      const school = String(edu.school || '').trim().slice(0, 160);
      const degree = String(edu.degree || '').trim().slice(0, 160);
      if (!school && !degree) return null;
      return {
        id: String(edu.id || `edu-${Date.now()}-${idx}`).trim(),
        school: school || 'Institution',
        degree: degree || 'Degree',
        year: String(edu.year || '').trim().slice(0, 20),
      };
    })
    .filter(Boolean)
    .slice(0, 20);
};

const sanitizePortfolio = (arr) => {
  if (!Array.isArray(arr)) return [];
  return arr
    .map((item, idx) => {
      if (!item || typeof item !== 'object') return null;
      const title = String(item.title || '').trim().slice(0, 160);
      if (!title) return null;
      return {
        id: String(item.id || `port-${Date.now()}-${idx}`).trim(),
        title,
        description: String(item.description || '').trim().slice(0, 600),
        tag: String(item.tag || 'Case Study').trim().slice(0, 60),
        link: String(item.link || '').trim().slice(0, 300),
      };
    })
    .filter(Boolean)
    .slice(0, 20);
};

const register = async (req, res, next) => {
  try {
    const {
      name,
      email,
      mobile,
      password,
      role,
      headline,
      bio,
      location,
      hourlyRate,
      responseTime,
      skills,
      services,
      experience,
      education,
      certifications,
      portfolio,
      avatar,
    } = req.body;

    if (role === 'admin') {
      return next(new AppError('Admin accounts cannot be created through public registration.', 403));
    }

    const normalizedEmail = email.trim().toLowerCase();
    const cleanMobile = mobile ? String(mobile).replace(/\D/g, '') : undefined;

    const duplicateQuery = cleanMobile
      ? { $or: [{ email: normalizedEmail }, { mobile: cleanMobile }] }
      : { email: normalizedEmail };

    const existingUser = await User.findOne(duplicateQuery);
    if (existingUser) {
      const conflictField = existingUser.email === normalizedEmail ? 'email' : 'mobile number';
      return next(new AppError(`An account with this ${conflictField} already exists.`, 409));
    }

    const assignedRole = ['user', 'client', 'consultant'].includes(role) ? role : 'user';
    const numericRate = Number(hourlyRate) || 150;

    const userPayload = {
      name: name.trim(),
      email: normalizedEmail,
      password,
      role: assignedRole,
      avatar: avatar ? String(avatar).trim() : '',
      headline: headline ? String(headline).trim() : '',
      bio: bio ? String(bio).trim() : '',
      location: location ? String(location).trim() : '',
      hourlyRate: hourlyRate !== undefined && hourlyRate !== null ? String(hourlyRate).trim() : '',
      responseTime: responseTime ? String(responseTime).trim() : '',
      skills: sanitizeStringArray(skills),
      services: sanitizeServices(services, numericRate),
      experience: sanitizeExperience(experience),
      education: sanitizeEducation(education),
      certifications: sanitizeStringArray(certifications, 20, 160),
      portfolio: sanitizePortfolio(portfolio),
      isVerified: assignedRole !== 'consultant',
      assessmentPassed: assignedRole !== 'consultant',
    };

    if (cleanMobile) {
      userPayload.mobile = cleanMobile;
    }

    const user = await User.create(userPayload);
    const token = signToken(user._id);

    return sendResponse(res, 201, 'Account registered successfully.', {
      token,
      user: user.toJSON(),
    });
  } catch (err) {
    return next(err);
  }
};

const login = async (req, res, next) => {
  try {
    const { password } = req.body;
    const rawIdentifier = String(req.body.identifier || req.body.email || req.body.mobile || '').trim();

    let query;
    if (rawIdentifier.includes('@')) {
      query = { email: rawIdentifier.toLowerCase() };
    } else {
      const digits = rawIdentifier.replace(/\D/g, '');
      query = digits ? { mobile: digits } : { email: rawIdentifier.toLowerCase() };
    }

    const user = await User.findOne(query).select('+password');
    if (!user || !(await user.comparePassword(password))) {
      return next(new AppError('Invalid credentials. Please check your email/mobile and password.', 401));
    }

    const token = signToken(user._id);

    return sendResponse(res, 200, 'Logged in successfully.', {
      token,
      user: user.toJSON(),
    });
  } catch (err) {
    return next(err);
  }
};

const forgotPassword = async (req, res, next) => {
  try {
    const normalizedEmail = req.body.email.trim().toLowerCase();
    const user = await User.findOne({ email: normalizedEmail });

    if (user) {
      const code = String(crypto.randomInt(100000, 1000000));
      const expiresAt = new Date(Date.now() + RESET_CODE_TTL_MINUTES * 60 * 1000);

      await User.updateOne(
        { _id: user._id },
        {
          $set: {
            resetPasswordCodeHash: hashResetCode(code),
            resetPasswordExpiresAt: expiresAt,
            resetPasswordAttempts: 0,
          },
        }
      );

      await sendPasswordResetEmail({
        to: user.email,
        name: user.name,
        code,
        expiresMinutes: RESET_CODE_TTL_MINUTES,
      });
    }

    return sendResponse(
      res,
      200,
      'If an account with that email exists, a one-time password reset code has been sent.',
      null
    );
  } catch (err) {
    return next(err);
  }
};

const resetPassword = async (req, res, next) => {
  try {
    const normalizedEmail = req.body.email.trim().toLowerCase();
    const rawCode = String(req.body.code ?? req.body.token ?? '').trim();
    const { newPassword } = req.body;

    const user = await User.findOne({ email: normalizedEmail }).select(
      '+password +resetPasswordCodeHash +resetPasswordExpiresAt +resetPasswordAttempts'
    );

    if (
      !user ||
      !user.resetPasswordCodeHash ||
      !user.resetPasswordExpiresAt ||
      user.resetPasswordExpiresAt.getTime() <= Date.now()
    ) {
      return next(new AppError('Invalid or expired password reset code.', 400));
    }

    if ((user.resetPasswordAttempts || 0) >= MAX_RESET_CODE_ATTEMPTS) {
      await User.updateOne(
        { _id: user._id },
        { $set: { resetPasswordCodeHash: null, resetPasswordExpiresAt: null } }
      );
      return next(
        new AppError('Too many failed reset attempts. Please request a new reset code.', 429)
      );
    }

    const incomingHash = hashResetCode(rawCode);
    if (!constantTimeEqualHex(incomingHash, user.resetPasswordCodeHash)) {
      const nextAttempts = (user.resetPasswordAttempts || 0) + 1;
      const updatePayload =
        nextAttempts >= MAX_RESET_CODE_ATTEMPTS
          ? {
              resetPasswordAttempts: nextAttempts,
              resetPasswordCodeHash: null,
              resetPasswordExpiresAt: null,
            }
          : { resetPasswordAttempts: nextAttempts };

      await User.updateOne({ _id: user._id }, { $set: updatePayload });
      return next(new AppError('Invalid or expired password reset code.', 400));
    }

    user.password = newPassword;
    user.resetPasswordCodeHash = null;
    user.resetPasswordExpiresAt = null;
    user.resetPasswordAttempts = 0;
    await user.save();

    return sendResponse(
      res,
      200,
      'Password updated successfully. You can now sign in with your new password.',
      null
    );
  } catch (err) {
    return next(err);
  }
};

const getMe = async (req, res, next) => {
  try {
    return sendResponse(res, 200, 'Current user fetched successfully.', {
      user: req.user,
    });
  } catch (err) {
    return next(err);
  }
};

const updateMe = async (req, res, next) => {
  try {
    const isAdmin = req.user.role === 'admin';
    const attemptedRestricted = ADMIN_ONLY_PROFILE_FIELDS.filter(
      (field) => req.body[field] !== undefined
    );

    if (!isAdmin && attemptedRestricted.length > 0) {
      return next(
        new AppError(
          `Only administrators may modify restricted profile fields: ${attemptedRestricted.join(', ')}.`,
          403
        )
      );
    }

    const setUpdates = {};
    const unsetUpdates = {};

    if (req.body.name !== undefined) {
      setUpdates.name = String(req.body.name).trim();
    }

    if (req.body.email !== undefined) {
      const normalizedEmail = String(req.body.email).trim().toLowerCase();
      if (normalizedEmail !== req.user.email) {
        const emailConflict = await User.exists({
          email: normalizedEmail,
          _id: { $ne: req.user._id },
        });
        if (emailConflict) {
          return next(new AppError('An account with this email already exists.', 409));
        }
        setUpdates.email = normalizedEmail;
      }
    }

    if (req.body.mobile !== undefined) {
      const digits = req.body.mobile ? String(req.body.mobile).replace(/\D/g, '') : '';
      if (!digits) {
        unsetUpdates.mobile = 1;
      } else if (digits !== req.user.mobile) {
        const mobileConflict = await User.exists({
          mobile: digits,
          _id: { $ne: req.user._id },
        });
        if (mobileConflict) {
          return next(new AppError('An account with this mobile number already exists.', 409));
        }
        setUpdates.mobile = digits;
      }
    }

    if (req.body.avatar !== undefined) {
      setUpdates.avatar = req.body.avatar ? String(req.body.avatar).trim() : '';
    }
    if (req.body.headline !== undefined) {
      setUpdates.headline = String(req.body.headline || '').trim();
    }
    if (req.body.bio !== undefined) {
      setUpdates.bio = String(req.body.bio || '').trim();
    }
    if (req.body.location !== undefined) {
      setUpdates.location = String(req.body.location || '').trim();
    }
    if (req.body.hourlyRate !== undefined) {
      setUpdates.hourlyRate =
        req.body.hourlyRate === null ? '' : String(req.body.hourlyRate).trim();
    }
    if (req.body.responseTime !== undefined) {
      setUpdates.responseTime = String(req.body.responseTime || '').trim();
    }
    if (req.body.skills !== undefined) {
      setUpdates.skills = sanitizeStringArray(req.body.skills);
    }
    if (req.body.services !== undefined) {
      const fallbackRate = Number(setUpdates.hourlyRate ?? req.user.hourlyRate) || 150;
      setUpdates.services = sanitizeServices(req.body.services, fallbackRate);
    }
    if (req.body.experience !== undefined) {
      setUpdates.experience = sanitizeExperience(req.body.experience);
    }
    if (req.body.education !== undefined) {
      setUpdates.education = sanitizeEducation(req.body.education);
    }
    if (req.body.certifications !== undefined) {
      setUpdates.certifications = sanitizeStringArray(req.body.certifications, 20, 160);
    }
    if (req.body.portfolio !== undefined) {
      setUpdates.portfolio = sanitizePortfolio(req.body.portfolio);
    }
    if (req.body.preferences !== undefined && typeof req.body.preferences === 'object') {
      const currentPrefs = req.user.preferences || {};
      setUpdates.preferences = {
        inPlatformMasking:
          req.body.preferences.inPlatformMasking ?? currentPrefs.inPlatformMasking ?? true,
        timerAlerts:
          req.body.preferences.timerAlerts ?? currentPrefs.timerAlerts ?? true,
        emailNotifications:
          req.body.preferences.emailNotifications ?? currentPrefs.emailNotifications ?? true,
      };
    }

    if (isAdmin) {
      if (req.body.role !== undefined) {
        setUpdates.role = String(req.body.role).trim().toLowerCase();
      }
      if (req.body.assessmentPassed !== undefined) {
        setUpdates.assessmentPassed = Boolean(req.body.assessmentPassed);
      }
      if (req.body.assessmentScore !== undefined) {
        setUpdates.assessmentScore = String(req.body.assessmentScore || '').trim();
      }
      if (req.body.isVerified !== undefined) {
        setUpdates.isVerified = Boolean(req.body.isVerified);
      }
    }
    if (req.body.resumeProfile !== undefined) {
      setUpdates.resumeProfile = req.body.resumeProfile || null;
    }
    if (req.body.savedThoughts !== undefined) {
      setUpdates.savedThoughts = sanitizeStringArray(req.body.savedThoughts, 500, 80);
    }
    if (req.body.savedJobIds !== undefined) {
      setUpdates.savedJobIds = sanitizeStringArray(req.body.savedJobIds, 500, 80);
    }
    if (req.body.mutedThoughtIds !== undefined) {
      setUpdates.mutedThoughtIds = sanitizeStringArray(req.body.mutedThoughtIds, 500, 80);
    }

    const updateQuery = {};
    if (Object.keys(setUpdates).length > 0) {
      updateQuery.$set = setUpdates;
    }
    if (Object.keys(unsetUpdates).length > 0) {
      updateQuery.$unset = unsetUpdates;
    }

    const updatedUser =
      Object.keys(updateQuery).length > 0
        ? await User.findByIdAndUpdate(req.user._id, updateQuery, {
            new: true,
            runValidators: true,
          })
        : req.user;

    if (setUpdates.name !== undefined || setUpdates.avatar !== undefined || setUpdates.email !== undefined) {
      const syncTasks = [];
      if (setUpdates.name !== undefined || setUpdates.avatar !== undefined) {
        const clientConvPatch = {};
        const consultantConvPatch = {};
        if (setUpdates.name !== undefined) {
          clientConvPatch.clientName = updatedUser.name;
          consultantConvPatch.consultantName = updatedUser.name;
        }
        if (setUpdates.avatar !== undefined) {
          clientConvPatch.clientAvatar = updatedUser.avatar;
          consultantConvPatch.consultantAvatar = updatedUser.avatar;
        }
        syncTasks.push(
          Conversation.updateMany({ client: updatedUser._id }, { $set: clientConvPatch }),
          Conversation.updateMany({ consultant: updatedUser._id }, { $set: consultantConvPatch })
        );
      }
      if (setUpdates.name !== undefined || setUpdates.email !== undefined) {
        const thoughtPatch = {};
        if (setUpdates.name !== undefined) thoughtPatch.name = updatedUser.name;
        if (setUpdates.email !== undefined) thoughtPatch.email = updatedUser.email;
        syncTasks.push(Thought.updateMany({ user: updatedUser._id }, { $set: thoughtPatch }));
      }
      await Promise.allSettled(syncTasks);
    }

    return sendResponse(res, 200, 'Profile updated successfully.', {
      user: updatedUser,
    });
  } catch (err) {
    return next(err);
  }
};

const getConsultants = async (_req, res, next) => {
  try {
    const consultants = await User.find({
      role: 'consultant',
      $or: [{ assessmentPassed: true }, { isVerified: true }],
    })
      .select(
        'name avatar headline bio location hourlyRate responseTime skills services experience education certifications portfolio isVerified assessmentPassed createdAt'
      )
      .sort({ isVerified: -1, createdAt: -1 });

    return sendResponse(res, 200, 'Consultants fetched successfully.', {
      consultants,
    });
  } catch (err) {
    return next(err);
  }
};

module.exports = {
  register,
  login,
  forgotPassword,
  resetPassword,
  getMe,
  updateMe,
  getConsultants,
};
