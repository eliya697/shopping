"use strict";

/*
 * Outgoing email (only the "forgot password" code for now), through Brevo's HTTP API.
 *
 * Render's free instances can't open SMTP connections, so this uses HTTPS. Brevo's free
 * plan sends 300 emails a day and lets you send from an address you only verify by
 * clicking a link (no domain of your own needed).
 *
 *   BREVO_API_KEY  Brevo -> SMTP & API -> API keys -> Generate a new API key
 *   MAIL_FROM      the verified sender address (Brevo -> Senders), e.g. you@gmail.com
 *   MAIL_FROM_NAME optional display name (default "רשימת קניות")
 *
 * Without them `enabled` is false: the app then offers the other ways back into an
 * account (Google, or a code from a signed-in device) instead of "email me a code".
 */

const API_URL = "https://api.brevo.com/v3/smtp/email";

function loadMailConfig(env = process.env) {
  const apiKey = (env.BREVO_API_KEY || "").trim();
  const from = (env.MAIL_FROM || "").trim();
  if (!apiKey || !from) return null;
  return { apiKey, from, fromName: (env.MAIL_FROM_NAME || "").trim() || "רשימת קניות" };
}

/* send({ to, subject, text, html }) -> true when the provider accepted it. Injectable for tests. */
function createMailer({ config = loadMailConfig(), send = null } = {}) {
  const enabled = !!(config || send);

  async function brevoSend({ to, subject, text, html }) {
    try {
      const res = await fetch(API_URL, {
        method: "POST",
        headers: { "api-key": config.apiKey, "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          sender: { email: config.from, name: config.fromName },
          to: [{ email: to }],
          subject,
          textContent: text,
          htmlContent: html,
        }),
      });
      if (res.ok) return true;
      const body = await res.text().catch(() => "");
      console.warn(`[mail] Brevo refused the email (${res.status}): ${body.slice(0, 300)}`);
      return false;
    } catch (err) {
      console.warn(`[mail] sending failed: ${err.message}`);
      return false;
    }
  }

  return { enabled, send: enabled ? send || brevoSend : async () => false };
}

/* The "forgot password" email: a 6-digit code, in Hebrew, right to left. */
function resetCodeEmail(code, minutes) {
  const subject = `קוד לאיפוס הסיסמה: ${code}`;
  const text = `הקוד לאיפוס הסיסמה ברשימת הקניות: ${code}\nהקוד תקף ל-${minutes} דקות.\nאם לא ביקשתם לאפס את הסיסמה, אפשר להתעלם מהמייל הזה.`;
  const html = `<div dir="rtl" style="font-family:Arial,sans-serif;font-size:16px;line-height:1.6;color:#111">
  <p>הקוד לאיפוס הסיסמה ברשימת הקניות:</p>
  <p style="font-size:32px;font-weight:700;letter-spacing:6px;direction:ltr;text-align:right">${code}</p>
  <p>הקוד תקף ל-${minutes} דקות.</p>
  <p style="color:#666;font-size:13px">אם לא ביקשתם לאפס את הסיסמה, אפשר להתעלם מהמייל הזה.</p>
</div>`;
  return { subject, text, html };
}

module.exports = { createMailer, loadMailConfig, resetCodeEmail };
