const Reply = require('../models/Reply');
const Thought = require('../models/Thought');
const User = require('../models/User');
const Conversation = require('../models/Conversation');
const Notification = require('../models/Notification');
const { AppError } = require('../middleware/errorHandler');
const { sendResponse } = require('../utils/response');
const { sendThoughtAnsweredEmail } = require('../utils/sendEmail');
const { sanitizeStringArray } = require('../utils/sanitize');
const { emitToUser } = require('../realtime/ioRegistry');
const { THOUGHT_POPULATE_SPEC } = require('./thoughtController');

const execLeanQuery = (query) => (query && typeof query.lean === 'function' ? query.lean() : query);

const resolveThoughtRecipientUser = async (thought) => {
  if (thought.user) {
    return User.findById(thought.user).select('name email role avatar preferences').lean();
  }
  if (thought.email) {
    return User.findOne({ email: thought.email.toLowerCase() })
      .select('name email role avatar preferences')
      .lean();
  }
  return null;
};

const createReply = async (req, res, next) => {
  try {
    const thoughtId = req.body.thought || req.body.thoughtId;
    const { message, responderType, actionChecklist } = req.body;

    const thought = await Thought.findById(thoughtId);
    if (!thought) {
      return next(new AppError('Thought not found.', 404));
    }

    const resolvedResponderType =
      responderType || (req.user.role === 'admin' ? 'admin' : 'consultant');
    const isAI = resolvedResponderType === 'AI';
    const responderName = isAI ? 'OverThink AI' : req.user.name;

    const reply = await Reply.create({
      thought: thought._id,
      responder: isAI ? null : req.user._id,
      responderType: resolvedResponderType,
      responderName,
      message: message.trim(),
      actionChecklist: sanitizeStringArray(actionChecklist, 30, 300),
    });

    thought.status = 'answered';
    if (!isAI && !thought.assignedConsultant) {
      thought.assignedConsultant = req.user._id;
    }
    await thought.save();

    // Non-blocking conversation status sync, notification creation, and email dispatch
    Conversation.updateOne({ thought: thought._id }, { $set: { status: 'answered' } }).catch(
      (err) => console.warn('[Reply Conversation Sync Error]', err.message)
    );

    if (thought.user) {
      Notification.create({
        recipient: thought.user,
        recipientRole: 'client',
        title: 'Your OverThink Was Answered',
        message: `${responderName} posted a solution to "${(thought.title || thought.message).slice(0, 50)}"`,
        type: 'thought_answered',
        thought: thought._id,
      })
        .then((notification) => {
          if (notification) {
            emitToUser(thought.user, 'notification:new', { notification });
          }
        })
        .catch((err) => console.warn('[Notification Error]', err.message));
    }

    Promise.resolve()
      .then(async () => {
        const recipientUser = await resolveThoughtRecipientUser(thought);
        if (!thought.user && recipientUser?._id) {
          await Thought.updateOne(
            { _id: thought._id, user: null },
            { $set: { user: recipientUser._id } }
          ).catch(() => {});

          const notification = await Notification.create({
            recipient: recipientUser._id,
            recipientRole: 'client',
            title: 'Your OverThink Was Answered',
            message: `${responderName} posted a solution to "${(thought.title || thought.message).slice(0, 50)}"`,
            type: 'thought_answered',
            thought: thought._id,
          }).catch(() => null);

          if (notification) {
            emitToUser(recipientUser._id, 'notification:new', { notification });
          }
        }

        if (recipientUser?.preferences?.emailNotifications === false) {
          return;
        }

        await sendThoughtAnsweredEmail({
          to: thought.email,
          name: thought.name,
          thoughtMessage: thought.message,
          replyMessage: reply.message,
          responderName,
          thoughtId: thought._id,
        });
      })
      .catch((emailErr) => {
        console.error('[Reply Email Notification Error]', emailErr.message);
      });

    await Promise.all([
      reply.populate('responder', 'name role avatar'),
      thought.populate(THOUGHT_POPULATE_SPEC),
    ]);

    return sendResponse(res, 201, 'Reply submitted and thought marked as answered.', {
      reply,
      thought,
      emailNotification: { sent: false, queued: true, skipped: false },
    });
  } catch (err) {
    return next(err);
  }
};

const getRepliesByThought = async (req, res, next) => {
  try {
    const replyQuery = Reply.find({ thought: req.params.thoughtId });
    const selectedReplies =
      typeof replyQuery.select === 'function' ? replyQuery.select('-__v') : replyQuery;
    const populatedReplies = selectedReplies
      .sort({ createdAt: 1 })
      .populate('responder', 'name role avatar');

    const [thoughtExists, replies] = await Promise.all([
      Thought.exists({ _id: req.params.thoughtId }),
      execLeanQuery(populatedReplies),
    ]);

    if (!thoughtExists) {
      return next(new AppError('Thought not found.', 404));
    }

    return sendResponse(res, 200, 'Replies fetched successfully.', {
      replies,
    });
  } catch (err) {
    return next(err);
  }
};

module.exports = {
  createReply,
  getRepliesByThought,
};
