const nodemailer = require('nodemailer');
const { smtp, brevo } = require('../config');

// 1) Brevo HTTPS API (works on hosts that block SMTP, e.g. Render free)
// 2) SMTP (e.g. Gmail app password) when running on your own computer/server
// 3) neither -> print the email in the console (development)
const transporter = !brevo.apiKey && smtp.host
  ? nodemailer.createTransport({
      host: smtp.host, port: smtp.port, secure: smtp.secure,
      auth: { user: smtp.user, pass: smtp.pass },
    })
  : null;

async function sendViaBrevo({ to, subject, text, html }) {
  const r = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': brevo.apiKey, 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      sender: { email: brevo.senderEmail, name: brevo.senderName },
      to: [{ email: to }],
      subject,
      textContent: text,
      htmlContent: html,
    }),
  });
  if (!r.ok) {
    const body = await r.text().catch(() => '');
    throw new Error(`Brevo email failed (${r.status}): ${body.slice(0, 300)}`);
  }
}

async function sendMail(msg) {
  if (brevo.apiKey) return sendViaBrevo(msg);
  if (transporter) return transporter.sendMail({ from: smtp.from, ...msg });
  console.log(`\n📧 [DEV EMAIL] to=${msg.to}\n   subject: ${msg.subject}\n   ${msg.text}\n`);
}

function codeEmail(code, purpose) {
  const what = purpose === 'verify_email' ? 'verify your email address' : 'reset your password';
  const subject = purpose === 'verify_email' ? 'Your DogSkin verification code' : 'Your DogSkin password reset code';
  const text = `Your code to ${what} is ${code}. It expires in 10 minutes. If you did not request this, ignore this email.`;
  const html = `
    <div style="font-family:Arial,sans-serif;max-width:480px">
      <h2>DogSkin</h2>
      <p>Use this code to ${what}:</p>
      <p style="font-size:32px;font-weight:bold;letter-spacing:6px">${code}</p>
      <p>It expires in 10 minutes. If you did not request this, you can ignore this email.</p>
    </div>`;
  return { subject, text, html };
}

async function sendCode(email, code, purpose) {
  await sendMail({ to: email, ...codeEmail(code, purpose) });
}

module.exports = { sendMail, sendCode };
