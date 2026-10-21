"use strict";

/*
 * Notifications: Web Push to the other members of a list when someone changes it.
 *
 *   GET  /api/push/key                                   -> { publicKey }  (null = push not configured)
 *   POST /api/push/subscribe    { subscription }  Bearer -> { ok }
 *   POST /api/push/unsubscribe  { endpoint }      Bearer -> { ok }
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
 */

const express = require("express");
const webpush = require("web-push");
const store = require("./db");
const roles = require("./roles");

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
function createNotifier({ send = webPushSend, vapid = loadVapid(), io = null, batchMs = BATCH_MS, maxWaitMs = MAX_WAIT_MS } = {}) {
  const enabled = !!vapid;
  const active = enabled || !!io; // anything to deliver to at all
  const batches = new Map(); // `${listId}|${actorId}` -> { listId, actor, added:Set, bought:Set, timer, deadline }

  /* Delivers `payload` to every subscription of `userIds`, pruning subscriptions the browser dropped. */
  async function deliver(userIds, payload) {
    if (!enabled || !userIds.length) return 0;
    const subs = await store.pushSubscriptionsFor(userIds);
    const options = { TTL: TTL_SECONDS, urgency: "normal", topic: payload.listId ? topicFor(payload.listId) : undefined };
    const results = await Promise.all(subs.map(async (sub) => {
      const outcome = await send({ endpoint: sub.endpoint, keys: sub.keys }, payload, options);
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

function pushRouter(notifier) {
  const router = express.Router();
  router.use((_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });

  router.get("/key", (_req, res) => res.json({ publicKey: notifier.publicKey }));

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
    if (!notifier.enabled) return res.status(501).json({ error: "push is not configured", code: "PUSH_DISABLED" });
    const user = await signedIn(req, res);
    if (!user) return;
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

  router.post("/unsubscribe", async (req, res) => {
    const user = await signedIn(req, res);
    if (!user) return;
    const endpoint = typeof req.body?.endpoint === "string" ? req.body.endpoint : "";
    if (endpoint) await store.deletePushSubscription(endpoint, user.userId);
    res.json({ ok: true });
  });

  return router;
}

module.exports = { createNotifier, pushRouter, describeBatch, loadVapid };
