const Thought = require('../models/Thought');
const Conversation = require('../models/Conversation');
const Notification = require('../models/Notification');
const User = require('../models/User');
const { AppError } = require('../middleware/errorHandler');
const { sendResponse } = require('../utils/response');
const { sanitizeStringArray, sanitizeTags, sanitizeAttachments } = require('../utils/sanitize');
const { isEmptyInput, normalizeCategory } = require('../validators/common');
const {
  conversationRoom,
  emitToUser,
  joinRoomForUserSockets,
} = require('../realtime/ioRegistry');
const { dispatchPushNotification } = require('../services/pushService');

const escapeRegex = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const OBJECT_ID_HEX_REGEX = /^[a-fA-F0-9]{24}$/;

const resolvePreferredConsultant = async (tags = [], preferredConsultantId = null) => {
  const rawId =
    preferredConsultantId !== undefined && preferredConsultantId !== null
      ? String(preferredConsultantId).trim()
      : '';
  if (OBJECT_ID_HEX_REGEX.test(rawId)) {
    const byId = await User.findOne({ _id: rawId, role: 'consultant' }).select('_id name role');
    if (byId) return byId;
  }

  const requestedTag = Array.isArray(tags)
    ? tags.find((tag) => /^Requested:\s*.+$/i.test(String(tag || '').trim()))
    : null;
  if (!requestedTag) return null;

  const consultantName = String(requestedTag).trim().replace(/^Requested:\s*/i, '').trim();
  if (!consultantName) return null;

  return User.findOne({
    role: 'consultant',
    name: new RegExp(`^${escapeRegex(consultantName)}$`, 'i'),
  }).select('_id name role');
};

const notifyPreferredConsultant = async (thought, preferredConsultantId) => {
  try {
    const preferredConsultant = await resolvePreferredConsultant(thought.tags, preferredConsultantId);
    if (!preferredConsultant?._id) return;

    const notification = await Notification.create({
      recipient: preferredConsultant._id,
      recipientRole: 'consultant',
      title: 'Direct Consultation Request',
      message: `${thought.name} requested you for: "${thought.title.slice(0, 45)}"`,
      type: 'thought_matched',
      thought: thought._id,
    });

    if (notification) {
      emitToUser(preferredConsultant._id, 'notification:new', { notification });
    }
  } catch (err) {
    console.warn('[Preferred Consultant Notification Error]', err.message);
  }
};

const buildThoughtPopulateSpec = ({ includeConsultantEmail = false } = {}) => [
  { path: 'user', select: 'name email role avatar' },
  {
    path: 'assignedConsultant',
    select: includeConsultantEmail ? 'name email role avatar' : 'name role avatar',
  },
  {
    path: 'replies',
    options: { sort: { createdAt: 1 } },
    populate: { path: 'responder', select: 'name role avatar' },
  },
];

const THOUGHT_POPULATE_SPEC = buildThoughtPopulateSpec();

const execLeanQuery = (query) => (query && typeof query.lean === 'function' ? query.lean() : query);

const serializeThoughtOutput = (doc) => {
  if (!doc) return doc;
  const plain = typeof doc.toJSON === 'function' ? doc.toJSON() : { ...doc };
  delete plain.__v;
  if (!plain.id && plain._id) {
    plain.id = String(plain._id);
  }
  if (Array.isArray(plain.replies)) {
    plain.replies = plain.replies.map((reply) => {
      if (!reply || typeof reply !== 'object') return reply;
      const serialized = typeof reply.toJSON === 'function' ? reply.toJSON() : { ...reply };
      delete serialized.__v;
      return serialized;
    });
  } else {
    plain.replies = [];
  }
  return plain;
};

const fetchPaginatedThoughts = async (filter, { page, limit, includeConsultantEmail = false }) => {
  const skip = (page - 1) * limit;
  const baseQuery = Thought.find(filter)
    .sort({ createdAt: -1 })
    .skip(skip)
    .limit(limit);
  const selectedQuery = typeof baseQuery.select === 'function' ? baseQuery.select('-__v') : baseQuery;
  const populatedQuery = selectedQuery.populate(buildThoughtPopulateSpec({ includeConsultantEmail }));

  const [rawThoughts, total] = await Promise.all([
    execLeanQuery(populatedQuery),
    Thought.countDocuments(filter),
  ]);

  return {
    thoughts: Array.isArray(rawThoughts) ? rawThoughts.map(serializeThoughtOutput) : [],
    pagination: {
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1,
    },
  };
};

const isPrivilegedOrOwner = (reqUser, thought) => {
  if (!reqUser) return false;
  if (['consultant', 'admin'].includes(reqUser.role)) return true;
  if (thought.user && thought.user._id && thought.user._id.equals(reqUser._id)) return true;
  if (thought.user && typeof thought.user.equals === 'function' && thought.user.equals(reqUser._id)) {
    return true;
  }
  return Boolean(
    thought.email && reqUser.email && thought.email.toLowerCase() === reqUser.email.toLowerCase()
  );
};

const buildAcceptedConversationPayload = (claimedThought, clientUser, consultantUser) => ({
  thought: claimedThought._id,
  client: clientUser ? clientUser._id : null,
  clientName: claimedThought.name,
  clientAvatar: clientUser?.avatar || '',
  consultant: consultantUser._id,
  consultantName: consultantUser.name,
  consultantAvatar: consultantUser.avatar || '',
  status: 'accepted',
  messages: [
    {
      sender: clientUser ? clientUser._id : null,
      senderName: claimedThought.name,
      senderAvatar: clientUser?.avatar || '',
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

const createThought = async (req, res, next) => {
  try {
    const name = (req.body.name || req.user?.name || '').trim();
    const email = (req.body.email || req.user?.email || '').trim().toLowerCase();
    const message = (req.body.message || '').trim();
    const title = (req.body.title || message.split('\n')[0].slice(0, 80)).trim();
    const description = (req.body.description || message).trim();
    const category = isEmptyInput(req.body.category)
      ? 'other'
      : normalizeCategory(req.body.category) || 'other';

    const thought = await Thought.create({
      user: req.user ? req.user._id : null,
      name,
      email,
      title,
      description,
      category,
      message,
      solverType: req.body.solverType || 'human',
      urgency: req.body.urgency || 'Standard',
      tags: sanitizeTags(req.body.tags, category),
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

    notifyPreferredConsultant(thought, req.body.preferredConsultantId).catch((err) =>
      console.warn('[Preferred Consultant Notification Error]', err.message)
    );

    const responseThought =
      req.user && typeof thought.toJSON === 'function'
        ? {
            ...thought.toJSON(),
            user: {
              _id: req.user._id,
              name: req.user.name,
              email: req.user.email,
              role: req.user.role,
              avatar: req.user.avatar || '',
            },
          }
        : thought;

    return sendResponse(
      res,
      201,
      'Your thought has been submitted! Expect a solution within 24 hours.',
      { thought: responseThought }
    );
  } catch (err) {
    return next(err);
  }
};

const getThoughts = async (req, res, next) => {
  try {
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 10;

    const filter = {};
    if (req.query.status) filter.status = req.query.status;
    if (req.query.category) filter.category = req.query.category;
    if (req.query.solverType) filter.solverType = req.query.solverType;

    const search = typeof req.query.q === 'string' ? req.query.q.trim().slice(0, 200) : '';
    if (search) {
      const regex = new RegExp(escapeRegex(search), 'i');
      filter.$or = [{ name: regex }, { email: regex }, { title: regex }, { message: regex }];
    }

    const result = await fetchPaginatedThoughts(filter, {
      page,
      limit,
      includeConsultantEmail: true,
    });

    return sendResponse(res, 200, 'Thoughts fetched successfully.', result);
  } catch (err) {
    return next(err);
  }
};

const getMyThoughts = async (req, res, next) => {
  try {
    const page = Number(req.query.page) || 1;
    const limit = Number(req.query.limit) || 20;

    const filter = {
      $or: [{ user: req.user._id }, { email: req.user.email.toLowerCase() }],
    };

    if (req.query.status) filter.status = req.query.status;
    if (req.query.category) filter.category = req.query.category;
    if (req.query.solverType) filter.solverType = req.query.solverType;

    const result = await fetchPaginatedThoughts(filter, { page, limit });

    return sendResponse(res, 200, 'Your thoughts fetched successfully.', result);
  } catch (err) {
    return next(err);
  }
};

const getThoughtById = async (req, res, next) => {
  try {
    const query = Thought.findById(req.params.id);
    const selected = typeof query.select === 'function' ? query.select('-__v') : query;
    const populated = selected
      .populate('user', 'name role avatar')
      .populate('assignedConsultant', 'name role avatar')
      .populate({
        path: 'replies',
        options: { sort: { createdAt: 1 } },
        populate: { path: 'responder', select: 'name role avatar' },
      });
    const thought = await execLeanQuery(populated);

    if (!thought) {
      return next(new AppError('Thought not found.', 404));
    }

    const result = serializeThoughtOutput(thought);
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
    const thought = await Thought.findById(req.params.id);
    if (!thought) {
      return next(new AppError('Thought not found.', 404));
    }

    const existingConv = await Conversation.findOne({ thought: thought._id }).populate(
      'thought',
      'title category status urgency'
    );
    if (existingConv) {
      if (existingConv.consultant.equals(req.user._id) || req.user.role === 'admin') {
        await thought.populate(THOUGHT_POPULATE_SPEC);
        return sendResponse(res, 200, 'You already accepted this OverThink.', {
          thought,
          conversation: existingConv,
          alreadyAccepted: true,
        });
      }
      return next(new AppError('This OverThink has already been accepted by another consultant.', 409));
    }

    const previousStatus = thought.status;
    const previousAssignee = thought.assignedConsultant || null;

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
      { returnDocument: 'after' }
    ).populate('user', 'name email role avatar');

    if (!claimedThought) {
      return next(new AppError('This OverThink has already been claimed by another consultant.', 409));
    }

    let clientUser = claimedThought.user;
    if (!clientUser && claimedThought.email) {
      clientUser = await User.findOne({ email: claimedThought.email.toLowerCase() }).select(
        'name email role avatar'
      );
      if (clientUser) {
        await Thought.updateOne(
          { _id: claimedThought._id, user: null },
          { $set: { user: clientUser._id } }
        );
        claimedThought.user = clientUser;
      }
    }

    let conversation;
    try {
      conversation = await Conversation.create(
        buildAcceptedConversationPayload(claimedThought, clientUser, req.user)
      );
    } catch (convErr) {
      if (convErr.code === 11000) {
        const raceConv = await Conversation.findOne({ thought: claimedThought._id }).populate(
          'thought',
          'title category status urgency'
        );
        if (raceConv && (raceConv.consultant.equals(req.user._id) || req.user.role === 'admin')) {
          await claimedThought.populate(THOUGHT_POPULATE_SPEC);
          return sendResponse(res, 200, 'You already accepted this OverThink.', {
            thought: claimedThought,
            conversation: raceConv,
            alreadyAccepted: true,
          });
        }
        return next(new AppError('This OverThink has already been accepted by another consultant.', 409));
      }

      // Roll back the thought claim so a failed conversation creation leaves no dangling accepted state
      await Thought.updateOne(
        { _id: claimedThought._id, assignedConsultant: req.user._id },
        { $set: { status: previousStatus, assignedConsultant: previousAssignee } }
      ).catch(() => {});
      throw convErr;
    }

    if (claimedThought.user) {
      Notification.create({
        recipient: claimedThought.user._id,
        recipientRole: 'client',
        title: 'OverThink Accepted!',
        message: `${req.user.name} accepted your OverThink and opened a consultation room.`,
        type: 'thought_accepted',
        thought: claimedThought._id,
        conversation: conversation._id,
      })
        .then((notification) => {
          if (notification) {
            emitToUser(claimedThought.user._id, 'notification:new', { notification });
          }
        })
        .catch((err) => console.warn('[Notification Error]', err.message));

      void dispatchPushNotification({
        userId: claimedThought.user._id,
        title: 'OverThink Accepted!',
        body: `${req.user.name || 'A consultant'} accepted your OverThink and opened a consultation room.`,
        priority: 'high',
        channelId: 'default',
        onlyWhenOffline: true,
        data: {
          type: 'thought:accepted',
          thoughtId: String(claimedThought._id),
          conversationId: String(conversation._id),
          consultantId: String(req.user._id),
        },
      }).catch(() => {});
    }

    await Promise.all([
      claimedThought.populate(THOUGHT_POPULATE_SPEC),
      conversation.populate('thought', 'title category status urgency'),
    ]);

    const roomName = conversationRoom(conversation._id);
    joinRoomForUserSockets(req.user._id, roomName);
    if (conversation.client) {
      joinRoomForUserSockets(conversation.client, roomName);
      emitToUser(conversation.client, 'conversation:created', { conversation });
    }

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
    if (aiResponse !== undefined && aiResponse !== null) {
      thought.aiResponse = String(aiResponse).trim();
    }
    if (Array.isArray(aiDiagnosticPlan)) {
      thought.aiDiagnosticPlan = sanitizeStringArray(aiDiagnosticPlan, 25, 500);
    }

    if (
      ['accepted', 'in_progress', 'answered', 'resolved'].includes(status) &&
      !thought.assignedConsultant
    ) {
      thought.assignedConsultant = req.user._id;
    }

    await thought.save();
    Conversation.updateOne({ thought: thought._id }, { $set: { status } }).catch((err) =>
      console.warn('[Thought Status Conversation Sync Error]', err.message)
    );
    await thought.populate(THOUGHT_POPULATE_SPEC);

    return sendResponse(res, 200, `Thought status updated to ${status}.`, {
      thought,
    });
  } catch (err) {
    return next(err);
  }
};

const toggleUserThoughtList = async (
  req,
  res,
  next,
  { field, flagKey, addedMessage, removedMessage }
) => {
  try {
    const thoughtId = String(req.params.id || '').trim();
    const currentList = Array.isArray(req.user[field]) ? req.user[field] : [];
    const exists = currentList.includes(thoughtId);

    if (!exists) {
      const thoughtExists = await Thought.exists({ _id: thoughtId });
      if (!thoughtExists) {
        return next(new AppError('Thought not found.', 404));
      }
    }

    const updateOp = exists
      ? { $pull: { [field]: thoughtId } }
      : { $addToSet: { [field]: thoughtId } };

    const updatedUser = await User.findByIdAndUpdate(req.user._id, updateOp, {
      returnDocument: 'after',
    });

    return sendResponse(res, 200, exists ? removedMessage : addedMessage, {
      thoughtId,
      [flagKey]: !exists,
      [field]: updatedUser[field],
    });
  } catch (err) {
    return next(err);
  }
};

const toggleSaveThought = (req, res, next) =>
  toggleUserThoughtList(req, res, next, {
    field: 'savedThoughts',
    flagKey: 'isSaved',
    addedMessage: 'Thought bookmarked.',
    removedMessage: 'Bookmark removed.',
  });

const toggleMuteThought = (req, res, next) =>
  toggleUserThoughtList(req, res, next, {
    field: 'mutedThoughtIds',
    flagKey: 'isMuted',
    addedMessage: 'Thought muted.',
    removedMessage: 'Thought unmuted.',
  });

module.exports = {
  THOUGHT_POPULATE_SPEC,
  buildThoughtPopulateSpec,
  createThought,
  getThoughts,
  getMyThoughts,
  getThoughtById,
  acceptThought,
  updateThoughtStatus,
  toggleSaveThought,
  toggleMuteThought,
};
