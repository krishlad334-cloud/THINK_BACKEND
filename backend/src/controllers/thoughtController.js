const Thought = require('../models/Thought');
const Conversation = require('../models/Conversation');
const Notification = require('../models/Notification');
const User = require('../models/User');
const { AppError } = require('../middleware/errorHandler');
const { sendResponse } = require('../utils/response');
const { sanitizeTags, sanitizeAttachments } = require('../utils/sanitize');

const escapeRegex = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const isPrivilegedOrOwner = (reqUser, thought) => {
  if (!reqUser) return false;
  if (['consultant', 'admin'].includes(reqUser.role)) return true;
  if (thought.user && thought.user._id && thought.user._id.equals(reqUser._id)) return true;
  if (thought.user && typeof thought.user.equals === 'function' && thought.user.equals(reqUser._id)) return true;
  return Boolean(thought.email && reqUser.email && thought.email.toLowerCase() === reqUser.email.toLowerCase());
};

const createThought = async (req, res, next) => {
  try {
    const name = (req.body.name || req.user?.name || '').trim();
    const email = (req.body.email || req.user?.email || '').trim().toLowerCase();
    const message = (req.body.message || '').trim();
    const title = (req.body.title || message.split('\n')[0].slice(0, 80)).trim();
    const description = (req.body.description || message).trim();

    const thought = await Thought.create({
      user: req.user ? req.user._id : null,
      name,
      email,
      title,
      description,
      category: req.body.category || 'other',
      message,
      solverType: req.body.solverType || 'human',
      urgency: req.body.urgency || 'Standard',
      tags: sanitizeTags(req.body.tags, req.body.category),
      attachments: sanitizeAttachments(req.body.attachments),
    });

    Notification.create({
      recipient: null,
      recipientRole: 'consultant',
      title: 'New OverThink Submitted',
      message: `${thought.name} submitted: "${thought.title.slice(0, 45)}"`,
      type: 'thought_matched',
      thought: thought._id,
    }).catch((err) => console.warn('[Notification Error]', err.message));

    await thought.populate('user', 'name email role avatar');
    await thought.populate('assignedConsultant', 'name role avatar');

    return sendResponse(
      res,
      201,
      'Your thought has been submitted! Expect a solution within 24 hours.',
      { thought }
    );
  } catch (err) {
    return next(err);
  }
};

const getThoughts = async (req, res, next) => {
  try {
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 10;
    const skip = (page - 1) * limit;

    const filter = {};
    if (req.query.status) filter.status = req.query.status;
    if (req.query.category) filter.category = req.query.category;
    if (req.query.solverType) filter.solverType = req.query.solverType;

    if (req.query.q && String(req.query.q).trim()) {
      const regex = new RegExp(escapeRegex(String(req.query.q).trim()), 'i');
      filter.$or = [
        { name: regex },
        { email: regex },
        { title: regex },
        { message: regex },
      ];
    }

    const [thoughts, total] = await Promise.all([
      Thought.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate('user', 'name email role avatar')
        .populate('assignedConsultant', 'name email role avatar')
        .populate({
          path: 'replies',
          options: { sort: { createdAt: 1 } },
          populate: { path: 'responder', select: 'name role avatar' },
        }),
      Thought.countDocuments(filter),
    ]);

    return sendResponse(res, 200, 'Thoughts fetched successfully.', {
      thoughts,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit) || 1,
      },
    });
  } catch (err) {
    return next(err);
  }
};

const getMyThoughts = async (req, res, next) => {
  try {
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 20;
    const skip = (page - 1) * limit;

    const filter = {
      $or: [{ user: req.user._id }, { email: req.user.email.toLowerCase() }],
    };

    if (req.query.status) filter.status = req.query.status;
    if (req.query.category) filter.category = req.query.category;

    const [thoughts, total] = await Promise.all([
      Thought.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate('user', 'name email role avatar')
        .populate('assignedConsultant', 'name role avatar')
        .populate({
          path: 'replies',
          options: { sort: { createdAt: 1 } },
          populate: { path: 'responder', select: 'name role avatar' },
        }),
      Thought.countDocuments(filter),
    ]);

    return sendResponse(res, 200, 'Your thoughts fetched successfully.', {
      thoughts,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit) || 1,
      },
    });
  } catch (err) {
    return next(err);
  }
};

const getThoughtById = async (req, res, next) => {
  try {
    const thought = await Thought.findById(req.params.id)
      .populate('user', 'name role avatar')
      .populate('assignedConsultant', 'name role avatar')
      .populate({
        path: 'replies',
        options: { sort: { createdAt: 1 } },
        populate: { path: 'responder', select: 'name role avatar' },
      });

    if (!thought) {
      return next(new AppError('Thought not found.', 404));
    }

    const result = thought.toJSON();
    if (!isPrivilegedOrOwner(req.user, thought)) {
      delete result.email;
    }

    return sendResponse(res, 200, 'Thought fetched successfully.', {
      thought: result,
    });
  } catch (err) {
    return next(err);
  }
};

const acceptThought = async (req, res, next) => {
  try {
    const thought = await Thought.findById(req.params.id).populate('user', 'name avatar');
    if (!thought) {
      return next(new AppError('Thought not found.', 404));
    }

    const existingConv = await Conversation.findOne({ thought: thought._id });
    if (existingConv) {
      if (existingConv.consultant.equals(req.user._id) || req.user.role === 'admin') {
        await thought.populate('user', 'name email role avatar');
        await thought.populate('assignedConsultant', 'name role avatar');
        await thought.populate({
          path: 'replies',
          options: { sort: { createdAt: 1 } },
          populate: { path: 'responder', select: 'name role avatar' },
        });
        return sendResponse(res, 200, 'You already accepted this OverThink.', {
          thought,
          conversation: existingConv,
          alreadyAccepted: true,
        });
      }
      return next(new AppError('This OverThink has already been accepted by another consultant.', 409));
    }

    const claimedThought = await Thought.findOneAndUpdate(
      {
        _id: thought._id,
        $or: [{ assignedConsultant: null }, { assignedConsultant: req.user._id }],
      },
      {
        $set: {
          status: 'accepted',
          assignedConsultant: req.user._id,
        },
      },
      { new: true }
    ).populate('user', 'name avatar');

    if (!claimedThought) {
      return next(new AppError('This OverThink has already been claimed by another consultant.', 409));
    }

    const conversation = await Conversation.create({
      thought: claimedThought._id,
      client: claimedThought.user ? claimedThought.user._id : null,
      clientName: claimedThought.name,
      clientAvatar: claimedThought.user?.avatar || '',
      consultant: req.user._id,
      consultantName: req.user.name,
      consultantAvatar: req.user.avatar || '',
      status: 'accepted',
      messages: [
        {
          sender: claimedThought.user ? claimedThought.user._id : null,
          senderName: claimedThought.name,
          senderAvatar: claimedThought.user?.avatar || '',
          senderRole: 'client',
          isProblemPost: true,
          problemTitle: claimedThought.title || claimedThought.message.slice(0, 80),
          problemDescription: claimedThought.description || claimedThought.message,
          text: claimedThought.message,
          attachments: claimedThought.attachments || [],
          isRead: true,
        },
      ],
    });

    if (claimedThought.user) {
      Notification.create({
        recipient: claimedThought.user._id,
        recipientRole: 'client',
        title: 'OverThink Accepted!',
        message: `${req.user.name} accepted your OverThink and opened a consultation room.`,
        type: 'thought_accepted',
        thought: claimedThought._id,
        conversation: conversation._id,
      }).catch((err) => console.warn('[Notification Error]', err.message));
    }

    await claimedThought.populate('user', 'name email role avatar');
    await claimedThought.populate('assignedConsultant', 'name role avatar');

    return sendResponse(res, 201, 'OverThink accepted and consultation room created.', {
      thought: claimedThought,
      conversation,
      alreadyAccepted: false,
    });
  } catch (err) {
    return next(err);
  }
};

const updateThoughtStatus = async (req, res, next) => {
  try {
    const { status, solution, aiResponse, aiDiagnosticPlan } = req.body;

    const thought = await Thought.findById(req.params.id);
    if (!thought) {
      return next(new AppError('Thought not found.', 404));
    }

    thought.status = status;
    if (solution !== undefined) thought.solution = solution;
    if (aiResponse !== undefined) thought.aiResponse = String(aiResponse || '').trim();
    if (Array.isArray(aiDiagnosticPlan)) {
      thought.aiDiagnosticPlan = aiDiagnosticPlan
        .map((step) => String(step || '').trim().slice(0, 500))
        .filter(Boolean)
        .slice(0, 25);
    }

    if (['accepted', 'in_progress', 'answered', 'resolved'].includes(status) && !thought.assignedConsultant) {
      thought.assignedConsultant = req.user._id;
    }

    await thought.save();

    await Conversation.updateOne({ thought: thought._id }, { $set: { status } });

    await thought.populate('user', 'name email role avatar');
    await thought.populate('assignedConsultant', 'name role avatar');
    await thought.populate({
      path: 'replies',
      options: { sort: { createdAt: 1 } },
      populate: { path: 'responder', select: 'name role avatar' },
    });

    return sendResponse(res, 200, `Thought status updated to ${status}.`, {
      thought,
    });
  } catch (err) {
    return next(err);
  }
};

const toggleSaveThought = async (req, res, next) => {
  try {
    const thoughtId = String(req.params.id || '').trim();
    const currentSaved = Array.isArray(req.user.savedThoughts) ? req.user.savedThoughts : [];
    const exists = currentSaved.includes(thoughtId);
    const nextSaved = exists
      ? currentSaved.filter((id) => id !== thoughtId)
      : [...currentSaved, thoughtId];

    const updatedUser = await User.findByIdAndUpdate(
      req.user._id,
      { $set: { savedThoughts: nextSaved } },
      { new: true }
    );

    return sendResponse(res, 200, exists ? 'Bookmark removed.' : 'Thought bookmarked.', {
      thoughtId,
      isSaved: !exists,
      savedThoughts: updatedUser.savedThoughts,
    });
  } catch (err) {
    return next(err);
  }
};

const toggleMuteThought = async (req, res, next) => {
  try {
    const thoughtId = String(req.params.id || '').trim();
    const currentMuted = Array.isArray(req.user.mutedThoughtIds) ? req.user.mutedThoughtIds : [];
    const exists = currentMuted.includes(thoughtId);
    const nextMuted = exists
      ? currentMuted.filter((id) => id !== thoughtId)
      : [...currentMuted, thoughtId];

    const updatedUser = await User.findByIdAndUpdate(
      req.user._id,
      { $set: { mutedThoughtIds: nextMuted } },
      { new: true }
    );

    return sendResponse(res, 200, exists ? 'Thought unmuted.' : 'Thought muted.', {
      thoughtId,
      isMuted: !exists,
      mutedThoughtIds: updatedUser.mutedThoughtIds,
    });
  } catch (err) {
    return next(err);
  }
};

module.exports = {
  createThought,
  getThoughts,
  getMyThoughts,
  getThoughtById,
  acceptThought,
  updateThoughtStatus,
  toggleSaveThought,
  toggleMuteThought,
};
