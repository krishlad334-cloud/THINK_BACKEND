const Reply = require('../models/Reply');
const Thought = require('../models/Thought');
const User = require('../models/User');
const Conversation = require('../models/Conversation');
const Notification = require('../models/Notification');
const { AppError } = require('../middleware/errorHandler');
const { sendResponse } = require('../utils/response');
const { sendThoughtAnsweredEmail } = require('../utils/sendEmail');
const { sanitizeStringArray } = require('../utils/sanitize');
const { THOUGHT_POPULATE_SPEC } = require('./thoughtController');

const resolveThoughtRecipientUser = async (thought) => {
  if (thought.user) {
    return User.findById(thought.user).select('name email role avatar preferences');
  }
  if (thought.email) {
    return User.findOne({ email: thought.email.toLowerCase() }).select(
      'name email role avatar preferences'
    );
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

    const recipientUser = await resolveThoughtRecipientUser(thought);
    if (!thought.user && recipientUser) {
      thought.user = recipientUser._id;
    }

    thought.status = 'answered';
    if (!isAI && !thought.assignedConsultant) {
      thought.assignedConsultant = req.user._id;
    }
    await thought.save();
    await Conversation.updateOne({ thought: thought._id }, { $set: { status: 'answered' } });

    if (thought.user) {
      Notification.create({
        recipient: thought.user,
        recipientRole: 'client',
        title: 'Your OverThink Was Answered',
        message: `${responderName} posted a solution to "${(thought.title || thought.message).slice(0, 50)}"`,
        type: 'thought_answered',
        thought: thought._id,
      }).catch((err) => console.warn('[Notification Error]', err.message));
    }

    let emailNotification = { sent: false, skipped: true };
    const allowsEmail = recipientUser?.preferences?.emailNotifications !== false;

    if (!allowsEmail) {
      emailNotification = {
        sent: false,
        skipped: true,
        reason: 'Recipient disabled email notifications in preferences.',
      };
    } else {
      try {
        emailNotification = await sendThoughtAnsweredEmail({
          to: thought.email,
          name: thought.name,
          thoughtMessage: thought.message,
          replyMessage: reply.message,
          responderName,
          thoughtId: thought._id,
        });
      } catch (emailErr) {
        console.error('[Reply Email Notification Error]', emailErr.message);
        emailNotification = { sent: false, skipped: false, error: emailErr.message };
      }
    }

    await Promise.all([
      reply.populate('responder', 'name role avatar'),
      thought.populate(THOUGHT_POPULATE_SPEC),
    ]);

    return sendResponse(res, 201, 'Reply submitted and thought marked as answered.', {
      reply,
      thought,
      emailNotification,
    });
  } catch (err) {
    return next(err);
  }
};

const getRepliesByThought = async (req, res, next) => {
  try {
    const thought = await Thought.findById(req.params.thoughtId).select('_id');
    if (!thought) {
      return next(new AppError('Thought not found.', 404));
    }

    const replies = await Reply.find({ thought: req.params.thoughtId })
      .sort({ createdAt: 1 })
      .populate('responder', 'name role avatar');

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
