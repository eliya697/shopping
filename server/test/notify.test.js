// Push notifications: who gets what, batching, and pruning dead subscriptions.
// Runs on a temporary local database with a fake push sender (no network).
const assert = require("assert");
const fs = require("fs");
const os = require("os");
const path = require("path");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "shop-push-"));
process.env.DB_PATH = path.join(dir, "test.db");
delete process.env.TURSO_DATABASE_URL;

const store = require("../db");
const { createNotifier, describeBatch } = require("../notify");

const sub = (n) => ({ endpoint: `https://push.example.com/${n}`, p256dh: "BPk" + n, auth: "au" + n });
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  await store.init();

  // Wording.
  assert.equal(describeBatch("דנה", { added: ["חלב"], bought: [], finished: false }), 'דנה הוסיף/ה "חלב"');
  assert.equal(describeBatch("דנה", { added: ["a", "b", "c", "d"], bought: [], finished: false }), "דנה הוסיף/ה 4 פריטים: a, b, c…");
  assert.equal(describeBatch("דנה", { added: [], bought: ["x"], finished: true }), "דנה סיים/ה את הקניות 🎉");
  assert.equal(describeBatch("דנה", { added: ["חלב"], bought: ["x", "y"], finished: false }), 'דנה הוסיף/ה "חלב" וקנה/תה 2 פריטים ✓');

  const dana = await store.createUser("דנה");
  const yossi = await store.createUser("יוסי");
  const rina = await store.createUser("רינה");
  await store.addMember(dana.listId, yossi.user.userId);
  await store.savePushSubscription(dana.user.userId, sub("dana"));
  await store.savePushSubscription(yossi.user.userId, sub("yossi-phone"));
  await store.savePushSubscription(yossi.user.userId, sub("yossi-old"));
  await store.savePushSubscription(rina.user.userId, sub("rina"));

  const sent = [];
  const live = []; // socket "list:activity" notices
  const io = { to: (room) => ({ emit: (event, data) => live.push({ room, event, data }) }) };
  const notifier = createNotifier({
    vapid: { publicKey: "test" },
    io,
    batchMs: 50,
    maxWaitMs: 1000,
    send: async (subscription, payload, options) => {
      sent.push({ endpoint: subscription.endpoint, payload, options });
      return subscription.endpoint.endsWith("yossi-old") ? "gone" : "sent";
    },
  });

  // Three quick adds by Dana -> one notification, to Yossi's devices only (not Dana, not Rina).
  const ids = ["it-milk-0001", "it-bread-001", "it-eggs-0001"];
  for (const [i, text] of ["חלב", "לחם", "ביצים"].entries()) {
    await store.addItem(dana.listId, { itemId: ids[i], text, category: "misc", quantity: "", notes: "" }, dana.user.userId);
    notifier.itemAdded(dana.listId, dana.user, ids[i]);
  }
  await wait(150);
  assert.deepEqual(sent.map((s) => s.endpoint).sort(), ["https://push.example.com/yossi-old", "https://push.example.com/yossi-phone"]);
  assert.equal(sent[0].payload.body, "דנה הוסיף/ה 3 פריטים: חלב, לחם, ביצים");
  assert.equal(sent[0].payload.listId, dana.listId);
  assert(sent[0].payload.url.includes(dana.listId));
  assert.match(sent[0].options.topic, /^[A-Za-z0-9_-]{1,32}$/);
  // The same notice reached Yossi's open app (and only his) as a socket event.
  assert.deepEqual(live.map((l) => [l.room, l.event]), [[`user:${yossi.user.userId}`, "list:activity"]]);
  assert.equal(live[0].data.body, "דנה הוסיף/ה 3 פריטים: חלב, לחם, ביצים");

  // The dead subscription was pruned.
  const left = await store.pushSubscriptionsFor([yossi.user.userId]);
  assert.deepEqual(left.map((s) => s.endpoint), ["https://push.example.com/yossi-phone"]);

  // Yossi buys everything -> Dana hears "finished shopping"; a check then uncheck says nothing.
  sent.length = 0;
  for (const id of ids) {
    await store.setCompleted(dana.listId, id, true);
    notifier.itemToggled(dana.listId, yossi.user, id, true);
  }
  await wait(150);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].endpoint, "https://push.example.com/dana");
  assert.equal(sent[0].payload.body, "יוסי סיים/ה את הקניות 🎉");

  sent.length = 0;
  await store.setCompleted(dana.listId, ids[0], false);
  notifier.itemToggled(dana.listId, yossi.user, ids[0], true);
  notifier.itemToggled(dana.listId, yossi.user, ids[0], false);
  await wait(150);
  assert.equal(sent.length, 0, "check + uncheck cancels out");

  // Joining and sharing.
  sent.length = 0;
  await store.addMember(dana.listId, rina.user.userId);
  await notifier.memberJoined(dana.listId, rina.user);
  assert.deepEqual(sent.map((s) => s.endpoint).sort(), ["https://push.example.com/dana", "https://push.example.com/yossi-phone"]);
  assert.equal(sent[0].payload.body, "רינה הצטרף/ה לרשימה 👋");

  sent.length = 0;
  await notifier.listShared({ listId: dana.listId, name: "סופר" }, dana.user, rina.user.userId);
  assert.deepEqual(sent.map((s) => s.endpoint), ["https://push.example.com/rina"]);
  assert.equal(sent[0].payload.body, 'דנה שיתף/ה איתך את "סופר"');

  // A user can only remove their own subscription; merges move subscriptions.
  await store.deletePushSubscription(sub("rina").endpoint, dana.user.userId);
  assert.equal((await store.pushSubscriptionsFor([rina.user.userId])).length, 1);
  await store.mergeAccounts(rina.user.userId, yossi.user.userId);
  assert.equal((await store.pushSubscriptionsFor([yossi.user.userId])).length, 2);

  // Without VAPID keys there's no push, but open apps still get the socket notice.
  const liveOnly = [];
  const socketOnly = createNotifier({
    vapid: null,
    io: { to: (room) => ({ emit: (event, data) => liveOnly.push({ room, data }) }) },
    batchMs: 20,
    send: () => { throw new Error("must not push"); },
  });
  socketOnly.itemAdded(dana.listId, dana.user, ids[1]);
  await wait(80);
  assert(liveOnly.length >= 1 && liveOnly.every((l) => l.room !== `user:${dana.user.userId}`));

  // The Android app's FCM token gets the same notice through FCM; browsers through Web Push.
  const kobi = await store.createUser("קובי");
  await store.addMember(dana.listId, kobi.user.userId);
  await store.savePushSubscription(kobi.user.userId, { endpoint: "fcm:tok-kobi-phone-0000000001", p256dh: "", auth: "" });
  await store.savePushSubscription(kobi.user.userId, { endpoint: "fcm:tok-kobi-dead-0000000002", p256dh: "", auth: "" });
  await store.savePushSubscription(kobi.user.userId, sub("kobi-web"));
  const webSent = [];
  const fcmSent = [];
  const both = createNotifier({
    vapid: { publicKey: "test" },
    batchMs: 20,
    send: async (s, payload) => { webSent.push(s.endpoint); return "sent"; },
    sendFcm: async (token, payload) => { fcmSent.push({ token, payload }); return token.includes("dead") ? "gone" : "sent"; },
  });
  assert.equal(both.fcmEnabled, true);
  await both.listCleared(dana.listId, dana.user);
  assert.deepEqual(fcmSent.map((f) => f.token).sort(), ["tok-kobi-dead-0000000002", "tok-kobi-phone-0000000001"]);
  assert.equal(fcmSent[0].payload.listId, dana.listId);
  assert(webSent.includes("https://push.example.com/kobi-web") && !webSent.some((e) => e.startsWith("fcm:")));
  assert.deepEqual((await store.pushSubscriptionsFor([kobi.user.userId])).map((s) => s.endpoint).sort(),
    ["fcm:tok-kobi-phone-0000000001", "https://push.example.com/kobi-web"], "dead FCM token pruned");

  // FCM only (no VAPID): browsers are skipped, not sent to; their subscriptions are kept.
  webSent.length = 0;
  fcmSent.length = 0;
  const fcmOnly = createNotifier({ vapid: null, sendFcm: async (token) => { fcmSent.push({ token }); return "sent"; },
    send: () => { throw new Error("must not web-push"); } });
  assert.equal(fcmOnly.enabled, true);
  assert.equal(fcmOnly.webEnabled, false);
  await fcmOnly.listCleared(dana.listId, dana.user);
  assert.deepEqual(fcmSent.map((f) => f.token), ["tok-kobi-phone-0000000001"]);
  assert.equal((await store.pushSubscriptionsFor([kobi.user.userId])).length, 2);

  // Without VAPID keys nothing is sent and nothing throws.
  const off = createNotifier({ vapid: null, send: () => { throw new Error("must not send"); } });
  assert.equal(off.enabled, false);
  off.itemAdded(dana.listId, dana.user, ids[0]);
  await off.flushAll();

  store.close();
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {} // Windows may still hold the file
  console.log("NOTIFY TESTS PASSED");
})().catch((e) => { console.error("FAIL", e); process.exit(1); });
