const nodemailer = require('nodemailer');

let cachedTransporter = null;
let cachedTransporterKey = null;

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

const isConfiguredValue = (val) => {
  const trimmed = String(val || '').trim();
  return Boolean(
    trimmed &&
      !trimmed.startsWith('replace_with_') &&
      !trimmed.startsWith('your_smtp_') &&
      !trimmed.endsWith('@example.com')
  );
};

const pickConfiguredEnv = (...keys) => {
  for (const key of keys) {
    if (isConfiguredValue(process.env[key])) {
      return process.env[key].trim();
    }
  }
  return '';
};

const getSmtpTransporter = () => {
  const { EMAIL_HOST, EMAIL_PORT, EMAIL_SECURE, EMAIL_USER, EMAIL_PASS } = process.env;
  if (!isConfiguredValue(EMAIL_USER) || !isConfiguredValue(EMAIL_PASS)) {
    return null;
  }

  const host = EMAIL_HOST || 'smtp.gmail.com';
  const port = Number(EMAIL_PORT) || 587;
  const secure = EMAIL_SECURE === 'true';
  const configKey = `${host}:${port}:${secure}:${EMAIL_USER}`;

  if (cachedTransporter && cachedTransporterKey === configKey) {
    return cachedTransporter;
  }

  cachedTransporterKey = configKey;
  cachedTransporter = nodemailer.createTransport({
    host,
    port,
    secure,
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 10000,
    auth: {
      user: EMAIL_USER,
      pass: EMAIL_PASS,
    },
  });

  return cachedTransporter;
};

const sendViaResend = async ({ from, to, subject, text, html }) => {
  const apiKey = pickConfiguredEnv('RESEND_API_KEY', 'EMAIL_API_KEY');
  const parsedFrom = parseEmailAddress(from);
  if (!apiKey || !isConfiguredValue(parsedFrom.email)) {
    return {
      sent: false,
      skipped: true,
      provider: 'resend',
      reason: 'RESEND_API_KEY (or EMAIL_API_KEY) and a non-placeholder EMAIL_FROM are required for Resend.',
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
  const apiKey = pickConfiguredEnv('BREVO_API_KEY', 'EMAIL_API_KEY');
  const parsedFrom = parseEmailAddress(from);
  if (!apiKey || !isConfiguredValue(parsedFrom.email)) {
    return {
      sent: false,
      skipped: true,
      provider: 'brevo',
      reason: 'BREVO_API_KEY (or EMAIL_API_KEY) and a non-placeholder EMAIL_FROM are required for Brevo.',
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

  if (isConfiguredValue(process.env.RESEND_API_KEY)) return 'resend';
  if (isConfiguredValue(process.env.BREVO_API_KEY)) return 'brevo';
  if (isConfiguredValue(process.env.EMAIL_USER) && isConfiguredValue(process.env.EMAIL_PASS)) return 'smtp';
  return 'none';
};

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
  const safeName = String(name || 'there');
  const safeThoughtMessage = String(thoughtMessage || '');
  const safeReplyMessage = String(replyMessage || '');
  const safeResponderName = String(responderName || 'OverThink Team');
  const preview =
    safeThoughtMessage.length > 140 ? `${safeThoughtMessage.slice(0, 140)}...` : safeThoughtMessage;

  return sendEmail({
    to,
    subject: 'Your OverThink has a new solution!',
    context: `thought ${thoughtId}`,
    text: [
      `Hi ${safeName},`,
      '',
      `Good news! ${safeResponderName} has answered your OverThink:`,
      `"${preview}"`,
      '',
      'Solution:',
      safeReplyMessage,
      '',
      `Reference ID: ${thoughtId}`,
      '— OverThink Team',
    ].join('\n'),
    html: `
      <div style="font-family: Inter, Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 24px; background: #0A0816; color: #F5F3FF; border-radius: 16px;">
        <h2 style="margin: 0 0 12px; color: #5EEAD4;">Your OverThink Has Been Answered</h2>
        <p style="margin: 0 0 16px; color: #CBD5E1;">Hi ${escapeHtml(safeName)},</p>
        <p style="margin: 0 0 12px; color: #E2E8F0;"><strong>${escapeHtml(safeResponderName)}</strong> shared a solution for your thought:</p>
        <blockquote style="margin: 0 0 16px; padding: 12px 16px; border-left: 3px solid #A855F7; background: #15122B; color: #A9A4C8;">
          ${escapeHtml(preview)}
        </blockquote>
        <div style="padding: 16px; background: #15122B; border: 1px solid #4C4585; border-radius: 12px; color: #F5F3FF; white-space: pre-wrap;">
          ${escapeHtml(safeReplyMessage)}
        </div>
        <p style="margin: 20px 0 0; font-size: 12px; color: #94A3B8;">Reference ID: ${escapeHtml(String(thoughtId))}</p>
      </div>
    `,
  });
};

const sendPasswordResetOtpEmail = async ({
  to,
  name,
  otp,
  expiresInMinutes = 10,
}) => {
  const safeName = String(name || 'there');
  const safeOtp = String(otp || '');

  return sendEmail({
    to,
    subject: 'Your OverThink Password Reset Code',
    context: 'password reset OTP',
    text: [
      `Hi ${safeName},`,
      '',
      `Your OverThink password reset verification code is: ${safeOtp}`,
      `This code expires in ${expiresInMinutes} minutes.`,
      '',
      'If you did not request a password reset, you can safely ignore this email.',
      '— OverThink Team',
    ].join('\n'),
    html: `
      <div style="font-family: Inter, Arial, sans-serif; max-width: 520px; margin: 0 auto; padding: 24px; background: #0A0816; color: #F5F3FF; border-radius: 16px;">
        <h2 style="margin: 0 0 12px; color: #5EEAD4;">Password Reset Verification</h2>
        <p style="margin: 0 0 16px; color: #CBD5E1;">Hi ${escapeHtml(safeName)},</p>
        <p style="margin: 0 0 16px; color: #E2E8F0;">Use the 6-digit code below to reset your OverThink password:</p>
        <div style="margin: 0 0 18px; padding: 16px; background: #15122B; border: 1px solid #4C4585; border-radius: 12px; text-align: center; font-size: 28px; font-weight: 700; letter-spacing: 6px; color: #FFFFFF;">
          ${escapeHtml(safeOtp)}
        </div>
        <p style="margin: 0 0 8px; font-size: 13px; color: #94A3B8;">This code expires in ${expiresInMinutes} minutes.</p>
        <p style="margin: 0; font-size: 12px; color: #64748B;">If you did not request this reset, please ignore this email.</p>
      </div>
    `,
  });
};

module.exports = {
  sendEmail,
  sendThoughtAnsweredEmail,
  sendPasswordResetOtpEmail,
};
