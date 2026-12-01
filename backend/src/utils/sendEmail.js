const nodemailer = require('nodemailer');

let cachedTransporter = null;

const escapeHtml = (str = '') =>
  String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const parseEmailAddress = (raw = '') => {
  const trimmed = String(raw || '').trim();
  const match = trimmed.match(/^(.+?)\s*<([^<>]+)>$/);
  if (match) {
    return {
      name: match[1].replace(/^["']|["']$/g, '').trim(),
      email: match[2].trim(),
    };
  }
  return { name: '', email: trimmed };
};

const getSmtpTransporter = () => {
  if (cachedTransporter) return cachedTransporter;

  const { EMAIL_HOST, EMAIL_PORT, EMAIL_SECURE, EMAIL_USER, EMAIL_PASS } = process.env;
  if (!EMAIL_USER || !EMAIL_PASS) {
    return null;
  }

  cachedTransporter = nodemailer.createTransport({
    host: EMAIL_HOST || 'smtp.gmail.com',
    port: Number(EMAIL_PORT) || 587,
    secure: EMAIL_SECURE === 'true',
    auth: {
      user: EMAIL_USER,
      pass: EMAIL_PASS,
    },
  });

  return cachedTransporter;
};

const sendViaResend = async ({ from, to, subject, text, html }) => {
  const apiKey = process.env.RESEND_API_KEY || process.env.EMAIL_API_KEY;
  if (!apiKey || !from) {
    return {
      sent: false,
      skipped: true,
      provider: 'resend',
      reason: 'RESEND_API_KEY (or EMAIL_API_KEY) and EMAIL_FROM are required for Resend.',
    };
  }

  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      from,
      to: [to],
      subject,
      text,
      html,
    }),
    signal: AbortSignal.timeout(10000),
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.message || `Resend HTTP ${response.status}`);
  }

  return {
    sent: true,
    skipped: false,
    provider: 'resend',
    messageId: payload.id || null,
  };
};

const sendViaBrevo = async ({ from, to, subject, text, html }) => {
  const apiKey = process.env.BREVO_API_KEY || process.env.EMAIL_API_KEY;
  const parsedFrom = parseEmailAddress(from);
  if (!apiKey || !parsedFrom.email) {
    return {
      sent: false,
      skipped: true,
      provider: 'brevo',
      reason: 'BREVO_API_KEY (or EMAIL_API_KEY) and EMAIL_FROM are required for Brevo.',
    };
  }

  const sender = parsedFrom.name
    ? { name: parsedFrom.name, email: parsedFrom.email }
    : { email: parsedFrom.email };

  const response = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: {
      'api-key': apiKey,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      sender,
      to: [{ email: to }],
      subject,
      textContent: text,
      htmlContent: html,
    }),
    signal: AbortSignal.timeout(10000),
  });

  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.message || `Brevo HTTP ${response.status}`);
  }

  return {
    sent: true,
    skipped: false,
    provider: 'brevo',
    messageId: payload.messageId || null,
  };
};

const sendViaSmtp = async ({ from, to, subject, text, html }) => {
  const transporter = getSmtpTransporter();
  if (!transporter) {
    return {
      sent: false,
      skipped: true,
      provider: 'smtp',
      reason: 'SMTP credentials not configured.',
    };
  }

  const resolvedFrom = from || `OverThink <${process.env.EMAIL_USER}>`;
  const info = await transporter.sendMail({
    from: resolvedFrom,
    to,
    subject,
    text,
    html,
  });

  return {
    sent: true,
    skipped: false,
    provider: 'smtp',
    messageId: info.messageId,
  };
};

const resolveProvider = () => {
  const configured = String(process.env.EMAIL_PROVIDER || '').trim().toLowerCase();
  if (configured) return configured;

  if (process.env.RESEND_API_KEY) return 'resend';
  if (process.env.BREVO_API_KEY) return 'brevo';
  if (process.env.EMAIL_USER && process.env.EMAIL_PASS) return 'smtp';
  return 'none';
};

/**
 * Send an email via configured provider ('resend' | 'brevo' | 'smtp' | 'none').
 * Never throws so outbound email issues cannot break API responses.
 */
const sendEmail = async ({ to, subject, text, html, context = 'email' }) => {
  const provider = resolveProvider();
  const from = (process.env.EMAIL_FROM || '').trim();

  if (provider === 'none' || provider === 'disabled') {
    console.info(`[sendEmail] Email disabled/unconfigured. Skipped ${context} -> ${to}`);
    return { sent: false, skipped: true, provider };
  }

  try {
    let result;
    if (provider === 'resend') {
      result = await sendViaResend({ from, to, subject, text, html });
    } else if (provider === 'brevo') {
      result = await sendViaBrevo({ from, to, subject, text, html });
    } else if (provider === 'smtp') {
      result = await sendViaSmtp({ from, to, subject, text, html });
    } else {
      console.warn(`[sendEmail] Unsupported EMAIL_PROVIDER '${provider}'. Skipped ${context} -> ${to}`);
      return { sent: false, skipped: true, provider };
    }

    if (result.skipped) {
      console.info(`[sendEmail] ${result.reason} Skipped ${context} -> ${to}`);
    }
    return result;
  } catch (err) {
    console.error(`[sendEmail] Failed (${provider}) for ${context} -> ${to}:`, err.message);
    return { sent: false, skipped: false, provider, error: err.message };
  }
};

const sendThoughtAnsweredEmail = async ({
  to,
  name,
  thoughtMessage,
  replyMessage,
  responderName,
  thoughtId,
}) => {
  const preview = thoughtMessage.length > 140 ? `${thoughtMessage.slice(0, 140)}...` : thoughtMessage;

  return sendEmail({
    to,
    subject: 'Your OverThink has a new solution!',
    context: `thought ${thoughtId}`,
    text: [
      `Hi ${name},`,
      '',
      `Good news! ${responderName} has answered your OverThink:`,
      `"${preview}"`,
      '',
      'Solution:',
      replyMessage,
      '',
      `Reference ID: ${thoughtId}`,
      '— OverThink Team',
    ].join('\n'),
    html: `
      <div style="font-family: Inter, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; background: #0A0816; color: #F5F3FF; border-radius: 16px;">
        <h2 style="margin: 0 0 12px; color: #5EEAD4;">Your OverThink Has Been Answered</h2>
        <p style="margin: 0 0 16px; color: #CBD5E1;">Hi ${escapeHtml(name)},</p>
        <p style="margin: 0 0 12px; color: #E2E8F0;"><strong>${escapeHtml(responderName)}</strong> shared a solution for your thought:</p>
        <blockquote style="margin: 0 0 16px; padding: 12px 16px; border-left: 3px solid #A855F7; background: #15122B; color: #A9A4C8;">
          ${escapeHtml(preview)}
        </blockquote>
        <div style="padding: 16px; background: #15122B; border: 1px solid #4C4585; border-radius: 12px; color: #F5F3FF; white-space: pre-wrap;">
          ${escapeHtml(replyMessage)}
        </div>
        <p style="margin: 20px 0 0; font-size: 12px; color: #94A3B8;">Reference ID: ${escapeHtml(String(thoughtId))}</p>
      </div>
    `,
  });
};

const sendPasswordResetEmail = async ({ to, name, code, expiresMinutes = 15 }) => {
  const safeName = name || 'there';
  return sendEmail({
    to,
    subject: 'Your OverThink password reset code',
    context: 'password reset',
    text: [
      `Hi ${safeName},`,
      '',
      `Your OverThink one-time password reset code is: ${code}`,
      `This code expires in ${expiresMinutes} minutes.`,
      '',
      'If you did not request a password reset, you can safely ignore this email.',
      '— OverThink Team',
    ].join('\n'),
    html: `
      <div style="font-family: Inter, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; background: #0A0816; color: #F5F3FF; border-radius: 16px;">
        <h2 style="margin: 0 0 12px; color: #5EEAD4;">Password Reset Request</h2>
        <p style="margin: 0 0 16px; color: #CBD5E1;">Hi ${escapeHtml(safeName)},</p>
        <p style="margin: 0 0 16px; color: #E2E8F0;">Use this one-time verification code to reset your OverThink password:</p>
        <div style="margin: 0 0 16px; padding: 16px; text-align: center; font-size: 28px; font-weight: 700; letter-spacing: 6px; background: #15122B; border: 1px solid #4C4585; border-radius: 12px; color: #5EEAD4;">
          ${escapeHtml(code)}
        </div>
        <p style="margin: 0 0 8px; color: #CBD5E1;">This code expires in ${expiresMinutes} minutes.</p>
        <p style="margin: 0; font-size: 12px; color: #94A3B8;">If you did not request a password reset, you can safely ignore this message.</p>
      </div>
    `,
  });
};

module.exports = {
  sendEmail,
  sendThoughtAnsweredEmail,
  sendPasswordResetEmail,
};
