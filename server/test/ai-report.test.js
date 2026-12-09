// "Report this answer" (AI Chef): POST /api/ai/report and the admin review routes.
// Needs a server started with ADMIN_SECRET_KEY=$ADMIN_KEY; Gemini is not needed.
const assert = require("assert");
const URL = process.env.URL || "http://localhost:3000";
const ADMIN_KEY = process.env.ADMIN_KEY || "test-admin-secret-key-123";
const ADMIN_EMAIL = "eliyamistriel1234@gmail.com";

const json = async (path, opts = {}) => {
  const r = await fetch(URL + path, { ...opts, headers: { "content-type": "application/json", ...(opts.headers || {}) } });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};
const bearer = (token) => ({ authorization: "Bearer " + token });
const register = async (name) => (await json("/api/register", { method: "POST", body: JSON.stringify({ username: name }) })).body;
const report = (body, token) => json("/api/ai/report", {
  method: "POST",
  body: JSON.stringify(body),
  headers: token ? bearer(token) : {},
});

(async () => {
  const good = { reason: "wrong", question: "כמה ביצים בעוגה?", answer: "שלושים ביצים", note: "זה הרבה מדי" };

  // Only signed-in people can report, and only with a known reason and an answer.
  assert.equal((await report(good)).status, 401, "anonymous reports are rejected");
  assert.equal((await report(good, "not-a-token")).body.code, "INVALID_TOKEN");
  const dana = await register("Dana reports");
  assert.equal((await report({ ...good, reason: "spam" }, dana.token)).body.code, "BAD_REASON");
  assert.equal((await report({ ...good, answer: "   " }, dana.token)).body.code, "ANSWER_REQUIRED");
  const saved = await report(good, dana.token);
  assert.equal(saved.status, 201, JSON.stringify(saved.body));
  assert.deepEqual(saved.body, { ok: true }, "the reporter gets no ids or internals back");

  // Over-long fields are clipped, not rejected.
  const long = await report({ reason: "other", question: "ש".repeat(5000), answer: "ת".repeat(9000), note: "ה".repeat(900) }, dana.token);
  assert.equal(long.status, 201);

  // The owner reviews them in the dashboard; a regular account can't.
  assert.equal((await json("/api/admin/ai-reports", { headers: bearer(dana.token) })).status, 403);
  const login = await json("/api/admin/login", { method: "POST", body: JSON.stringify({ email: ADMIN_EMAIL, secretKey: ADMIN_KEY }) });
  assert.equal(login.status, 200, JSON.stringify(login.body));
  const admin = bearer(login.body.token);
  let reports = (await json("/api/admin/ai-reports", { headers: admin })).body.reports;
  const mine = reports.filter((r) => r.userId === dana.user.userId);
  assert.equal(mine.length, 2);
  const [clipped, first] = mine; // newest first
  assert.equal(first.reason, "wrong");
  assert.equal(first.question, good.question);
  assert.equal(first.answer, good.answer);
  assert.equal(first.note, good.note);
  assert.equal(first.username, "Dana reports");
  assert.equal(clipped.question.length, 2000);
  assert.equal(clipped.answer.length, 6000);
  assert.equal(clipped.note.length, 500);

  // "Handled" deletes it; a second delete is a 404, a malformed id a 400.
  assert.equal((await json("/api/admin/ai-reports/" + first.reportId, { method: "DELETE", headers: admin })).status, 200);
  assert.equal((await json("/api/admin/ai-reports/" + first.reportId, { method: "DELETE", headers: admin })).status, 404);
  assert.equal((await json("/api/admin/ai-reports/bad", { method: "DELETE", headers: admin })).status, 400);

  // Reports are part of the backup.
  const dump = (await json("/api/admin/export", { headers: admin })).body;
  assert(dump.tables.ai_reports.some((r) => r.report_id === clipped.reportId), "backup includes ai_reports");

  // Deleting the account deletes its reports.
  const gone = await json("/api/auth/account", { method: "DELETE", headers: bearer(dana.token), body: JSON.stringify({ confirm: true }) });
  assert.equal(gone.status, 200, JSON.stringify(gone.body));
  reports = (await json("/api/admin/ai-reports", { headers: admin })).body.reports;
  assert(!reports.some((r) => r.userId === dana.user.userId), "the deleted account's reports are gone");

  // At most 20 reports an hour per account.
  const eli = await register("Eli reports");
  for (let i = 0; i < 20; i++) assert.equal((await report(good, eli.token)).status, 201, `report ${i + 1}`);
  const blocked = await report(good, eli.token);
  assert.equal(blocked.status, 429);
  assert.equal(blocked.body.code, "RATE_LIMITED");

  console.log("AI REPORT TESTS PASSED");
})().catch((e) => { console.error("FAIL", e); process.exit(1); });
