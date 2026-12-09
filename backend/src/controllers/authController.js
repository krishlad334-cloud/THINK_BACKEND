const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const AuthSession = require('../models/AuthSession');
const Conversation = require('../models/Conversation');
const Thought = require('../models/Thought');
const { AppError } = require('../middleware/errorHandler');
const { sendResponse } = require('../utils/response');
const { sanitizeStringArray } = require('../utils/sanitize');
const { sendPasswordResetOtpEmail } = require('../utils/sendEmail');
const {
  sanitizeServices,
  sanitizeExperience,
  sanitizeEducation,
  sanitizePortfolio,
} = require('../utils/profileSanitizers');
const { extractBearerToken } = require('../middleware/auth');
const { disconnectSocketsBySid, disconnectSocketsByUser } = require('../realtime/ioRegistry');
const {
  createAuthSession,
  extractSessionId,
  extractTabSecret,
  hashTabSecret,
  logSessionDebug,
  revokeAllUserSessions,
  revokeAuthSession,
  validateSessionAccess,
  validateTabSecret,
} = require('../utils/sessionManager');

const signToken = (userId, role, sid) =>
  jwt.sign({ id: userId, role, sid }, process.env.JWT_SECRET, {
    expiresIn: process.env.JWT_EXPIRES_IN || '7d',
  });

const parseBooleanFlag = (val, fallback = false) => {
  if (typeof val === 'boolean') return val;
  if (val === 'true' || val === '1' || val === 1) return true;
  if (val === 'false' || val === '0' || val === 0) return false;
  return Boolean(val ?? fallback);
};

const resolveLoginQuery = (body = {}) => {
  const rawIdentifier = String(body.identifier || '').trim();
  const rawEmail = String(body.email || '').trim();
  const rawMobile = String(body.mobile || '').trim();

  if (rawIdentifier) {
    if (rawIdentifier.includes('@')) {
      return { email: rawIdentifier.toLowerCase() };
    }
    const digits = rawIdentifier.replace(/\D/g, '');
    return digits ? { mobile: digits } : { email: rawIdentifier.toLowerCase() };
  }

  if (rawEmail) {
    return { email: rawEmail.toLowerCase() };
  }

  const digits = rawMobile.replace(/\D/g, '');
  return digits ? { mobile: digits } : { email: rawMobile.toLowerCase() };
};

const issueSessionPayload = async ({ user, req, tabSecret }) => {
  const createdSession = await createAuthSession({
    userId: user._id,
    req,
    tabSecret,
  });
  if (createdSession.error) {
    return { error: createdSession.error };
  }

  const token = signToken(user._id, user.role, createdSession.sid);
  return {
    token,
    session: {
      sid: createdSession.sid,
      expiresAt: createdSession.expiresAt,
      tabBound: createdSession.session.tabBound,
    },
    user: user.toJSON(),
  };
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

    const tabSecret = extractTabSecret(req);
    const secretCheck = validateTabSecret(tabSecret);
    if (!secretCheck.valid) {
      return next(
        new AppError(secretCheck.error.message, secretCheck.error.statusCode, {
          code: secretCheck.error.code,
        })
      );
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
    const parsedRate = Number(hourlyRate);
    const numericRate =
      hourlyRate !== undefined &&
      hourlyRate !== null &&
      String(hourlyRate).trim() !== '' &&
      Number.isFinite(parsedRate) &&
      parsedRate >= 0
        ? parsedRate
        : 150;

    const userPayload = {
      name: name.trim(),
      email: normalizedEmail,
      password,
      role: assignedRole,
      avatar: avatar ? String(avatar).trim() : '',
      headline: headline ? String(headline).trim() : '',
      bio: bio ? String(bio).trim() : '',
      location: location ? String(location).trim() : '',
      hourlyRate:
        hourlyRate !== undefined && hourlyRate !== null && String(hourlyRate).trim() !== 'null'
          ? String(hourlyRate).trim()
          : '',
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
    let authPayload;
    try {
      authPayload = await issueSessionPayload({ user, req, tabSecret });
    } catch (sessionErr) {
      await User.findByIdAndDelete(user._id).catch(() => {});
      throw sessionErr;
    }

    if (authPayload.error) {
      await User.findByIdAndDelete(user._id).catch(() => {});
      return next(
        new AppError(authPayload.error.message, authPayload.error.statusCode, {
          code: authPayload.error.code,
        })
      );
    }

    return sendResponse(res, 201, 'Account registered successfully.', authPayload);
  } catch (err) {
    return next(err);
  }
};

const login = async (req, res, next) => {
  try {
    const query = resolveLoginQuery(req.body);
    const user = await User.findOne(query).select('+password');

    if (!user || !(await user.comparePassword(req.body.password))) {
      return next(new AppError('Invalid credentials. Please check your email/mobile and password.', 401));
    }

    const tabSecret = extractTabSecret(req);
    const authPayload = await issueSessionPayload({ user, req, tabSecret });
    if (authPayload.error) {
      return next(
        new AppError(authPayload.error.message, authPayload.error.statusCode, {
          code: authPayload.error.code,
        })
      );
    }

    return sendResponse(res, 200, 'Logged in successfully.', authPayload);
  } catch (err) {
    return next(err);
  }
};

const PASSWORD_RESET_OTP_TTL_MS = 10 * 60 * 1000;
const PASSWORD_RESET_OTP_MAX_ATTEMPTS = 5;

const hashPasswordResetOtp = (email, otp) =>
  crypto
    .createHash('sha256')
    .update(`${String(email || '').trim().toLowerCase()}:${String(otp || '').trim()}:${process.env.JWT_SECRET || 'overthink-otp'}`)
    .digest('hex');

const otpHashesMatch = (storedHash, candidateHash) => {
  if (!storedHash || !candidateHash || storedHash.length !== candidateHash.length) {
    return false;
  }
  try {
    return crypto.timingSafeEqual(
      Buffer.from(storedHash, 'hex'),
      Buffer.from(candidateHash, 'hex')
    );
  } catch {
    return false;
  }
};

const clearUserResetOtpFields = (user) => {
  user.resetPasswordOtpHash = null;
  user.resetPasswordOtpExpiresAt = null;
  user.resetPasswordOtpAttempts = 0;
};

const sendPasswordResetOtp = async (req, res, next) => {
  try {
    const normalizedEmail = req.body.email.trim().toLowerCase();
    const user = await User.findOne({ email: normalizedEmail }).select(
      '+resetPasswordOtpHash +resetPasswordOtpExpiresAt +resetPasswordOtpAttempts'
    );

    if (user) {
      const otp = String(crypto.randomInt(100000, 1000000));
      user.resetPasswordOtpHash = hashPasswordResetOtp(normalizedEmail, otp);
      user.resetPasswordOtpExpiresAt = new Date(Date.now() + PASSWORD_RESET_OTP_TTL_MS);
      user.resetPasswordOtpAttempts = 0;
      await user.save();

      sendPasswordResetOtpEmail({
        to: user.email,
        name: user.name,
        otp,
        expiresInMinutes: 10,
      }).catch((emailErr) => {
        console.error('[Password Reset Email Error]', emailErr.message);
      });
    }

    return sendResponse(
      res,
      200,
      'If an account exists with that email, a 6-digit verification code has been sent.',
      { sent: true, expiresInMinutes: 10 }
    );
  } catch (err) {
    return next(err);
  }
};

const resetPassword = async (req, res, next) => {
  try {
    const normalizedEmail = req.body.email.trim().toLowerCase();
    const cleanOtp = String(req.body.otp || '').trim();
    const cleanMobile = String(req.body.mobile || '').replace(/\D/g, '');
    const { newPassword } = req.body;

    let user;
    if (cleanOtp) {
      user = await User.findOne({ email: normalizedEmail }).select(
        '+password +resetPasswordOtpHash +resetPasswordOtpExpiresAt +resetPasswordOtpAttempts'
      );

      if (!user || !user.resetPasswordOtpHash || !user.resetPasswordOtpExpiresAt) {
        return next(new AppError('Invalid or expired verification code.', 400));
      }

      if (new Date(user.resetPasswordOtpExpiresAt).getTime() < Date.now()) {
        clearUserResetOtpFields(user);
        await user.save();
        return next(new AppError('Verification code has expired. Please request a new one.', 400));
      }

      if ((user.resetPasswordOtpAttempts || 0) >= PASSWORD_RESET_OTP_MAX_ATTEMPTS) {
        clearUserResetOtpFields(user);
        await user.save();
        return next(
          new AppError('Too many invalid verification attempts. Please request a new code.', 429)
        );
      }

      const candidateHash = hashPasswordResetOtp(normalizedEmail, cleanOtp);
      if (!otpHashesMatch(user.resetPasswordOtpHash, candidateHash)) {
        user.resetPasswordOtpAttempts = (user.resetPasswordOtpAttempts || 0) + 1;
        await user.save();
        return next(new AppError('Invalid verification code.', 400));
      }

      clearUserResetOtpFields(user);
    } else {
      user = await User.findOne({ email: normalizedEmail }).select('+password');
      if (!user || !user.mobile || user.mobile !== cleanMobile) {
        return next(
          new AppError('Email address and registered mobile number do not match our records.', 400)
        );
      }
      clearUserResetOtpFields(user);
    }

    user.password = newPassword;
    await user.save();
    await revokeAllUserSessions(user._id, 'password_reset');
    disconnectSocketsByUser(user._id, 'password_reset');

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

const buildProfileUpdates = async (body, currentUser, isAdmin) => {
  const setUpdates = {};
  const unsetUpdates = {};

  if (body.name !== undefined) {
    setUpdates.name = String(body.name).trim();
  }

  if (body.email !== undefined) {
    const normalizedEmail = String(body.email).trim().toLowerCase();
    if (normalizedEmail !== currentUser.email) {
      const emailConflict = await User.exists({
        email: normalizedEmail,
        _id: { $ne: currentUser._id },
      });
      if (emailConflict) {
        throw new AppError('An account with this email already exists.', 409);
      }
      setUpdates.email = normalizedEmail;
    }
  }

  if (body.mobile !== undefined) {
    const digits = body.mobile ? String(body.mobile).replace(/\D/g, '') : '';
    if (!digits) {
      unsetUpdates.mobile = 1;
    } else if (digits !== currentUser.mobile) {
      const mobileConflict = await User.exists({
        mobile: digits,
        _id: { $ne: currentUser._id },
      });
      if (mobileConflict) {
        throw new AppError('An account with this mobile number already exists.', 409);
      }
      setUpdates.mobile = digits;
    }
  }

  if (body.avatar !== undefined) {
    setUpdates.avatar = body.avatar ? String(body.avatar).trim() : '';
  }

  const optionalTextFields = ['headline', 'bio', 'location', 'responseTime'];
  optionalTextFields.forEach((field) => {
    if (body[field] !== undefined && body[field] !== null) {
      setUpdates[field] = String(body[field]).trim();
    }
  });

  if (body.hourlyRate !== undefined) {
    const rawRate = body.hourlyRate;
    setUpdates.hourlyRate =
      rawRate === null || String(rawRate).trim() === 'null' ? '' : String(rawRate).trim();
  }

  if (body.skills !== undefined && body.skills !== null) {
    setUpdates.skills = sanitizeStringArray(body.skills);
  }
  if (body.services !== undefined && body.services !== null) {
    const fallbackRate = Number(setUpdates.hourlyRate ?? currentUser.hourlyRate) || 150;
    setUpdates.services = sanitizeServices(body.services, fallbackRate);
  }
  if (body.experience !== undefined && body.experience !== null) {
    setUpdates.experience = sanitizeExperience(body.experience);
  }
  if (body.education !== undefined && body.education !== null) {
    setUpdates.education = sanitizeEducation(body.education);
  }
  if (body.certifications !== undefined && body.certifications !== null) {
    setUpdates.certifications = sanitizeStringArray(body.certifications, 20, 160);
  }
  if (body.portfolio !== undefined && body.portfolio !== null) {
    setUpdates.portfolio = sanitizePortfolio(body.portfolio);
  }

  if (
    body.preferences &&
    typeof body.preferences === 'object' &&
    !Array.isArray(body.preferences)
  ) {
    const currentPrefs = currentUser.preferences || {};
    setUpdates.preferences = {
      inPlatformMasking: parseBooleanFlag(
        body.preferences.inPlatformMasking,
        currentPrefs.inPlatformMasking ?? true
      ),
      timerAlerts: parseBooleanFlag(
        body.preferences.timerAlerts,
        currentPrefs.timerAlerts ?? true
      ),
      emailNotifications: parseBooleanFlag(
        body.preferences.emailNotifications,
        currentPrefs.emailNotifications ?? true
      ),
    };
  }

  if (isAdmin && body.role !== undefined && body.role !== null) {
    setUpdates.role = String(body.role).trim().toLowerCase();
  }
  if (body.assessmentPassed !== undefined && body.assessmentPassed !== null) {
    setUpdates.assessmentPassed = parseBooleanFlag(body.assessmentPassed, currentUser.assessmentPassed);
  }
  if (body.assessmentScore !== undefined && body.assessmentScore !== null) {
    setUpdates.assessmentScore = String(body.assessmentScore).trim();
  }
  if (body.isVerified !== undefined && body.isVerified !== null) {
    setUpdates.isVerified = parseBooleanFlag(body.isVerified, currentUser.isVerified);
  }
  if (body.resumeProfile !== undefined) {
    setUpdates.resumeProfile = body.resumeProfile || null;
  }
  if (body.savedThoughts !== undefined && body.savedThoughts !== null) {
    setUpdates.savedThoughts = sanitizeStringArray(body.savedThoughts, 500, 80, { unique: true });
  }
  if (body.savedJobIds !== undefined && body.savedJobIds !== null) {
    setUpdates.savedJobIds = sanitizeStringArray(body.savedJobIds, 500, 80, { unique: true });
  }
  if (body.mutedThoughtIds !== undefined && body.mutedThoughtIds !== null) {
    setUpdates.mutedThoughtIds = sanitizeStringArray(body.mutedThoughtIds, 500, 80, { unique: true });
  }

  const updateQuery = {};
  if (Object.keys(setUpdates).length > 0) updateQuery.$set = setUpdates;
  if (Object.keys(unsetUpdates).length > 0) updateQuery.$unset = unsetUpdates;

  return { setUpdates, updateQuery };
};

const syncDenormalizedUserReferences = async (updatedUser, setUpdates) => {
  if (
    setUpdates.name === undefined &&
    setUpdates.avatar === undefined &&
    setUpdates.email === undefined
  ) {
    return;
  }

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

  const syncResults = await Promise.allSettled(syncTasks);
  syncResults.forEach((result) => {
    if (result.status === 'rejected') {
      console.warn('[Profile Sync Warning]', result.reason?.message || result.reason);
    }
  });
};

const updateMe = async (req, res, next) => {
  try {
    const isAdmin = req.user.role === 'admin';
    const requestedRole =
      req.body.role !== undefined && req.body.role !== null
        ? String(req.body.role).trim().toLowerCase()
        : null;

    if (!isAdmin && requestedRole && requestedRole !== req.user.role) {
      return next(new AppError('Only administrators may modify the account role field.', 403));
    }

    const { setUpdates, updateQuery } = await buildProfileUpdates(req.body, req.user, isAdmin);

    const updatedUser =
      Object.keys(updateQuery).length > 0
        ? await User.findByIdAndUpdate(req.user._id, updateQuery, {
            returnDocument: 'after',
            runValidators: true,
          })
        : req.user;

    await syncDenormalizedUserReferences(updatedUser, setUpdates);

    return sendResponse(res, 200, 'Profile updated successfully.', {
      user: updatedUser,
    });
  } catch (err) {
    return next(err);
  }
};

const getConsultants = async (_req, res, next) => {
  try {
    const query = User.find({
      role: 'consultant',
      $or: [{ assessmentPassed: true }, { isVerified: true }],
    })
      .select(
        'name avatar headline bio location hourlyRate responseTime skills services experience education certifications portfolio isVerified assessmentPassed createdAt'
      )
      .sort({ isVerified: -1, createdAt: -1 });
    const consultants = await (typeof query.lean === 'function' ? query.lean() : query);

    return sendResponse(res, 200, 'Consultants fetched successfully.', {
      consultants,
    });
  } catch (err) {
    return next(err);
  }
};

const verifySession = async (req, res, next) => {
  try {
    const sid = extractSessionId(req, { preferExplicit: true });
    const tabSecret = extractTabSecret(req);
    const bearerToken = extractBearerToken(req) || req.body?.token;

    let decoded = null;
    if (bearerToken && process.env.JWT_SECRET) {
      try {
        decoded = jwt.verify(String(bearerToken).trim(), process.env.JWT_SECRET);
      } catch (jwtErr) {
        logSessionDebug(
          'VERIFY_JWT_FAILED',
          { sid, error: jwtErr.message },
          { isFailure: true }
        );
        return res.status(401).json({
          success: false,
          message: 'Your session token has expired or is invalid. Please sign in again.',
          data: { valid: false, code: 'JWT_INVALID' },
        });
      }
    }

    const result = await validateSessionAccess({
      sid: sid || decoded?.sid,
      tabSecret,
      decoded,
      touchActivity: false,
    });

    if (!result.valid) {
      return res.status(result.statusCode).json({
        success: false,
        message: result.message,
        data: { valid: false, code: result.code },
      });
    }

    return sendResponse(res, 200, 'Session verified for this browser tab.', {
      valid: true,
      code: result.code,
      sid: result.session.sid,
      tabBound: result.session.tabBound,
      expiresAt: result.session.expiresAt,
    });
  } catch (err) {
    return next(err);
  }
};

const parseLogoutBody = (rawBody) => {
  if (typeof rawBody === 'string' && rawBody.trim()) {
    try {
      const parsed = JSON.parse(rawBody);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return rawBody && typeof rawBody === 'object' ? rawBody : {};
};

const logoutSession = async (req, res, next) => {
  try {
    const bodyObj = parseLogoutBody(req.body);

    const rawToken =
      extractBearerToken(req) || (typeof bodyObj.token === 'string' ? bodyObj.token.trim() : null);
    const tabSecret =
      extractTabSecret(req) ||
      (typeof bodyObj.tabSecret === 'string' ? bodyObj.tabSecret.trim() : null);
    const providedSid =
      extractSessionId(req, { preferExplicit: true }) ||
      (typeof bodyObj.sid === 'string' ? bodyObj.sid.trim() : null);
    const reason = typeof bodyObj.reason === 'string' ? bodyObj.reason : 'manual_logout';

    let decoded = null;
    if (rawToken && process.env.JWT_SECRET) {
      try {
        decoded = jwt.verify(rawToken, process.env.JWT_SECRET, { ignoreExpiration: true });
      } catch {
        decoded = null;
      }
    }

    const targetSid = providedSid || decoded?.sid;
    if (!targetSid) {
      return sendResponse(res, 200, 'Logged out.', { revoked: false, reason });
    }

    const session = await AuthSession.findOne({ sid: targetSid });
    if (!session) {
      return sendResponse(res, 200, 'Session already cleared.', { revoked: false, reason });
    }

    const tokenMatchesSession =
      decoded && decoded.sid === session.sid && String(decoded.id) === String(session.user);
    const tabSecretMatches =
      Boolean(session.tabSecretHash) &&
      Boolean(tabSecret) &&
      hashTabSecret(tabSecret) === session.tabSecretHash;

    // Prevent unauthenticated revocation by an attacker who only copied ?sid= from URL
    if (!tokenMatchesSession && !tabSecretMatches) {
      logSessionDebug(
        'LOGOUT_UNAUTHORIZED_REVOCATION_BLOCKED',
        { sid: targetSid },
        { isFailure: true }
      );
      return next(
        new AppError('Cannot revoke session without valid credentials.', 403, {
          code: 'UNAUTHORIZED_LOGOUT',
        })
      );
    }

    await revokeAuthSession(session, reason);
    disconnectSocketsBySid(session.sid, reason);

    return sendResponse(res, 200, 'Logged out successfully.', {
      revoked: true,
      sid: session.sid,
      reason,
    });
  } catch (err) {
    return next(err);
  }
};

module.exports = {
  register,
  login,
  sendPasswordResetOtp,
  resetPassword,
  getMe,
  updateMe,
  getConsultants,
  verifySession,
  logoutSession,
};
