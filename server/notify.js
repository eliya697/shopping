"use strict";

/*
 * Notifications: Web Push to the other members of a list when someone changes it.
 *
 *   GET  /api/push/key                                   -> { publicKey }  (null = push not configured)
 *   POST /api/push/subscribe    { subscription }  Bearer -> { ok }
 *   POST /api/push/unsubscribe  { endpoint }      Bearer -> { ok }
 *   POST /api/push/test                           Bearer -> { ok, sent }  (to the caller's own devices)
 *
 * Push reaches a phone even when the app is closed (the browser's push service wakes
 * sw.js, which shows the notification). Sockets keep doing the live updates; sw.js
 * shows nothing while one of the app's pages is visible, so there are no doubles.
 *
 * A burst of changes by one person on one list (an AI "add all", a run through the
 * supermarket) becomes one notification after BATCH_MS of quiet, at most MAX_WAIT_MS
 * after the first change: "Dana added 5 items: milk, bread, eggs…".
 *
 * The same batched text also goes to the members' open apps as a "list:activity" socket
 * event, so someone looking at another list still hears about this one (sockets only
 * carry item events for the list on screen).
 *
 * Needs VAPID_PUBLIC_KEY + VAPID_PRIVATE_KEY (generate: npx web-push generate-vapid-keys).
 * Without them push is off; the socket notices still work.
 *
 * The Android app (a WebView, no Web Push) registers a Firebase Cloud Messaging token
 * instead: POST /api/push/subscribe { fcmToken }. It is stored as the endpoint "fcm:<token>"
 * and sent through the FCM HTTP v1 API. Needs FCM_SERVICE_ACCOUNT: the Firebase project's
 * service-account key (Project settings -> Service accounts -> Generate new private key),
 * the whole JSON or its base64. GET /api/push/key answers { publicKey, fcm }.
 */

const express = require("express");
const webpush = require("web-push");
const store = require("./db");
const roles = require("./roles");
const { slidingWindow } = require("./rate-limit");

const BATCH_MS = 8000;
const MAX_WAIT_MS = 30000;
const TTL_SECONDS = 6 * 60 * 60; // a notification older than this isn't news anymore
const MAX_TEXT = 60;

function loadVapid(env = process.env) {
  const publicKey = (env.VAPID_PUBLIC_KEY || "").trim();
  const privateKey = (env.VAPID_PRIVATE_KEY || "").trim();
  if (!publicKey || !privateKey) return null;
  const subject = (env.VAPID_SUBJECT || "").trim() || `mailto:${roles.adminEmail()}`;
  try {
    webpush.setVapidDetails(subject, publicKey, privateKey);
  } catch (err) {
    console.error("[push] invalid VAPID keys:", err.message);
    return null;
  }
  return { publicKey };
}

const FCM_PREFIX = "fcm:";
const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";

/* The Firebase service account from FCM_SERVICE_ACCOUNT (JSON or base64 of it), or null. */
function loadFcm(env = process.env) {
  const raw = (env.FCM_SERVICE_ACCOUNT || "").trim();
  if (!raw) return null;
  let creds;
  try {
    creds = JSON.parse(raw.startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8"));
  } catch (err) {
    console.error("[push] FCM_SERVICE_ACCOUNT is not valid JSON (or base64 of it)");
    return null;
  }
  if (!creds.project_id || !creds.client_email || !creds.private_key) {
    console.error("[push] FCM_SERVICE_ACCOUNT lacks project_id / client_email / private_key");
    return null;
  }
  const { JWT } = require("google-auth-library");
  const jwt = new JWT({ email: creds.client_email, key: creds.private_key, scopes: [FCM_SCOPE] });
  return { projectId: creds.project_id, accessToken: async () => (await jwt.getAccessToken()).token };
}

/* Sends one payload to one Android app (FCM HTTP v1). Resolves "gone" when the token is dead. */
async function fcmSend(fcm, token, payload, { TTL, topic } = {}) {
  const data = {};
  for (const k of ["listId", "url", "tag"]) if (payload[k]) data[k] = String(payload[k]);
  const message = {
    token,
    notification: { title: payload.title, body: payload.body },
    data,
    android: {
      priority: "high",
      ttl: `${TTL || TTL_SECONDS}s`,
      ...(topic ? { collapse_key: topic } : {}),
      notification: { channel_id: "lists", tag: payload.tag || undefined, icon: "ic_stat_notify" },
    },
  };
  try {
    const res = await fetch(`https://fcm.googleapis.com/v1/projects/${encodeURIComponent(fcm.projectId)}/messages:send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${await fcm.accessToken()}`, "Content-Type": "application/json" },
      body: JSON.stringify({ message }),
    });
    if (res.ok) return "sent";
    const body = await res.json().catch(() => ({}));
    const error = body.error || {};
    const code = ((error.details || []).find((d) => d.errorCode) || {}).errorCode || error.status;
    if (res.status === 404 || code === "UNREGISTERED") return "gone";
    console.warn(`[push] FCM send failed (${res.status} ${code || ""}): ${error.message || ""}`);
    return "failed";
  } catch (err) {
    console.warn(`[push] FCM send failed: ${err.message}`);
    return "failed";
  }
}

/* Sends one payload to one subscription. Resolves "gone" when the browser dropped it. */
async function webPushSend(subscription, payload, options) {
  try {
    await webpush.sendNotification(subscription, JSON.stringify(payload), options);
    return "sent";
  } catch (err) {
    if (err.statusCode === 404 || err.statusCode === 410) return "gone";
    console.warn(`[push] send failed (${err.statusCode || err.code || "error"}): ${err.body || err.message}`);
    return "failed";
  }
}

const quote = (text) => `"${String(text).slice(0, MAX_TEXT)}"`;
const listTitle = (list) => (list.name ? `🛒 ${list.name}` : `🛒 הרשימה של ${(list.members.find((m) => m.userId === list.ownerId) || {}).username || ""}`.trim());
/* Push "topic" collapses unread notifications of the same list on the push service (max 32 url-safe chars). */
const topicFor = (listId) => String(listId).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) || undefined;

/* "Dana added 3 items: milk, bread, eggs" — exported for tests. */
function describeBatch(who, { added, bought, finished }) {
  const parts = [];
  if (added.length === 1) parts.push(`${who} הוסיף/ה ${quote(added[0])}`);
  else if (added.length > 1) {
    const names = added.slice(0, 3).map((t) => String(t).slice(0, MAX_TEXT)).join(", ");
    parts.push(`${who} הוסיף/ה ${added.length} פריטים: ${names}${added.length > 3 ? "…" : ""}`);
  }
  if (finished) parts.push(`${parts.length ? "ו" : who + " "}סיים/ה את הקניות 🎉`);
  else if (bought.length === 1) parts.push(`${parts.length ? "ו" : who + " "}קנה/תה ${quote(bought[0])} ✓`);
  else if (bought.length > 1) parts.push(`${parts.length ? "ו" : who + " "}קנה/תה ${bought.length} פריטים ✓`);
  return parts.join(" ");
}

/* io: the Socket.io server, for live "list:activity" notices ("user:<id>" rooms, see sockets.js). */
/* sendFcm(token, payload, options): injectable like `send`, for tests. */
function createNotifier({
  send = webPushSend, vapid = loadVapid(), fcm = loadFcm(), sendFcm = null,
  io = null, batchMs = BATCH_MS, maxWaitMs = MAX_WAIT_MS,
} = {}) {
  const webEnabled = !!vapid;
  const fcmEnabled = !!(fcm || sendFcm);
  const toFcm = sendFcm || ((token, payload, options) => fcmSend(fcm, token, payload, options));
  const enabled = webEnabled || fcmEnabled;
  const active = enabled || !!io; // anything to deliver to at all
  const batches = new Map(); // `${listId}|${actorId}` -> { listId, actor, added:Set, bought:Set, timer, deadline }

  /* Delivers `payload` to every subscription of `userIds`, pruning subscriptions the browser dropped. */
  async function deliver(userIds, payload) {
    if (!enabled || !userIds.length) return 0;
    const subs = await store.pushSubscriptionsFor(userIds);
    const options = { TTL: TTL_SECONDS, urgency: "normal", topic: payload.listId ? topicFor(payload.listId) : undefined };
    const results = await Promise.all(subs.map(async (sub) => {
      const isFcm = sub.endpoint.startsWith(FCM_PREFIX);
      if (isFcm ? !fcmEnabled : !webEnabled) return "skipped"; // its keys aren't configured (anymore)
      const outcome = isFcm
        ? await toFcm(sub.endpoint.slice(FCM_PREFIX.length), payload, options)
        : await send({ endpoint: sub.endpoint, keys: sub.keys }, payload, options);
      if (outcome === "gone") await store.deletePushSubscription(sub.endpoint).catch(() => {});
      return outcome;
    }));
    return results.filter((r) => r === "sent").length;
  }

  /* Everyone on the list except the person who acted: open apps by socket, devices by push. */
  async function toListMembers(listId, actorId, makePayload) {
    const list = await store.getList(listId);
    if (!list) return 0;
    const others = list.members.map((m) => m.userId).filter((id) => id !== actorId);
    if (!others.length) return 0;
    const payload = { listId, url: `./?list=${encodeURIComponent(listId)}`, tag: `list-${listId}`, ...makePayload(list) };
    if (io) others.forEach((id) => io.to(`user:${id}`).emit("list:activity", { listId, title: payload.title, body: payload.body }));
    return deliver(others, payload);
  }

  async function flush(key) {
    const batch = batches.get(key);
    if (!batch) return;
    batches.delete(key);
    clearTimeout(batch.timer);
    try {
      // Read the items now: anything deleted or unchecked in the meantime drops out.
      const items = await store.getItems(batch.listId);
      const byId = new Map(items.map((i) => [i.itemId, i]));
      const added = [...batch.added].map((id) => byId.get(id)).filter(Boolean).map((i) => i.text);
      const bought = [...batch.bought].map((id) => byId.get(id)).filter((i) => i && i.isCompleted).map((i) => i.text);
      const finished = bought.length > 0 && items.length > 0 && items.every((i) => i.isCompleted);
      if (!added.length && !bought.length) return;
      const body = describeBatch(batch.actor.username, { added, bought, finished });
      await toListMembers(batch.listId, batch.actor.userId, (list) => ({ title: listTitle(list), body }));
    } catch (err) {
      console.error("[push] batch failed:", err.message);
    }
  }

  function queue(listId, actor, kind, itemId) {
    if (!active) return;
    const key = `${listId}|${actor.userId}`;
    let batch = batches.get(key);
    const now = Date.now();
    if (!batch) {
      batch = { listId, actor, added: new Set(), bought: new Set(), timer: null, deadline: now + maxWaitMs };
      batches.set(key, batch);
    }
    if (kind === "add") batch.added.add(itemId);
    else if (kind === "bought") batch.bought.add(itemId);
    else if (kind === "unbought") batch.bought.delete(itemId);
    clearTimeout(batch.timer);
    batch.timer = setTimeout(() => flush(key), Math.max(0, Math.min(batchMs, batch.deadline - now)));
    if (batch.timer.unref) batch.timer.unref();
  }

  const safe = (promise) => promise.catch((err) => console.error("[push]", err.message));

  return {
    enabled,
    webEnabled,
    fcmEnabled,
    publicKey: vapid ? vapid.publicKey : null,
    itemAdded: (listId, actor, itemId) => queue(listId, actor, "add", itemId),
    itemToggled: (listId, actor, itemId, isCompleted) => queue(listId, actor, isCompleted ? "bought" : "unbought", itemId),
    listCleared: (listId, actor) => active && safe(toListMembers(listId, actor.userId, (list) => ({
      title: listTitle(list),
      body: `${actor.username} ניקה/תה את כל הרשימה`,
    }))),
    memberJoined: (listId, user) => active && safe(toListMembers(listId, user.userId, (list) => ({
      title: listTitle(list),
      body: `${user.username} הצטרף/ה לרשימה 👋`,
    }))),
    listShared: (list, from, targetId) => enabled && safe(deliver([targetId], {
      listId: list.listId,
      url: `./?list=${encodeURIComponent(list.listId)}`,
      tag: `share-${list.listId}`,
      title: "רשימה חדשה שותפה איתך 🛒",
      body: `${from.username} שיתף/ה איתך ${list.name ? `את ${quote(list.name)}` : "רשימת קניות"}`,
    })),
    /* Sends everything still waiting (tests, shutdown). */
    flushAll: () => Promise.all([...batches.keys()].map(flush)),
    deliver,
  };
}

const bearer = (req) => (req.get("authorization") || "").replace(/^Bearer\s+/i, "");
const B64URL = /^[A-Za-z0-9_-]+=*$/;
const FCM_TOKEN = /^[A-Za-z0-9_:.-]{20,900}$/;

function pushRouter(notifier) {
  const router = express.Router();
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  router.get("/key", (_req, res) => res.json({ publicKey: notifier.publicKey, fcm: notifier.fcmEnabled }));

  router.use((_req, res, next) => {
    if (store.isReady()) return next();
    res.set("Retry-After", "3").status(503).json({ error: "server is starting, try again", code: "SERVER_UNAVAILABLE" });
  });

  async function signedIn(req, res) {
    const user = await store.findUserByToken(bearer(req));
    if (!user) res.status(401).json({ error: "invalid token", code: "INVALID_TOKEN" });
    return user;
  }

  router.post("/subscribe", async (req, res) => {
    const fcmToken = req.body && req.body.fcmToken;
    if (fcmToken !== undefined ? !notifier.fcmEnabled : !notifier.webEnabled) {
      return res.status(501).json({ error: "push is not configured", code: "PUSH_DISABLED" });
    }
    const user = await signedIn(req, res);
    if (!user) return;
    if (fcmToken !== undefined) {
      if (typeof fcmToken !== "string" || !FCM_TOKEN.test(fcmToken)) return res.status(400).json({ error: "invalid token" });
      await store.savePushSubscription(user.userId, { endpoint: FCM_PREFIX + fcmToken, p256dh: "", auth: "" });
      return res.json({ ok: true });
    }
    const sub = req.body && req.body.subscription;
    const endpoint = sub && typeof sub.endpoint === "string" ? sub.endpoint : "";
    const keys = (sub && sub.keys) || {};
    let url = null;
    try { url = new URL(endpoint); } catch (e) {}
    const valid = url && url.protocol === "https:" && endpoint.length <= 1000
      && typeof keys.p256dh === "string" && B64URL.test(keys.p256dh) && keys.p256dh.length <= 200
      && typeof keys.auth === "string" && B64URL.test(keys.auth) && keys.auth.length <= 100;
    if (!valid) return res.status(400).json({ error: "invalid subscription" });
    await store.savePushSubscription(user.userId, { endpoint, p256dh: keys.p256dh, auth: keys.auth });
    res.json({ ok: true });
  });

  /*
   * "Send a test notification" in Profile: pushes to every device of the caller's account.
   * { ok, sent } — sent 0 means no device of this account is subscribed (or every send failed).
   */
  const testLimit = slidingWindow({ limit: 5, windowMs: 60 * 1000 });
  router.post("/test", async (req, res) => {
    if (!notifier.enabled) return res.status(501).json({ error: "push is not configured", code: "PUSH_DISABLED" });
    const user = await signedIn(req, res);
    if (!user) return;
    if (testLimit.hit(user.userId)) return res.status(429).json({ error: "too many tests, wait a minute", code: "RATE_LIMITED" });
    const sent = await notifier.deliver([user.userId], {
      title: "🔔 בדיקת התראות",
      body: "ההתראות עובדות! כך תדעו כשמישהו מעדכן רשימה משותפת.",
      tag: "push-test",
      url: "./",
    });
    res.json({ ok: sent > 0, sent });
  });

  router.post("/unsubscribe", async (req, res) => {
    const user = await signedIn(req, res);
    if (!user) return;
    const endpoint = typeof req.body?.endpoint === "string" ? req.body.endpoint : "";
    if (endpoint) await store.deletePushSubscription(endpoint, user.userId);
    res.json({ ok: true });
  });

  return router;
}

module.exports = { createNotifier, pushRouter, describeBatch, loadVapid, loadFcm };
