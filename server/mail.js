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
 *
 * Brevo expires a key that wasn't used for 90 days, and resets are rare enough for that to
 * happen unnoticed, so startMailKeyCheck() uses the key every few days without sending anything.
 */

const API_URL = "https://api.brevo.com/v3/smtp/email";
// A read-only call that a key restricted to "Transactional email" may make: the last day's sending totals.
const KEY_CHECK_URL = "https://api.brevo.com/v3/smtp/statistics/aggregatedReport?days=1";
const KEY_CHECK_INTERVAL_MS = 3 * 24 * 60 * 60 * 1000;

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

/*
 * Uses the Brevo key now and every few days: keeps it from expiring, and logs it when the key
 * stops working (expired, deleted, or this server's IP blocked) before a user runs into it.
 */
function startMailKeyCheck({
  config = loadMailConfig(),
  url = KEY_CHECK_URL,
  intervalMs = KEY_CHECK_INTERVAL_MS,
  timeoutMs = 30 * 1000,
  log = console,
} = {}) {
  if (!config) return { enabled: false, stop() {} };

  async function check() {
    try {
      const res = await fetch(url, {
        headers: { "api-key": config.apiKey, Accept: "application/json" },
        signal: AbortSignal.timeout(timeoutMs),
      });
      const body = await res.text().catch(() => ""); // read it in any case so the connection is released
      if (!res.ok) throw new Error(`HTTP ${res.status} ${body.slice(0, 300)}`);
      log.log("[mail] Brevo key OK");
      return true;
    } catch (err) {
      log.warn(`[mail] Brevo key check failed, "forgot password" emails may not go out: ${err.message}`);
      return false;
    }
  }

  const first = check();
  const timer = setInterval(check, intervalMs);
  timer.unref(); // never keeps the process alive on shutdown
  return { enabled: true, first, check, stop: () => clearInterval(timer) };
}

module.exports = { createMailer, loadMailConfig, resetCodeEmail, startMailKeyCheck };
