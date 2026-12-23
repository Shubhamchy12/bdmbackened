import nodemailer from 'nodemailer';

// ─── Transport ──────────────────────────────────────────────────────────────
// Two ways to send, tried in this order:
//   1. Brevo transactional API (BREVO_API_KEY). HTTPS on port 443, so it works on
//      hosts that block SMTP ports. Render free web services block 25/465/587.
//   2. SMTP (SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS), e.g. Brevo's relay on
//      port 2525, or Gmail on 465/587 where the host allows those ports.
// Sender: MAIL_FROM (must be a sender verified with the provider), MAIL_FROM_NAME.

const BREVO_ENDPOINT = 'https://api.brevo.com/v3/smtp/email';
const SEND_TIMEOUT_MS = 15000;

const brevoConfigured = () => Boolean(process.env.BREVO_API_KEY);
const smtpConfigured = () => Boolean(
  process.env.SMTP_HOST
  && process.env.SMTP_PORT
  && process.env.SMTP_USER
  && process.env.SMTP_PASS
);
const mailConfigured = () => brevoConfigured() || smtpConfigured();

const senderEmail = () => process.env.MAIL_FROM || process.env.SMTP_USER || '';
const senderName = () => process.env.MAIL_FROM_NAME || 'BDMTILES';

const createTransport = () => nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: Number(process.env.SMTP_PORT),
  secure: Number(process.env.SMTP_PORT) === 465,
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASS,
  },
  // Fail fast instead of hanging the request when the port is blocked.
  connectionTimeout: SEND_TIMEOUT_MS,
  greetingTimeout: SEND_TIMEOUT_MS,
  socketTimeout: SEND_TIMEOUT_MS,
});

const sendViaBrevo = async ({ to, toName, subject, html, text, replyTo }) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
  try {
    const response = await fetch(BREVO_ENDPOINT, {
      method: 'POST',
      headers: {
        'api-key': process.env.BREVO_API_KEY,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify({
        sender: { email: senderEmail(), name: senderName() },
        to: [{ email: to, ...(toName ? { name: toName } : {}) }],
        subject,
        htmlContent: html,
        textContent: text,
        ...(replyTo ? { replyTo: { email: replyTo } } : {}),
      }),
      signal: controller.signal,
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`Brevo API ${response.status}: ${detail.slice(0, 300)}`);
    }
  } finally {
    clearTimeout(timer);
  }
};

const sendViaSmtp = async ({ to, subject, html, text, replyTo }) => {
  await createTransport().sendMail({
    from: { name: senderName(), address: senderEmail() },
    to,
    subject,
    text,
    html,
    ...(replyTo ? { replyTo } : {}),
  });
};

// One entry point for every email. Returns { sent, via } or { sent: false, reason }.
const deliver = async (message) => {
  if (brevoConfigured()) {
    await sendViaBrevo(message);
    return { sent: true, via: 'brevo_api' };
  }
  if (smtpConfigured()) {
    await sendViaSmtp(message);
    return { sent: true, via: 'smtp' };
  }
  console.warn('[mail] Not sent: set BREVO_API_KEY, or SMTP_HOST/SMTP_PORT/SMTP_USER/SMTP_PASS.');
  return { sent: false, reason: 'mail_not_configured' };
};

const escapeHtml = (value) => String(value || '').replace(/[&<>"']/g, (character) => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
}[character]));

export const isSmtpConfigured = mailConfigured;
export const isMailConfigured = mailConfigured;
export { escapeHtml };

// ─── Layout shared by account emails ────────────────────────────────────────
const BRAND = '#FF5F03';
const NAVY = '#0f2b5b';

const istTime = (date = new Date()) => date.toLocaleString('en-IN', {
  timeZone: 'Asia/Kolkata',
  day: '2-digit',
  month: 'short',
  year: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
  hour12: true,
});

// Table-based layout with inline styles: the only form most email clients render reliably.
const accountEmailHtml = ({ preheader, heading, bodyHtml }) => `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="referrer" content="no-referrer"><title>${escapeHtml(heading)}</title></head>
<body style="margin:0;padding:0;background:#f1f5f9;font-family:Arial,Helvetica,sans-serif;color:#1e293b;">
  <span style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(preheader)}</span>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;padding:24px 12px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:12px;overflow:hidden;border:1px solid #e2e8f0;">
        <tr><td style="background:${NAVY};padding:18px 24px;">
          <span style="font-size:20px;font-weight:bold;color:#ffffff;">BDM<span style="color:${BRAND};">TILES</span></span>
        </td></tr>
        <tr><td style="padding:28px 24px 8px;">
          <h1 style="margin:0 0 16px;font-size:20px;color:${NAVY};">${escapeHtml(heading)}</h1>
          ${bodyHtml}
        </td></tr>
        <tr><td style="padding:16px 24px 24px;border-top:1px solid #e2e8f0;font-size:12px;color:#64748b;line-height:1.5;">
          This is an automated message from BDMTILES. Please do not reply to this email.<br>
          BDMTILES staff will never ask you for your password or for this link.
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

// ─── Quotation email ────────────────────────────────────────────────────────
// The HTML is built on the server (quotationShareService), never taken from the browser.
export const sendQuotationEmail = async ({ to, subject, html, text, replyTo }) => {
  if (!mailConfigured()) return { sent: false, reason: 'mail_not_configured' };
  return deliver({ to, subject, html, text, replyTo });
};

// ─── Password reset ─────────────────────────────────────────────────────────
// Contents follow common reset-email guidance (OWASP Forgot Password Cheat Sheet and
// similar): who it is from, why it was sent, one HTTPS link shown as a button and as
// plain text, the exact validity window, that it works once, and what to do if the
// user did not ask for it.
export const sendPasswordResetEmail = async ({ email, name, resetUrl, expiresInMinutes = 30, requestedAt = new Date() }) => {
  const safeName = escapeHtml(name || 'there');
  const safeUrl = escapeHtml(resetUrl);
  const minutes = Number(expiresInMinutes) || 30;
  const when = istTime(requestedAt);

  const bodyHtml = `
    <p style="margin:0 0 12px;font-size:15px;line-height:1.6;">Hello ${safeName},</p>
    <p style="margin:0 0 20px;font-size:15px;line-height:1.6;">We received a request to reset the password for your BDMTILES account (<b>${escapeHtml(email)}</b>) on ${escapeHtml(when)} IST. Click the button below to choose a new password.</p>
    <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 20px;"><tr><td style="border-radius:8px;background:${BRAND};">
      <a href="${safeUrl}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:12px 28px;font-size:15px;font-weight:bold;color:#ffffff;text-decoration:none;border-radius:8px;">Reset my password</a>
    </td></tr></table>
    <p style="margin:0 0 6px;font-size:13px;color:#475569;">If the button does not work, copy this link into your browser:</p>
    <p style="margin:0 0 20px;font-size:13px;word-break:break-all;"><a href="${safeUrl}" style="color:${NAVY};">${safeUrl}</a></p>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 20px;background:#fff7f0;border-left:4px solid ${BRAND};border-radius:6px;"><tr><td style="padding:12px 14px;font-size:13px;line-height:1.6;color:#7c2d12;">
      This link expires in <b>${minutes} minutes</b> and can be used <b>only once</b>.<br>
      After you reset, you will be signed out on all devices and must sign in again.
    </td></tr></table>
    <p style="margin:0 0 8px;font-size:13px;line-height:1.6;color:#475569;"><b>Did not request this?</b> You can ignore this email. Your password will not change unless you open the link and set a new one. If you keep receiving these emails, tell your administrator.</p>`;

  const text = [
    `Hello ${name || 'there'},`,
    '',
    `We received a request to reset the password for your BDMTILES account (${email}) on ${when} IST.`,
    '',
    'Reset your password here:',
    resetUrl,
    '',
    `This link expires in ${minutes} minutes and can be used only once.`,
    'After you reset, you will be signed out on all devices.',
    '',
    'Did not request this? Ignore this email. Your password will not change unless you open the link.',
    '',
    'BDMTILES staff will never ask you for your password or for this link.',
  ].join('\n');

  return deliver({
    to: email,
    toName: name,
    subject: 'Reset your BDMTILES password',
    html: accountEmailHtml({
      preheader: `Your password reset link. It expires in ${minutes} minutes.`,
      heading: 'Reset your password',
      bodyHtml,
    }),
    text,
  });
};

// Sent after a successful reset so the owner of the mailbox notices a change they did not make.
export const sendPasswordChangedEmail = async ({ email, name, changedAt = new Date() }) => {
  const when = istTime(changedAt);
  const bodyHtml = `
    <p style="margin:0 0 12px;font-size:15px;line-height:1.6;">Hello ${escapeHtml(name || 'there')},</p>
    <p style="margin:0 0 16px;font-size:15px;line-height:1.6;">The password for your BDMTILES account (<b>${escapeHtml(email)}</b>) was changed on ${escapeHtml(when)} IST. You have been signed out on all devices.</p>
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 20px;background:#fef2f2;border-left:4px solid #dc2626;border-radius:6px;"><tr><td style="padding:12px 14px;font-size:13px;line-height:1.6;color:#7f1d1d;">
      <b>Was this not you?</b> Contact your administrator immediately so they can lock the account and reset it.
    </td></tr></table>`;
  const text = [
    `Hello ${name || 'there'},`,
    '',
    `The password for your BDMTILES account (${email}) was changed on ${when} IST.`,
    'You have been signed out on all devices.',
    '',
    'Was this not you? Contact your administrator immediately.',
  ].join('\n');

  return deliver({
    to: email,
    toName: name,
    subject: 'Your BDMTILES password was changed',
    html: accountEmailHtml({ preheader: 'Your BDMTILES password was just changed.', heading: 'Password changed', bodyHtml }),
    text,
  });
};
