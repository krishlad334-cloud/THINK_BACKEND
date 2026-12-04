const JobApplication = require('../models/JobApplication');
const User = require('../models/User');
const { AppError } = require('../middleware/errorHandler');
const { sendResponse } = require('../utils/response');

const getJobsState = async (req, res, next) => {
  try {
    const [myApplications, countsAgg] = await Promise.all([
      JobApplication.find({ user: req.user._id }).sort({ submittedAt: -1 }),
      JobApplication.aggregate([
        { $group: { _id: '$jobId', count: { $sum: 1 } } },
      ]),
    ]);

    const applicantCounts = {};
    countsAgg.forEach((row) => {
      if (row._id) applicantCounts[row._id] = row.count;
    });

    return sendResponse(res, 200, 'Job state fetched successfully.', {
      savedJobIds: Array.isArray(req.user.savedJobIds) ? req.user.savedJobIds : [],
      applications: myApplications,
      applicantCounts,
    });
  } catch (err) {
    return next(err);
  }
};

const toggleSaveJob = async (req, res, next) => {
  try {
    const jobId = String(req.params.jobId || '').trim();
    if (!jobId) {
      return next(new AppError('Job ID is required.', 400));
    }

    const currentSaved = Array.isArray(req.user.savedJobIds) ? req.user.savedJobIds : [];
    const exists = currentSaved.includes(jobId);
    const updateOp = exists
      ? { $pull: { savedJobIds: jobId } }
      : { $addToSet: { savedJobIds: jobId } };

    const updatedUser = await User.findByIdAndUpdate(req.user._id, updateOp, {
      returnDocument: 'after',
    });

    return sendResponse(res, 200, exists ? 'Job removed from saved items.' : 'Job saved.', {
      jobId,
      isSaved: !exists,
      savedJobIds: updatedUser.savedJobIds,
    });
  } catch (err) {
    return next(err);
  }
};

const applyToJob = async (req, res, next) => {
  try {
    const jobId = String(req.params.jobId || '').trim();
    if (!jobId) {
      return next(new AppError('Job ID is required.', 400));
    }

    const existing = await JobApplication.findOne({ user: req.user._id, jobId });
    if (existing) {
      return next(new AppError('You have already applied to this position.', 409));
    }

    const fullName = String(req.body.fullName || req.user.name || '').trim();
    const email = String(req.body.email || req.user.email || '').trim().toLowerCase();
    if (!fullName || !email) {
      return next(new AppError('Full name and email are required to apply.', 400));
    }

    const parsedSubmittedAt = req.body.submittedAt ? new Date(req.body.submittedAt) : new Date();
    const submittedAt = Number.isNaN(parsedSubmittedAt.getTime()) ? new Date() : parsedSubmittedAt;

    const application = await JobApplication.create({
      user: req.user._id,
      jobId,
      jobTitle: String(req.body.jobTitle || '').trim(),
      company: String(req.body.company || '').trim(),
      fullName,
      email,
      phone: String(req.body.phone || '').trim(),
      city: String(req.body.city || '').trim(),
      resumeLabel: String(req.body.resumeLabel || 'OverThink Verified Profile').trim(),
      yearsExp: Math.max(0, Number(req.body.yearsExp) || 0),
      meetsQualification: String(req.body.meetsQualification || 'Yes').trim(),
      matchesWorkMode: String(req.body.matchesWorkMode || 'Yes').trim(),
      coverNote: String(req.body.coverNote || '').trim(),
      followCompany: req.body.followCompany !== false && req.body.followCompany !== 'false',
      submittedAt,
    });

    const totalApplicants = await JobApplication.countDocuments({ jobId });

    return sendResponse(res, 201, 'Job application saved successfully.', {
      application,
      applicantsCount: totalApplicants,
    });
  } catch (err) {
    if (err.code === 11000) {
      return next(new AppError('You have already applied to this position.', 409));
    }
    return next(err);
  }
};

module.exports = {
  getJobsState,
  toggleSaveJob,
  applyToJob,
};
