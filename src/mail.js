'use strict';
/*
 * Sending the e-mail codes (registration, adding an address, password reset) through an HTTPS mail API –
 * free web hosts block the SMTP ports. Works with Brevo (BREVO_API_KEY) or Resend (RESEND_API_KEY);
 * MAIL_FROM = "Arrow Poker <adres@domena.pl>". With no key set the mailer is off and the game does not ask for codes.
 */
function parseFrom(from) {
  const m = /^\s*(.*?)\s*<([^<>\s]+@[^<>\s]+)>\s*$/.exec(from || '');
  if (m) return { name: m[1] || 'Arrow Poker', email: m[2] };
  return /^\S+@\S+$/.test((from || '').trim()) ? { name: 'Arrow Poker', email: from.trim() } : null;
}

function createMailer(env = process.env, fetchImpl = fetch) {
  const from = parseFrom(env.MAIL_FROM);
  const off = { enabled: false, provider: null, async send() { return false; } };
  if (!from) return off;
  if (env.BREVO_API_KEY) {
    return {
      enabled: true, provider: 'brevo',
      async send(to, subject, text, html) {
        const res = await fetchImpl('https://api.brevo.com/v3/smtp/email', {
          method: 'POST', headers: { 'api-key': env.BREVO_API_KEY, 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ sender: from, to: [{ email: to }], subject, textContent: text, htmlContent: html }),
        });
        if (!res.ok) throw new Error(`Brevo ${res.status}: ${(await res.text()).slice(0, 200)}`);
        return true;
      },
    };
  }
  if (env.RESEND_API_KEY) {
    return {
      enabled: true, provider: 'resend',
      async send(to, subject, text, html) {
        const res = await fetchImpl('https://api.resend.com/emails', {
          method: 'POST', headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ from: `${from.name} <${from.email}>`, to: [to], subject, text, html }),
        });
        if (!res.ok) throw new Error(`Resend ${res.status}: ${(await res.text()).slice(0, 200)}`);
        return true;
      },
    };
  }
  return off;
}

module.exports = { createMailer, parseFrom };
