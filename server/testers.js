"use strict";

/*
 * Volunteers for Google Play's closed test (a new developer account needs 12 testers for
 * 14 days). Google has no API that adds people to a consumer Google Group, so this only
 * collects the addresses of people who said yes in the app; the owner copies them from
 * admin.html into the testers' group and marks them, and the app then shows them the
 * install link.
 *
 *   GET  /api/testers           Bearer token  -> { open, state, email? }
 *   POST /api/testers { email } Bearer token  -> { state: "waiting" | "added" }
 *   POST /api/testers/opened    Bearer token  -> { ok }   the Google Play version was opened
 *
 * state: "none", "waiting" (said yes) or "added" (the owner put them in the group).
 * The invitation is off until the owner turns it on in admin.html; turning it off only
 * stops new people: whoever already said yes still gets the install link, and can still
 * correct their address.
 */
const express = require("express");
const store = require("./db");
const { slidingWindow } = require("./rate-limit");

const EMAIL_RE = /^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]{2,}$/; // pasted as a list into Google Groups: no separators
const OPEN_KEY = "testers_open";

const joinLimit = slidingWindow({ limit: 10, windowMs: 60 * 60 * 1000 }); // per account

function cleanEmail(value) {
  const email = typeof value === "string" ? value.trim().toLowerCase() : "";
  return email.length <= 254 && EMAIL_RE.test(email) ? email : null;
}

const isOpen = async () => (await store.getSetting(OPEN_KEY)) === "1";
const setOpen = (open) => store.setSetting(OPEN_KEY, open ? "1" : "0");
const stateOf = (request) => (!request ? "none" : request.addedAt ? "added" : "waiting");

function testersRouter() {
  const router = express.Router();

  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    if (store.isReady()) return next();
    res.set("Retry-After", "3").status(503).json({ error: "server is starting, try again", code: "SERVER_UNAVAILABLE" });
  });

  router.use(async (req, res, next) => {
    const token = (req.get("authorization") || "").replace(/^Bearer\s+/i, "");
    req.user = token ? await store.findUserByToken(token) : null;
    if (!req.user) return res.status(401).json({ error: "invalid token", code: "INVALID_TOKEN" });
    next();
  });

  router.get("/", async (req, res) => {
    const request = await store.getTesterRequest(req.user.userId);
    const answer = { open: await isOpen(), state: stateOf(request) };
    if (request) answer.email = request.email;
    res.json(answer);
  });

  router.post("/", async (req, res) => {
    const email = cleanEmail(req.body?.email);
    if (!email) return res.status(400).json({ error: "a valid email is required", code: "INVALID_EMAIL" });
    if (joinLimit.hit(req.user.userId)) return res.status(429).json({ error: "too many attempts, try later", code: "RATE_LIMITED" });
    if (!(await isOpen()) && !(await store.getTesterRequest(req.user.userId))) return res.status(409).json({ error: "not looking for testers now", code: "TESTERS_CLOSED" });
    const request = await store.saveTesterRequest(req.user.userId, email);
    console.log(`[testers] account ${req.user.userId} volunteered`);
    res.status(201).json({ state: stateOf(request) });
  });

  /* Lets the owner see who really installed it (Google shows only a number). */
  router.post("/opened", async (req, res) => {
    await store.noteTesterOpened(req.user.userId);
    res.json({ ok: true });
  });

  return router;
}

module.exports = { testersRouter, isOpen, setOpen };
