(() => {
  "use strict";

  /* ---------- Constants ---------- */
  const STORAGE_KEYS = {
    items: "shoppingList.items.v1", // local-only mode (no account)
    templates: "shoppingList.templates.v1",
    theme: "shoppingList.theme.v1",
    account: "shoppingList.account.v1",
    activeList: "shoppingList.activeList.v1",
    lists: "shoppingList.lists.v1",
    listCachePrefix: "shoppingList.listCache.v1.", // + listId -> { list, items }
    checkedOpen: "shoppingList.checkedOpen.v1",
    welcomeSeen: "shoppingList.welcomeSeen.v1",
    viewMode: "shoppingList.viewMode.v2", // v2: aisle routing is the default
    notify: "shoppingList.notify.v1",
    notifyNudged: "shoppingList.notifyNudged.v1", // offered the notifications switch once
    storeOrder: "shoppingList.storeOrder.v1",
    learnedCategories: "shoppingList.learnedCategories.v1",
    pendingJoin: "shoppingList.pendingJoin.v1",
    lastView: "shoppingList.lastView.v1", // { view, at }: reopen the shopping view mid-trip
    adminSession: "shoppingList.adminSession", // read by admin.html (same origin)
  };

  const BACKEND_URL = ((window.APP_CONFIG && window.APP_CONFIG.BACKEND_URL) || "").replace(/\/+$/, "");
  const PUBLIC_URL = (window.APP_CONFIG && window.APP_CONFIG.PUBLIC_URL) || "";
  const { Categories, ItemParser, QuickAdd, VoiceInput, AIChat, LocalDB } = window;

  /* ---------- Native shell (Capacitor Android). All no-ops in the browser. ---------- */
  const Cap = window.Capacitor;
  const Native = {
    isApp: !!(Cap && Cap.isNativePlatform && Cap.isNativePlatform()),
    plugin: (name) => (Cap && Cap.Plugins && Cap.Plugins[name]) || null,
    /*
     * The app draws edge-to-edge (Android 15+ requires it), so the page background is
     * what shows behind the status bar; only the icon color has to follow the theme.
     * Style "DARK" = light icons, for a dark background.
     */
    setStatusBar(theme) {
      const bars = Native.isApp && Native.plugin("SystemBars");
      if (!bars) return;
      Promise.resolve(bars.setStyle({ style: theme === "dark" ? "DARK" : "LIGHT" })).catch(() => {});
    },
  };

  const DEFAULT_TEMPLATE = {
    "קניות שבועיות בסיסיות": [
      { name: "חלב", category: "dairy" },
      { name: "ביצים", category: "dairy" },
      { name: "לחם", category: "bakery" },
      { name: "עגבניות", category: "produce" },
      { name: "מלפפונים", category: "produce" },
      { name: "בננות", category: "produce" },
      { name: "חזה עוף", category: "meat" },
      { name: "נייר טואלט", category: "cleaning" },
    ],
  };

  const LIST_NAME_SUGGESTIONS = ["קניות שבועיות", "בית מרקחת", "ארוחת שבת", "מסיבה", "לבית החדש"];
  const UNIT_CHIPS = ["יח׳", "ק״ג", "גרם", "ליטר", "חבילות"];

  const STATUS_TEXT = {
    online: "מחובר — שינויים מסתנכרנים בזמן אמת",
    connecting: "מתחבר לשרת…",
    waking: "השרת מתעורר (יכול לקחת עד דקה)…",
    offline: "לא מקוון — השינויים נשמרים במכשיר ויסתנכרנו כשהחיבור יחזור",
  };

  /* ---------- State ---------- */
  let items = [];
  let templates = {};
  let activeFilter = "all";
  let searchQuery = "";
  let viewMode = "store"; // "store" (grouped by supermarket aisle) | "list"
  let storeOrder = Categories.DEFAULT_STORE_ORDER.slice();

  let account = null; // { userId, username, token, role: "owner" | "user", isAdmin }
  let lists = []; // { listId, ownerId, ownerName, name, memberCount, remaining }
  let activeListId = null;
  let listInfo = null; // { listId, ownerId, name, members: [{ userId, username }] }
  let sync = null;
  let syncStatus = "offline";
  let pendingCount = 0;
  let activeTab = "home"; // "home" (dashboard) | "lists" (shopping view) | "ai" | "manage" (lists & management) | "profile"
  const flashIds = new Set(); // rows to highlight after a remote add

  /* ---------- Storage ---------- */
  function readJSON(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) {
      return fallback;
    }
  }
  function writeJSON(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) {}
  }
  function removeKey(key) {
    try { localStorage.removeItem(key); } catch (e) {}
  }
  /*
   * Items and list caches: memory-first reads, writes batched into IndexedDB after
   * the frame that shows the change (see local-db.js), so a tap never waits on storage.
   */
  const listCacheKey = (listId) => STORAGE_KEYS.listCachePrefix + listId;

  /* Items saved by v1 have an integer `qty` and no notes. */
  function normalizeItem(i) {
    return {
      id: i.id,
      name: i.name,
      category: Categories.MAP[i.category] ? i.category : "misc",
      bought: !!i.bought,
      quantity: typeof i.quantity === "string" ? i.quantity : i.qty > 1 ? String(i.qty) : "",
      notes: i.notes || "",
      createdAt: i.createdAt || Date.now(),
      addedBy: i.addedBy,
    };
  }

  function loadState() {
    templates = readJSON(STORAGE_KEYS.templates, null) || { ...DEFAULT_TEMPLATE };
    viewMode = readJSON(STORAGE_KEYS.viewMode, "store") === "list" ? "list" : "store";
    storeOrder = Categories.sanitizeOrder(readJSON(STORAGE_KEYS.storeOrder, null) || Categories.DEFAULT_STORE_ORDER);
    Categories.learned = readJSON(STORAGE_KEYS.learnedCategories, {});

    account = BACKEND_URL ? readJSON(STORAGE_KEYS.account, null) : null;
    if (account) {
      lists = readJSON(STORAGE_KEYS.lists, []);
      activeListId = readJSON(STORAGE_KEYS.activeList, null) || (lists[0] && lists[0].listId);
      loadListCache(activeListId);
    } else {
      items = LocalDB.get(STORAGE_KEYS.items, []).map(normalizeItem);
    }
  }

  function loadListCache(listId) {
    const cached = listId ? LocalDB.get(listCacheKey(listId), null) : null;
    items = ((cached && cached.items) || []).map(normalizeItem);
    listInfo = (cached && cached.list) || null;
  }

  function saveItems() {
    if (account && activeListId) {
      LocalDB.set(listCacheKey(activeListId), { list: listInfo, items });
    } else {
      LocalDB.set(STORAGE_KEYS.items, items);
    }
  }
  function saveTemplates() {
    writeJSON(STORAGE_KEYS.templates, templates);
  }

  function uid() {
    if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
    return "id-" + Date.now() + "-" + Math.random().toString(36).slice(2, 9);
  }

  const norm = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /* ---------- DOM refs ---------- */
  const el = (id) => document.getElementById(id);
  const $ = {};
  [
    "listContainer", "emptyState", "subtitle", "filterRow", "searchInput",
    "clearSearchBtn", "newItemInput", "addBtn", "resetAllBtn", "templatesOverlay", "closeTemplatesBtn", "templateNameInput", "saveTemplateBtn",
    "templatesList", "confirmOverlay", "confirmMessage", "confirmOkBtn", "confirmCancelBtn", "toastStack",
    // shopping view header & options sheet
    "appTitle", "listSwitcherBtn", "listTitle", "connPill", "syncBar", "shopBackBtn", "shopMenuBtn",
    "shopProgress", "shopMenuOverlay", "closeShopMenuBtn", "menuShareBtn", "menuMembersBtn", "menuMembersSub",
    "menuTemplatesBtn", "menuOrderBtn", "menuClearBtn",
    // home dashboard
    "homeHello", "homeAvatarBtn", "homeListBtn", "homeListName", "homeListChev", "homeConnPill",
    "homeRingFill", "homeRingText", "homeRemaining", "homeProgressSub", "homePreview", "startShoppingBtn",
    "startShoppingText", "familyText", "memberStack", "homeInviteBtn", "homeMembersBtn", "chefPrompts",
    "homeChefBtn", "homeFridgeBtn", "homeListsSection", "homeLists", "homeTemplatesBtn", "homeOrderBtn",
    "homeNewListBtn", "familyBadge", "badgeStack", "familyBadgeText",
    // phone home: add-item button
    "fabBtn",
    // lists & management tab
    "manageLists", "manageNewListBtn", "manageInviteBtn", "manageInviteSub", "manageTemplatesBtn", "manageOrderBtn",
    // tabs & profile
    "bottomNav", "profileGuestSection", "profileSyncBtn", "profileAccountSection", "profileSyncSection",
    "syncDetailText", "syncNowBtn", "deviceSection", "signOutOthersBtn", "saveAccountSection", "saveWithEmailBtn", "signInMethodsSection",
    "googleMethodSub", "emailMethodSub", "addPasswordBtn", "changePasswordBtn", "notifyTestBtn", "deleteAccountBtn",
    "profilePrivacyLink", "passwordOverlay", "closePasswordBtn", "passwordForm", "passwordUserField",
    "currentPasswordInput", "newPasswordInput", "passwordStatus", "passwordSaveBtn",
    "appVersion", "premiumSection", "premiumBtn", "notifySwitch", "notifySub", "themeSwitch",
    // roles
    "profileRoleBadge", "ownerToolsSection", "adminDashboardBtn", "ownerOverlay",
    "closeOwnerBtn", "ownerEmailInput", "ownerKeyInput", "ownerStatus", "ownerClaimBtn",
    // share fallback
    "shareFallbackOverlay", "closeShareFallbackBtn", "shareWhatsappLink", "shareSmsLink",
    "shareFallbackTitle", "shareFallbackText", "shareAppBtn",
    // fridge vision
    "fridgeBtn", "fridgeOverlay", "closeFridgeBtn", "fridgeCameraBtn", "fridgeUploadBtn",
    "fridgeCameraInput", "fridgeUploadInput",
    // layout
    "layoutToggleBtn", "orderOverlay", "closeOrderBtn", "orderList", "resetOrderBtn",
    // add bar
    "quickStrip", "quickAddBtn", "micBtn", "voicePanel", "voiceText", "voiceStopBtn",
    // quick-add sheet
    "quickOverlay", "closeQuickBtn", "quickSearchInput", "quickList",
    // lists sheet
    "listsOverlay", "closeListsBtn", "listsList", "newListInput", "createListBtn", "listNameSuggestions",
    "joinCodeInput", "joinCodeBtn",
    // item sheet
    "itemOverlay", "closeItemBtn", "itemNameInput", "itemQtyInput", "qtyMinusBtn", "qtyPlusBtn", "unitChips",
    "itemNotesInput", "categoryGrid", "itemMeta", "deleteItemBtn", "saveItemBtn",
    // share / account sheet
    "accountOverlay", "accountTitle", "closeAccountBtn", "listSettingsSection", "listNameInput",
    "saveListNameBtn", "regenCodeBtn", "membersTitle", "membersList", "sharedWithMeSection", "sharedByText",
    "leaveListBtn", "deleteListSection", "deleteListBtn", "claimOwnerCard", "claimOwnerText", "claimOwnerBtn",
    "ownerLeaveSection", "ownerLeaveText", "ownerLeaveBtn", "usernameInput", "saveUsernameBtn", "syncStatusText",
    // profile & device pairing
    "profileAvatar", "profilePairBtn", "pairDeviceBtn", "pairOverlay", "closePairBtn", "pairCode",
    "pairTimer", "pairRefreshBtn",
    "logoutBtn", "googleLinkSection", "welcomeOrDivider",
    // welcome
    "welcomeOverlay", "closeWelcomeBtn", "welcomeText", "registerPanel", "linkPanel", "welcomeNameInput",
    "registerBtn", "showLinkPanelBtn", "linkCodeInput", "linkDeviceBtn", "welcomeStatus", "skipWelcomeBtn",
    // Google Play testers
    "testerRow", "testerRowTitle", "testerRowSub", "testerCard", "testerIcon", "testerTitle", "testerText", "testerYesBtn", "testerNoBtn",
    "testerOverlay", "closeTesterBtn", "testerForm", "testerEmailInput", "testerStatus", "testerSendBtn",
    "authBackBtn", "authInvite", "inviteTitle", "inviteText", "emailPanel", "forgotPanel", "emailSignupBtn", "emailLoginBtn",
    "authTabRegister", "authTabLogin", "emailForm", "authNameField", "authEmailInput", "authPasswordInput",
    "authPasswordHint", "forgotBtn", "forgotStepEmail", "forgotStepCode", "forgotNoMail", "forgotEmailInput",
    "forgotSendBtn", "forgotSentText", "resetCodeInput", "resetPasswordInput", "resetSubmitBtn", "forgotResendBtn",
  ].forEach((id) => { $[id] = el(id); });

  /* ---------- Sheets (bottom modals) ---------- */
  function openSheet(overlay) { overlay.classList.remove("hidden"); }
  function closeSheet(overlay) { overlay.classList.add("hidden"); }
  function wireSheet(overlay, closeBtn, onClose) {
    const close = () => { closeSheet(overlay); if (onClose) onClose(); };
    closeBtn.addEventListener("click", close);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) close(); });
  }
  const isOpen = (overlay) => !overlay.classList.contains("hidden");

  /* ---------- Toasts (glass, stacked) ----------
   * Each toast has a key: showing a toast with a key that's already on screen
   * replaces it. Status messages share the "main" key (one at a time, like
   * before); remote-activity notices get their own keys and stack above it.
   */
  const MAX_TOASTS = 3;
  const toasts = new Map(); // key -> { node, timer }

  function dismissToast(key) {
    const t = toasts.get(key);
    if (!t) return;
    toasts.delete(key);
    clearTimeout(t.timer);
    t.node.classList.add("leaving");
    setTimeout(() => t.node.remove(), 220);
  }

  function toast({ key = "main", text, icon = "", ms = 2200, action = null, remote = false }) {
    const old = toasts.get(key);
    if (old) {
      toasts.delete(key);
      clearTimeout(old.timer);
      old.node.remove();
    }
    const node = document.createElement("div");
    node.className = "toast" + (remote ? " remote" : "");
    node.setAttribute("role", "status");
    if (icon) {
      const i = document.createElement("span");
      i.className = "toast-icon";
      i.textContent = icon;
      node.appendChild(i);
    }
    const t = document.createElement("span");
    t.className = "toast-text";
    t.textContent = text;
    node.appendChild(t);
    if (action) {
      const btn = document.createElement("button");
      btn.className = "toast-action";
      btn.textContent = action.label;
      btn.addEventListener("click", () => {
        dismissToast(key);
        action.fn();
      });
      node.appendChild(btn);
    }
    $.toastStack.prepend(node); // column-reverse: newest sits closest to the input dock
    toasts.set(key, { node, timer: setTimeout(() => dismissToast(key), ms) });
    while (toasts.size > MAX_TOASTS) dismissToast(toasts.keys().next().value);
  }

  function showToast(msg, ms = 2200, action = null) {
    toast({ text: msg, ms, action });
  }

  /* ---------- Confirm modal ---------- */
  let confirmCallback = null;
  function showConfirm(message, onConfirm) {
    $.confirmMessage.textContent = message;
    confirmCallback = onConfirm;
    openSheet($.confirmOverlay);
  }
  function hideConfirm() {
    closeSheet($.confirmOverlay);
    confirmCallback = null;
  }
  $.confirmOkBtn.addEventListener("click", () => {
    const cb = confirmCallback;
    hideConfirm();
    if (cb) cb();
  });
  $.confirmCancelBtn.addEventListener("click", hideConfirm);
  $.confirmOverlay.addEventListener("click", (e) => { if (e.target === $.confirmOverlay) hideConfirm(); });

  /* ---------- Native feel: touch ripple, no browser context menu, scroll state ---------- */
  const RIPPLE_HOSTS = [
    ".btn", ".small-btn", ".row-btn", ".nav-btn", ".icon-btn", ".acc-row", ".chip", ".quick-chip",
    ".suggestion-chip", ".cat-option", ".shortcut", ".share-opt", ".add-btn", ".checked-toggle",
    ".list-switcher", ".confirm-cancel", ".confirm-ok", ".update-now-btn", ".field-btn", ".send-btn",
    ".fab", ".family-badge",
  ].join(", ");

  // Shown the moment the finger lands (pointerdown), unlike :active, which the browser
  // holds back until it knows the touch isn't a scroll. One layout read per tap.
  document.addEventListener("pointerdown", (e) => {
    if (reduceMotion || (e.pointerType === "mouse" && e.button !== 0)) return;
    const host = e.target.closest(RIPPLE_HOSTS);
    if (!host || host.disabled) return;
    const r = host.getBoundingClientRect();
    const size = Math.max(r.width, r.height) * 2;
    const dot = document.createElement("span");
    dot.className = "ripple";
    dot.setAttribute("aria-hidden", "true");
    dot.style.cssText = `width:${size}px;height:${size}px;left:${e.clientX - r.left - size / 2}px;top:${e.clientY - r.top - size / 2}px`;
    host.appendChild(dot);
    setTimeout(() => dot.remove(), 500);
  }, { passive: true });

  // Long-press opens our own UI (e.g. the item editor), never the browser's link/image menu.
  document.addEventListener("contextmenu", (e) => {
    if (e.target.closest("input, textarea, [contenteditable='true'], .ai-bubble, .selectable, .pair-code, .acc-id")) return;
    e.preventDefault();
  });

  // html.is-scrolling while any scroller moves: CSS pauses decorative animations then, so
  // the frosted chrome doesn't have to be re-blurred on top of a moving background.
  // Capture catches inner scrollers too (scroll doesn't bubble); passive never delays the scroll.
  let scrollIdleTimer = 0;
  document.addEventListener("scroll", () => {
    if (!scrollIdleTimer) document.documentElement.classList.add("is-scrolling");
    clearTimeout(scrollIdleTimer);
    scrollIdleTimer = setTimeout(() => {
      scrollIdleTimer = 0;
      document.documentElement.classList.remove("is-scrolling");
    }, 180);
  }, { passive: true, capture: true });

  /* ---------- Theme (dark by default; light is opt-in from the Profile tab) ---------- */
  const THEME_BAR_COLOR = { dark: "#0f172a", light: "#eef2f9" };

  function applyTheme(theme) {
    document.documentElement.setAttribute("data-theme", theme);
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) metaTheme.setAttribute("content", THEME_BAR_COLOR[theme]);
    $.themeSwitch.checked = theme === "dark";
    Native.setStatusBar(theme);
  }
  $.themeSwitch.addEventListener("change", () => {
    const theme = $.themeSwitch.checked ? "dark" : "light";
    applyTheme(theme);
    try { localStorage.setItem(STORAGE_KEYS.theme, theme); } catch (e) {}
  });

  /* ---------- Notifications ----------
   * In-app: a glass toast when someone else changes a shared list (socket events).
   * App in the background or closed: the server pushes to this device when another
   * member adds, buys, clears or joins (server/notify.js), even with the app closed.
   *   Browser / PWA: Web Push to this browser's subscription; sw.js shows it.
   *   Android app:   a WebView has no Web Push, so it registers with Firebase Cloud
   *                  Messaging (@capacitor/push-notifications) and Android shows it.
   *                  Only when the APK was built with google-services.json
   *                  (APP_CONFIG.NATIVE_PUSH, set by scripts/build-web.js): without
   *                  Firebase the plugin's register() crashes the app.
   * If the server has no push keys, a hidden-but-open tab still shows a system
   * notification itself, as before.
   */
  const NativePush = Native.isApp && window.APP_CONFIG && window.APP_CONFIG.NATIVE_PUSH ? Native.plugin("PushNotifications") : null;
  const webPushSupported = "serviceWorker" in navigator && "PushManager" in window && "Notification" in window && !Native.isApp;
  const pushSupported = webPushSupported || !!NativePush;
  const NATIVE_CHANNEL = "lists"; // Android notification channel; server/notify.js sends to it
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  let notifyEnabled = readJSON(STORAGE_KEYS.notify, false) === true;
  let pushKey; // the server's VAPID key: undefined = not asked yet, null = Web Push is off on the server
  let pushFcm = false; // the server can also push to the Android app (FCM)
  let pushSyncedFor = null; // userId whose server-side subscription is known to be this device's
  let nativePermission = "default"; // the Android app's notification permission, mirrored from the plugin
  let nativeToken = null; // this phone's FCM token, once registered
  let pendingOpenList = null; // a tapped notification (or ?list=ID) opened the app on that list

  /* "granted" | "denied" | "default", like Notification.permission. */
  function pushPermission() {
    if (NativePush) return nativePermission;
    return webPushSupported ? Notification.permission : "default";
  }
  const fromNativePermission = (p) => (p && p.receive === "granted" ? "granted" : p && p.receive === "denied" ? "denied" : "default");
  async function requestPushPermission() {
    if (NativePush) {
      try { nativePermission = fromNativePermission(await NativePush.requestPermissions()); } catch (e) {}
      return;
    }
    try { await Notification.requestPermission(); } catch (e) {}
  }

  function notificationsOn() {
    return pushSupported && notifyEnabled && pushPermission() === "granted";
  }

  function renderNotifySetting() {
    // iPhone Safari offers push only to an app added to the home screen (iOS 16.4+).
    const needsHomeScreen = !pushSupported && isIOS && !Native.isApp
      && !(window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) && navigator.standalone !== true;
    const permission = pushPermission();
    const serverOff = NativePush ? pushKey !== undefined && !pushFcm : pushKey === null;
    $.notifySwitch.checked = notificationsOn();
    $.notifyTestBtn.classList.toggle("hidden", !account || !notificationsOn());
    $.notifySwitch.disabled = !pushSupported || permission === "denied";
    $.notifySub.textContent = needsHomeScreen ? "ב-iPhone: הוסיפו את האפליקציה למסך הבית (שיתוף ← הוספה למסך הבית) כדי לקבל התראות"
      : !pushSupported ? "לא נתמך במכשיר הזה — ההתראות יופיעו בתוך האפליקציה"
      : permission === "denied" ? (NativePush ? "ההתראות חסומות. אפשרו אותן בהגדרות הטלפון ← אפליקציות ← רשימת קניות" : "ההתראות חסומות. אפשרו אותן בהגדרות הדפדפן")
      : !account ? "התחברו לחשבון כדי לקבל התראות מרשימות משותפות"
      : serverOff && notificationsOn() ? "פעיל כשהאפליקציה פתוחה ברקע"
      : "כשמישהו מוסיף, קונה או מצטרף לרשימה משותפת — גם כשהאפליקציה סגורה";
  }

  async function getPushKey() {
    if (pushKey !== undefined) return pushKey;
    const res = await backendFetch("/api/push/key", {}, () => {});
    if (res.ok) {
      pushKey = res.body.publicKey || null;
      pushFcm = res.body.fcm === true;
    }
    return res.ok ? pushKey : undefined;
  }

  function base64UrlToBytes(text) {
    const b64 = (text + "=".repeat((4 - (text.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/");
    return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  }
  function sameKey(buffer, key) {
    if (!buffer) return true; // browser doesn't tell: assume it's ours
    const a = new Uint8Array(buffer);
    const b = base64UrlToBytes(key);
    return a.length === b.length && a.every((x, i) => x === b[i]);
  }

  /* The service worker, or null when it isn't up within a few seconds (e.g. first visit offline). */
  function swRegistration() {
    return Promise.race([navigator.serviceWorker.ready, sleep(10000).then(() => null)]);
  }

  /* Android app: this phone's FCM token (register() answers through the "registration" event). */
  const nativeTokenWaiters = [];
  function nativeRegister() {
    const token = new Promise((resolve, reject) => {
      nativeTokenWaiters.push({ resolve, reject });
      setTimeout(() => reject(new Error("FCM registration timed out")), 15000);
    });
    Promise.resolve(NativePush.register()).catch((e) => nativeTokenWaiters.splice(0).forEach((w) => w.reject(e)));
    return token;
  }

  /*
   * Makes sure this device has a push subscription (browser) or FCM token (Android app)
   * and that the server has it under the signed-in account. Idempotent: run on every
   * new session. Returns true when push is set up, false when it can't be (no key, no worker…).
   */
  async function subscribePush() {
    if (!account) return false;
    const key = await getPushKey();
    let body;
    if (NativePush) {
      if (!pushFcm) return false;
      nativeToken = await nativeRegister();
      body = { fcmToken: nativeToken };
    } else {
      if (!key) return false;
      const reg = await swRegistration();
      if (!reg) return false;
      let sub = await reg.pushManager.getSubscription();
      // A subscription made for another server key can't receive our pushes.
      if (sub && !sameKey(sub.options && sub.options.applicationServerKey, key)) {
        await sub.unsubscribe().catch(() => {});
        sub = null;
      }
      if (!sub) sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64UrlToBytes(key) });
      body = { subscription: sub.toJSON() };
    }
    const res = await backendFetch("/api/push/subscribe", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + account.token },
      body: JSON.stringify(body),
    }, () => {});
    if (res.ok) pushSyncedFor = account.userId;
    return res.ok;
  }

  /* Stop push for this device; with a token the server forgets the subscription too. */
  async function unsubscribePush(token) {
    pushSyncedFor = null;
    if (!pushSupported) return;
    let sub = null;
    let endpoint = null;
    if (NativePush) {
      endpoint = nativeToken && "fcm:" + nativeToken;
    } else {
      const reg = await navigator.serviceWorker.getRegistration().catch(() => null);
      sub = reg && (await reg.pushManager.getSubscription().catch(() => null));
      endpoint = sub && sub.endpoint;
    }
    if (endpoint && token && BACKEND_URL) {
      fetch(BACKEND_URL + "/api/push/unsubscribe", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
        body: JSON.stringify({ endpoint }),
        keepalive: true,
      }).catch(() => {});
    }
    if (NativePush) {
      // Deleting the token also stops it if the request above never arrives: FCM then reports it gone and the server prunes it.
      nativeToken = null;
      await Promise.resolve(NativePush.unregister()).catch(() => {});
    } else if (sub) {
      await sub.unsubscribe().catch(() => {});
    }
  }

  /* After every (re)connect: keep the server's copy of this device's subscription current. */
  function syncPushSubscription() {
    if (!account || !notificationsOn() || pushSyncedFor === account.userId) return;
    subscribePush().catch((e) => console.warn("[push] resubscribe failed", e)).finally(renderNotifySetting);
  }

  let notifyBusy = false;
  async function setNotifications(on) {
    if (notifyBusy) return;
    if (on && !account) {
      $.notifySwitch.checked = false;
      openWelcome("כדי לקבל התראות כשבני הבית מעדכנים את הרשימה — התחברו לחשבון.");
      return;
    }
    notifyBusy = true;
    $.notifySwitch.disabled = true;
    try {
      if (!on) {
        notifyEnabled = false;
        await unsubscribePush(account && account.token);
        return;
      }
      if (pushPermission() !== "granted") await requestPushPermission();
      if (pushPermission() !== "granted") {
        notifyEnabled = false;
        showToast("לא התקבלה הרשאה להתראות", 3000);
        return;
      }
      let pushed = false;
      try {
        pushed = await subscribePush();
      } catch (e) {
        console.warn("[push] subscribe failed", e);
      }
      // No Web Push on the server (no VAPID keys): still useful while the tab is open in the background.
      notifyEnabled = pushed || (!NativePush && pushKey === null);
      if (notifyEnabled) toast({ text: pushed ? "התראות הופעלו — גם כשהאפליקציה סגורה" : "התראות הופעלו", icon: "🔔" });
      else if (NativePush && pushKey !== undefined && !pushFcm) showToast("התראות עדיין לא זמינות באפליקציה הזו", 3500);
      else showToast("לא הצלחנו להפעיל התראות. בדקו את החיבור ונסו שוב.", 3500);
    } finally {
      writeJSON(STORAGE_KEYS.notify, notifyEnabled);
      notifyBusy = false;
      renderNotifySetting();
    }
  }
  $.notifySwitch.addEventListener("change", () => setNotifications($.notifySwitch.checked));

  /* A list just became shared: offer the switch (otherwise only in Profile) once per device. */
  function suggestNotifications(delayMs = 0) {
    if (!pushSupported || !account || notifyEnabled || pushPermission() !== "default" || readJSON(STORAGE_KEYS.notifyNudged, false)) return;
    writeJSON(STORAGE_KEYS.notifyNudged, true);
    setTimeout(() => toast({
      key: "notify-nudge",
      text: "לקבל התראה כשמישהו מוסיף או קונה ברשימה?",
      icon: "🔔",
      ms: 10000,
      action: { label: "הפעלה", fn: () => setNotifications(true) },
    }), delayMs);
  }

  /* A tapped notification names a list: open it now, or once this account's lists have arrived. */
  function openListFromNotification(listId) {
    if (!listId) return;
    if (account && lists.some((l) => l.listId === listId)) {
      pendingOpenList = null;
      switchList(listId);
      openShop();
    } else {
      pendingOpenList = listId;
    }
  }

  if (webPushSupported) {
    navigator.serviceWorker.addEventListener("message", (event) => {
      const msg = event.data || {};
      if (msg.action === "OPEN_LIST") {
        openListFromNotification(msg.listId);
      } else if (msg.action === "PUSH_RESUBSCRIBE") {
        pushSyncedFor = null;
        syncPushSubscription();
      }
    });
  }

  if (NativePush) {
    NativePush.addListener("registration", ({ value }) => nativeTokenWaiters.splice(0).forEach((w) => w.resolve(value)));
    NativePush.addListener("registrationError", ({ error }) => nativeTokenWaiters.splice(0).forEach((w) => w.reject(new Error(error))));
    // Tapped a notification (also when that launched the app: the plugin holds the event until someone listens).
    NativePush.addListener("pushNotificationActionPerformed", ({ notification } = {}) => {
      openListFromNotification(notification && notification.data && notification.data.listId);
    });
    // With the app open the system shows nothing (no presentationOptions): the socket toast covers list
    // changes, and a test notification is confirmed here.
    NativePush.addListener("pushNotificationReceived", (notification = {}) => {
      if (notification.data && notification.data.tag === "push-test") {
        toast({ key: "push-test", text: "התראת הבדיקה הגיעה למכשיר ✓ כשהאפליקציה סגורה היא תופיע בשורת ההתראות", icon: "🔔", ms: 6000 });
      }
    });
    Promise.resolve(NativePush.createChannel({
      id: NATIVE_CHANNEL,
      name: "עדכונים ברשימות",
      description: "כשמישהו מוסיף, קונה או מצטרף לרשימה משותפת",
      importance: 4,
      visibility: 1,
      vibration: true,
    })).catch(() => {});
    Promise.resolve(NativePush.checkPermissions())
      .then((p) => { nativePermission = fromNativePermission(p); })
      .catch(() => {})
      .finally(() => {
        renderNotifySetting();
        syncPushSubscription();
      });
  }

  /* Someone else changed the list: toast now; a system notification only when push can't do it. */
  function notifyActivity(text, icon = "🛒") {
    toast({ key: "remote:" + text, text, icon, ms: 4000, remote: true });
    if (!webPushSupported || !document.hidden || !notificationsOn() || pushSyncedFor) return;
    navigator.serviceWorker.ready
      .then((reg) => reg.showNotification(activeListName(), {
        body: text,
        icon: "icons/icon-192.png",
        badge: "icons/badge-96.png",
        tag: "list-" + (activeListId || "local"),
        renotify: true,
        dir: "rtl",
        lang: "he",
        data: { url: location.pathname, listId: activeListId },
      }))
      .catch(() => {});
  }

  /* Remote adds arrive one event per item; a burst (a template, an AI "add all") becomes one notice. */
  let remoteAdds = [];
  let remoteAddTimer = null;
  function queueRemoteAdd(item) {
    remoteAdds.push(item);
    clearTimeout(remoteAddTimer);
    remoteAddTimer = setTimeout(() => {
      const batch = remoteAdds;
      remoteAdds = [];
      const who = memberName(batch[0].addedBy) || "משתמש אחר";
      if (batch.length === 1) {
        notifyActivity(`${who} הוסיף/ה "${batch[0].name}" לרשימה`, Categories.emojiFor(batch[0].name, batch[0].category));
      } else {
        notifyActivity(`${who} הוסיף/ה ${batch.length} פריטים לרשימה`);
      }
    }, 600);
  }

  /* ---------- Operations ----------
   * Every change — a local tap or a socket event — is an "op" applied by
   * applyOp(). Local ops are additionally queued to the server by commit().
   */
  function applyOp(op) {
    switch (op.type) {
      case "add": {
        const idx = items.findIndex((i) => i.id === op.item.id);
        if (idx >= 0) items[idx] = { ...items[idx], ...op.item };
        else if (Number.isInteger(op.at)) items.splice(Math.min(op.at, items.length), 0, op.item); // undo of a delete
        else items.push(op.item);
        break;
      }
      case "toggle": {
        const item = items.find((i) => i.id === op.id);
        if (item) item.bought = op.bought;
        break;
      }
      case "update": {
        const item = items.find((i) => i.id === op.id);
        if (item) Object.assign(item, op.changes);
        break;
      }
      case "delete":
        items = items.filter((i) => i.id !== op.id);
        break;
      case "remove": {
        const ids = new Set(op.ids);
        items = items.filter((i) => !ids.has(i.id));
        break;
      }
      case "clearBought":
        items = items.filter((i) => !i.bought);
        break;
      case "reset":
        items = [];
        break;
    }
  }

  function toWire(op, listId) {
    switch (op.type) {
      case "add": {
        const { id, name, category, quantity, notes } = op.item;
        return ["item:add", { listId, item: { itemId: id, text: name, category, quantity, notes } }];
      }
      case "toggle":
        return ["item:toggle", { listId, itemId: op.id, isCompleted: op.bought }];
      case "update": {
        const c = op.changes;
        const changes = {};
        if (c.name !== undefined) changes.text = c.name;
        ["category", "quantity", "notes"].forEach((k) => { if (c[k] !== undefined) changes[k] = c[k]; });
        return ["item:update", { listId, itemId: op.id, changes }];
      }
      case "delete":
        return ["item:delete", { listId, itemId: op.id }];
      case "clearBought":
        return ["item:clear_completed", { listId }];
      case "reset":
        return ["list:reset", { listId }];
    }
    return null;
  }

  /* Local user action: apply optimistically, persist, render, and queue for the server. */
  function commit(op) {
    applyOp(op);
    saveItems();
    render();
    if (sync && activeListId) {
      const wire = toWire(op, activeListId);
      if (wire) sync.send(wire[0], wire[1], op);
    }
  }

  function fromServerItem(s) {
    return {
      id: s.itemId,
      name: s.text,
      category: Categories.MAP[s.category] ? s.category : "misc",
      bought: !!s.isCompleted,
      quantity: typeof s.quantity === "string" ? s.quantity : s.qty > 1 ? String(s.qty) : "",
      notes: s.notes || "",
      createdAt: s.createdAt,
      addedBy: s.addedBy,
    };
  }

  /* ---------- Rendering: filter chips (only sections that have items) ---------- */
  let chipSignature = "";
  function renderFilterRow() {
    const present = new Set(items.map((i) => i.category));
    if (activeFilter !== "all" && !present.has(activeFilter)) activeFilter = "all";
    const keys = ["all", ...storeOrder.filter((k) => present.has(k))];
    const signature = keys.join("|") + "#" + activeFilter;
    if (signature === chipSignature) return;
    chipSignature = signature;

    $.filterRow.innerHTML = "";
    $.filterRow.classList.toggle("hidden", keys.length <= 2);
    keys.forEach((key) => {
      const c = key === "all" ? { label: "הכל", emoji: "📋" } : Categories.get(key);
      const btn = document.createElement("button");
      btn.className = "chip" + (activeFilter === key ? " active" : "");
      btn.textContent = `${c.emoji} ${c.label}`;
      btn.addEventListener("click", () => {
        activeFilter = activeFilter === key ? "all" : key;
        render();
      });
      $.filterRow.appendChild(btn);
    });
  }

  /* ---------- Rendering: list (keyed, patches the DOM in place) ---------- */
  const rowRefs = new Map(); // item id -> { row, content, circle, nameEl, qtyEl, metaEl }
  const headerEls = new Map(); // section key -> element

  /* Smart aisle routing: one header per supermarket aisle, numbered in walking order. */
  function aisleHeader(key, step, count) {
    let h = headerEls.get(key);
    if (!h) {
      const c = Categories.get(key);
      h = document.createElement("div");
      h.className = "aisle-header";
      const emoji = document.createElement("span");
      emoji.className = "aisle-emoji";
      emoji.setAttribute("aria-hidden", "true");
      emoji.textContent = c.emoji;
      const text = document.createElement("div");
      text.className = "aisle-text";
      const title = document.createElement("span");
      title.className = "aisle-title";
      title.textContent = c.label;
      const stepEl = document.createElement("span");
      stepEl.className = "aisle-step";
      text.appendChild(title);
      text.appendChild(stepEl);
      const line = document.createElement("span");
      line.className = "aisle-line";
      const countEl = document.createElement("span");
      countEl.className = "aisle-count";
      h.append(emoji, text, line, countEl);
      h.refs = { stepEl, countEl };
      headerEls.set(key, h);
    }
    const stepText = `מעבר ${step}`;
    if (h.refs.stepEl.textContent !== stepText) h.refs.stepEl.textContent = stepText;
    if (h.refs.countEl.textContent !== String(count)) h.refs.countEl.textContent = count;
    return h;
  }

  /* Checked items live in a collapsible drawer under the open ones. */
  let checkedOpen = readJSON(STORAGE_KEYS.checkedOpen, false) === true;
  const checkedHeader = (() => {
    const wrap = document.createElement("div");
    wrap.className = "checked-header";
    const toggle = document.createElement("button");
    toggle.className = "checked-toggle";
    const label = document.createElement("span");
    const chev = document.createElement("span");
    chev.className = "checked-chev";
    chev.textContent = "▾";
    toggle.appendChild(label);
    toggle.appendChild(chev);
    const clear = document.createElement("button");
    clear.className = "checked-clear";
    clear.textContent = "🧹 ניקוי";
    clear.setAttribute("aria-label", "מחיקת הפריטים שסומנו");
    toggle.addEventListener("click", () => {
      checkedOpen = !checkedOpen;
      writeJSON(STORAGE_KEYS.checkedOpen, checkedOpen);
      render();
    });
    clear.addEventListener("click", clearBought);
    wrap.appendChild(toggle);
    wrap.appendChild(clear);
    return { wrap, label, toggle };
  })();

  function checkedHeaderNode(count, open) {
    const text = `פריטים שסומנו (${count})`;
    if (checkedHeader.label.textContent !== text) checkedHeader.label.textContent = text;
    checkedHeader.wrap.classList.toggle("open", open);
    checkedHeader.toggle.setAttribute("aria-expanded", String(open));
    headerEls.set("bought", checkedHeader.wrap);
    return checkedHeader.wrap;
  }

  /* Invisible room after the last row; always the list's final node. */
  const listSpacer = document.createElement("div");
  listSpacer.className = "scroll-spacer";
  listSpacer.setAttribute("aria-hidden", "true");

  function getVisibleItems() {
    let visible = items;
    if (activeFilter !== "all") visible = visible.filter((i) => i.category === activeFilter);
    if (searchQuery.trim()) {
      const q = norm(searchQuery);
      visible = visible.filter((i) => norm(i.name).includes(q) || norm(i.notes).includes(q));
    }
    return visible;
  }

  /* The ordered DOM nodes (section headers + rows) for the current view. */
  function layoutNodes(visible) {
    const nodes = [];
    // A row that was just checked stays in place for its short celebration, then moves down.
    const settling = (i) => pendingChecks.has(i.id);
    const open = visible.filter((i) => !i.bought || settling(i));
    const bought = visible.filter((i) => i.bought && !settling(i));

    if (viewMode === "store") {
      const byCat = new Map();
      open.forEach((i) => {
        if (!byCat.has(i.category)) byCat.set(i.category, []);
        byCat.get(i.category).push(i);
      });
      // A section keeps its number from the walking order (the aisle-order sheet), so
      // "מעבר 4" stays 4 while the sections before it empty out during shopping.
      storeOrder.forEach((key, index) => {
        const group = byCat.get(key);
        if (!group) return;
        nodes.push(aisleHeader(key, index + 1, group.length));
        group.forEach((i) => nodes.push(upsertRow(i).row));
      });
    } else {
      open.forEach((i) => nodes.push(upsertRow(i).row));
    }

    if (bought.length) {
      // A search always shows its checked matches; otherwise the drawer decides.
      const open = checkedOpen || !!searchQuery.trim();
      nodes.push(checkedHeaderNode(bought.length, open));
      if (open) bought.forEach((i) => nodes.push(upsertRow(i).row));
    }
    if (nodes.length) nodes.push(listSpacer);
    return nodes;
  }

  /*
   * Socket events can arrive in bursts (a partner pastes 20 items, a template load,
   * a reconnect replay). They go through scheduleRender(): any number of them in one
   * frame cost one render. Local taps still call render() directly, for 0ms feedback.
   */
  let renderQueued = false;
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    const run = () => {
      if (!renderQueued) return;
      renderQueued = false;
      render();
    };
    requestAnimationFrame(run);
    // Frames can be throttled or paused (split screen, covered WebView, hidden tab):
    // never leave the screen stale for longer than this.
    setTimeout(run, 100);
  }

  function render() {
    const totalCount = items.length;
    const remaining = items.filter((i) => !i.bought).length;
    $.subtitle.textContent = totalCount === 0 ? "הרשימה ריקה" : `${remaining} מתוך ${totalCount} נותרו`;
    $.shopProgress.style.transform = `scaleX(${totalCount ? (totalCount - remaining) / totalCount : 0})`;
    if (activeTab === "home") renderHome();
    if (activeTab === "manage") renderManage();
    if (activeTab === "ai") AIChat.refreshAddButtons();
    if (isOpen($.quickOverlay)) renderQuickList();

    // The shopping list's DOM is only reconciled while it's on screen; switchTab("lists") renders it.
    if (activeTab !== "lists") return;
    renderFilterRow();

    const visible = getVisibleItems();
    const desired = layoutNodes(visible);

    // Drop rows/headers that are no longer shown; animate only real deletions.
    const keep = new Set(desired);
    const existingIds = new Set(items.map((i) => i.id));
    const retiring = [];
    rowRefs.forEach((ref, id) => {
      if (keep.has(ref.row)) return;
      rowRefs.delete(id);
      if (existingIds.has(id)) ref.row.remove();
      else retiring.push(ref.row);
    });
    retireRows(retiring);
    headerEls.forEach((h, key) => {
      if (!keep.has(h)) {
        h.remove();
        headerEls.delete(key);
      }
    });

    if (!desired.includes(listSpacer)) listSpacer.remove();

    // Put nodes in order, moving only the ones that are out of place.
    let cursor = $.listContainer.firstChild;
    desired.forEach((node) => {
      while (cursor && cursor.classList.contains("retiring")) cursor = cursor.nextSibling;
      if (cursor === node) cursor = node.nextSibling;
      else $.listContainer.insertBefore(node, cursor);
    });

    // Restart the highlight on remotely added rows: one reflow for all of them, not one each.
    if (flashIds.size) {
      const flashing = [...flashIds].map((id) => rowRefs.get(id)).filter(Boolean);
      flashing.forEach((ref) => ref.content.classList.remove("pulse-remote"));
      if (flashing.length) void flashing[0].content.offsetWidth;
      flashing.forEach((ref) => ref.content.classList.add("pulse-remote"));
      flashIds.clear();
    }

    const isEmpty = visible.length === 0;
    $.emptyState.classList.toggle("hidden", !isEmpty);
    $.listContainer.classList.toggle("hidden", isEmpty);
    if (isEmpty) {
      $.emptyState.querySelector("p").textContent = totalCount === 0 ? "הרשימה ריקה" : "לא נמצאו פריטים";
      $.emptyState.querySelector("span").textContent = totalCount === 0
        ? "הוסיפו פריט בתחתית המסך — או לחצו על 🎤 ותגידו מה צריך"
        : "נסו לשנות את החיפוש או הסינון";
    }

    if (document.activeElement === $.newItemInput) renderQuickStrip();
  }

  /*
   * Collapse deleted rows. All heights are read in one go (a single layout) before
   * any style is written, instead of read/write/read/write per row, which forced a
   * synchronous layout for every row when clearing a long "checked" section.
   * Bulk removals skip the animation entirely.
   */
  const RETIRE_ANIMATE_MAX = 8;
  function retireRows(rows) {
    if (!rows.length) return;
    if (rows.length > RETIRE_ANIMATE_MAX || reduceMotion) {
      rows.forEach((row) => row.remove());
      return;
    }
    const heights = rows.map((row) => row.offsetHeight);
    rows.forEach((row, i) => {
      row.classList.add("retiring"); // render()'s ordering loop skips these
      row.style.maxHeight = heights[i] + "px";
    });
    // Two frames: the start height must be painted once before it can transition to 0.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      rows.forEach((row) => {
        row.classList.add("removing");
        row.style.maxHeight = "0px";
      });
    }));
    setTimeout(() => rows.forEach((row) => row.remove()), 320);
  }

  function memberName(userId) {
    const m = listInfo && listInfo.members.find((x) => x.userId === userId);
    return m ? m.username : null;
  }

  const showsQuantity = (q) => !!q && q !== "1";

  function upsertRow(item) {
    let ref = rowRefs.get(item.id);
    if (!ref) {
      ref = buildItemRow(item.id);
      rowRefs.set(item.id, ref);
    }
    const cat = Categories.get(item.category);
    const shared = listInfo && listInfo.members.length > 1;
    const adder = shared && item.addedBy && account && item.addedBy !== account.userId ? memberName(item.addedBy) : null;

    const bought = !!item.bought;
    ref.circle.classList.toggle("checked", bought);
    ref.row.classList.toggle("is-bought", bought);
    ref.nameEl.classList.toggle("bought", bought);
    const emojiKey = item.name + "|" + item.category;
    if (ref.emojiKey !== emojiKey) {
      ref.emojiKey = emojiKey;
      ref.emojiEl.textContent = Categories.emojiFor(item.name, item.category);
    }
    if (ref.nameEl.textContent !== item.name) ref.nameEl.textContent = item.name;

    const qty = showsQuantity(item.quantity) ? item.quantity : "";
    if (ref.qtyEl.textContent !== qty) ref.qtyEl.textContent = qty;
    ref.qtyEl.classList.toggle("hidden", !qty);

    // Second line: section (hidden in store view, where headers already say it) · note · who added it
    const parts = [];
    if (viewMode !== "store" || item.bought) parts.push(cat.label);
    if (adder) parts.push(adder);
    const metaText = parts.join(" · ");
    if (ref.metaText.textContent !== metaText) ref.metaText.textContent = metaText;
    const note = item.notes ? `📝 ${item.notes}` : "";
    if (ref.noteEl.textContent !== note) ref.noteEl.textContent = note;
    ref.noteEl.classList.toggle("hidden", !note);
    ref.metaEl.classList.toggle("hidden", !metaText && !note);
    return ref;
  }

  function buildItemRow(id) {
    const row = document.createElement("div");
    row.className = "item-row";
    row.dataset.id = id;

    const deleteAction = document.createElement("div");
    deleteAction.className = "item-delete-action";
    deleteAction.textContent = "🗑️ מחיקה";

    const content = document.createElement("div");
    content.className = "item-content";

    const circle = document.createElement("button");
    circle.className = "check-circle";
    circle.textContent = "✓";
    circle.setAttribute("aria-label", "סמן כנקנה");
    circle.addEventListener("click", () => toggleBought(id, circle));

    const emojiEl = document.createElement("span");
    emojiEl.className = "item-emoji";
    emojiEl.setAttribute("aria-hidden", "true");

    const main = document.createElement("button");
    main.className = "item-main";
    main.setAttribute("aria-label", "פרטי פריט");
    const nameEl = document.createElement("div");
    nameEl.className = "item-name";
    const metaEl = document.createElement("div");
    metaEl.className = "item-meta-line";
    const metaText = document.createElement("span");
    const noteEl = document.createElement("span");
    noteEl.className = "item-note";
    metaEl.appendChild(metaText);
    metaEl.appendChild(noteEl);
    main.appendChild(nameEl);
    main.appendChild(metaEl);

    const qtyEl = document.createElement("button");
    qtyEl.className = "qty-pill hidden";
    qtyEl.setAttribute("aria-label", "כמות");

    content.appendChild(circle);
    content.appendChild(emojiEl);
    content.appendChild(main);
    content.appendChild(qtyEl);
    row.appendChild(deleteAction);
    row.appendChild(content);

    const swipe = attachSwipeToDelete(content, id);
    const openEditor = () => { if (!swipe.justSwiped()) openItemEditor(id); };
    main.addEventListener("click", openEditor);
    qtyEl.addEventListener("click", openEditor);

    return { row, content, circle, emojiEl, emojiKey: null, nameEl, qtyEl, metaEl, metaText, noteEl };
  }

  /* ---------- Row gestures: swipe left to delete, long-press to edit ----------
   * - Nothing happens until the finger moves past a small slop; then the gesture is
   *   locked: horizontal-and-leftward is a swipe, anything else belongs to the page
   *   scroll (and the browser takes it over with pointercancel, thanks to
   *   touch-action: pan-y). Vertical scrolling never touches the row's styles.
   * - During a swipe the row follows the finger via one transform write per frame,
   *   with pointer capture so a fast flick that leaves the row isn't dropped.
   * - Holding still on a row opens its editor, like long-pressing in a native list.
   * All listeners are passive: none of them ever blocks scrolling.
   */
  const SWIPE_SLOP = 8;
  const SWIPE_DELETE_PX = 70;
  const LONG_PRESS_MS = 480;

  function attachSwipeToDelete(content, id) {
    let pointerId = null;
    let startX = 0;
    let startY = 0;
    let dx = 0;
    let mode = null; // null (undecided) | "swipe" | "scroll"
    let frame = 0;
    let pressTimer = 0;
    let swipedAt = 0;
    const row = () => content.parentElement;
    const paint = () => {
      frame = 0;
      content.style.transform = `translateX(${dx}px)`;
    };

    content.addEventListener("pointerdown", (e) => {
      if (pointerId !== null || (e.pointerType === "mouse" && e.button !== 0)) return;
      pointerId = e.pointerId;
      startX = e.clientX;
      startY = e.clientY;
      dx = 0;
      mode = null;
      if (e.target.closest(".check-circle")) return; // the V is a tap target only
      pressTimer = setTimeout(() => {
        if (mode !== null || pointerId === null) return;
        swipedAt = Date.now(); // swallow the click that follows the long press
        haptic([12]);
        const r = row();
        if (r) {
          r.classList.add("long-pressed");
          setTimeout(() => r.classList.remove("long-pressed"), 250);
        }
        openItemEditor(id);
      }, LONG_PRESS_MS);
    }, { passive: true });

    content.addEventListener("pointermove", (e) => {
      if (e.pointerId !== pointerId) return;
      const mx = e.clientX - startX;
      const my = e.clientY - startY;
      if (mode === null) {
        if (Math.abs(mx) < SWIPE_SLOP && Math.abs(my) < SWIPE_SLOP) return;
        clearTimeout(pressTimer);
        mode = Math.abs(mx) > Math.abs(my) && mx < 0 ? "swipe" : "scroll";
        if (mode !== "swipe") return;
        try { content.setPointerCapture(pointerId); } catch (err) {}
        content.style.transition = "none";
        row().classList.add("swiping");
      }
      if (mode !== "swipe") return;
      dx = Math.min(0, mx); // only leftward
      if (!frame) frame = requestAnimationFrame(paint);
    }, { passive: true });

    const end = (e) => {
      if (e.pointerId !== pointerId) return;
      clearTimeout(pressTimer);
      const wasSwipe = mode === "swipe";
      pointerId = null;
      mode = null;
      if (!wasSwipe) return;
      cancelAnimationFrame(frame);
      frame = 0;
      swipedAt = Date.now(); // a drag, not a tap: don't open the editor
      content.style.transition = "transform 0.18s ease";
      if (dx < -SWIPE_DELETE_PX) {
        content.style.transform = `translateX(${dx}px)`;
        deleteItem(id);
      } else {
        content.style.transform = "translateX(0)";
      }
      const r = row();
      setTimeout(() => r && r.classList.remove("swiping"), 180);
      dx = 0;
    };
    content.addEventListener("pointerup", end, { passive: true });
    content.addEventListener("pointercancel", end, { passive: true });
    return { justSwiped: () => Date.now() - swipedAt < 400 };
  }

  /* ---------- Actions ---------- */
  function newItem({ name, category, quantity = "", notes = "" }) {
    return {
      id: uid(),
      name,
      category: category || Categories.categorize(name),
      bought: false,
      quantity,
      notes,
      createdAt: Date.now(),
      addedBy: account ? account.userId : undefined,
    };
  }

  function findOpen(name) {
    const key = norm(name);
    return items.find((i) => !i.bought && norm(i.name) === key);
  }

  function pulseRow(id) {
    const ref = rowRefs.get(id);
    if (!ref) return;
    ref.content.scrollIntoView({ behavior: "smooth", block: "center" });
    ref.content.classList.add("pulse");
    setTimeout(() => ref.content.classList.remove("pulse"), 500);
  }

  /* Adds one item unless it's already open on the list. Returns the new item, or null. */
  function addNamed(spec) {
    const name = String(spec.name || "").trim();
    if (!name) return null;
    if (findOpen(name)) return null;
    const item = newItem({ ...spec, name });
    commit({ type: "add", item });
    QuickAdd.record(item, historyKey());
    return item;
  }

  /* Typed input: "2 חלב", "חלב x2", and comma-separated lists all work. */
  /*
   * After the user adds something, bring it into view above the input bar. If it's
   * the lowest row (checked drawer closed or empty), scroll all the way to the
   * spacer; otherwise (open drawer below it) just far enough to show the row.
   */
  function revealAdded(item) {
    if (!item) return;
    const ref = rowRefs.get(item.id);
    if (!ref || !ref.row.isConnected) return;
    const rows = $.listContainer.querySelectorAll(".item-row");
    const lowest = rows[rows.length - 1] === ref.row;
    requestAnimationFrame(() => {
      if (lowest) listSpacer.scrollIntoView({ behavior: "smooth", block: "end" });
      else ref.row.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
    // Smooth scrolling can be cut short; make sure the row really ends up visible.
    setTimeout(() => {
      const r = ref.row.getBoundingClientRect();
      const bar = document.querySelector("#listsTab .add-bar").getBoundingClientRect();
      if (r.bottom > bar.top || r.top < 0) ref.row.scrollIntoView({ block: "nearest" });
    }, 450);
  }

  function addFromInput() {
    const raw = $.newItemInput.value.trim();
    if (!raw) return;
    const specs = raw.split(/[,،]/).map((part) => ItemParser.parseSingle(part)).filter((s) => s.name);
    const added = [];
    let duplicate = null;
    specs.forEach((spec) => {
      const item = addNamed(spec);
      if (item) added.push(item);
      else duplicate = duplicate || findOpen(spec.name);
    });
    $.newItemInput.value = "";
    renderQuickStrip();
    revealAdded(added[added.length - 1]);
    if (duplicate && !added.length) {
      showToast(`"${duplicate.name}" כבר ברשימה`);
      pulseRow(duplicate.id);
    } else if (added.length > 1) {
      showToast(`נוספו ${added.length} פריטים`, 5000, { label: "ביטול", fn: () => undoAdded(added) });
    }
  }

  /* Undo for a batch the user just added (a typed list, a dictated one): removes what is still there. */
  function undoAdded(added) {
    added.forEach((i) => { if (items.some((x) => x.id === i.id)) commit({ type: "delete", id: i.id }); });
    showToast("ההוספה בוטלה");
  }

  /* ---------- Check-off micro-interaction: pop, confetti, strikethrough, haptics ---------- */
  const CHECK_SETTLE_MS = 480; // time to enjoy the animation before the row moves to "bought"
  const pendingChecks = new Map(); // item id -> timer
  const CONFETTI_COLORS = ["#00e676", "#69f0ae", "#a855f7", "#7c3aed", "#38bdf8", "#facc15"];
  const reduceMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function burstConfetti(anchor) {
    if (reduceMotion || !anchor) return;
    const r = anchor.getBoundingClientRect();
    const burst = document.createElement("div");
    burst.className = "confetti-burst";
    burst.style.left = `${r.left + r.width / 2}px`;
    burst.style.top = `${r.top + r.height / 2}px`;
    for (let i = 0; i < 16; i++) {
      const angle = (Math.PI * 2 * i) / 16 + Math.random() * 0.4;
      const dist = 26 + Math.random() * 30;
      const p = document.createElement("span");
      p.className = "confetti-piece" + (i % 3 === 0 ? " round" : "");
      p.style.setProperty("--c", CONFETTI_COLORS[i % CONFETTI_COLORS.length]);
      p.style.setProperty("--dx", `${Math.cos(angle) * dist}px`);
      p.style.setProperty("--dy", `${Math.sin(angle) * dist + 10}px`); // a little gravity
      p.style.setProperty("--rot", `${Math.round(Math.random() * 540 - 270)}deg`);
      p.style.animationDelay = `${Math.random() * 40}ms`;
      burst.appendChild(p);
    }
    document.body.appendChild(burst);
    setTimeout(() => burst.remove(), 900);
  }

  function haptic(pattern = [30]) {
    // Browsers block vibration before the first tap (e.g. when boot() reopens the list).
    const activated = !navigator.userActivation || navigator.userActivation.hasBeenActive;
    try { if (navigator.vibrate && activated) navigator.vibrate(pattern); } catch (e) {}
  }

  /*
   * The V is committed on the tap itself: saved on the device and queued to the
   * family right away (0ms locally, one round-trip for everyone else). Only the
   * row's move into the "checked" drawer waits, so the animation can play.
   */
  function toggleBought(id, circle) {
    const item = items.find((i) => i.id === id);
    if (!item) return;

    // Tapped again while still celebrating: undo (the outbox folds the pair into nothing).
    if (pendingChecks.has(id)) {
      clearTimeout(pendingChecks.get(id));
      pendingChecks.delete(id);
      commit({ type: "toggle", id, bought: false });
      return;
    }
    if (item.bought) {
      commit({ type: "toggle", id, bought: false });
      return;
    }

    pendingChecks.set(id, setTimeout(() => {
      pendingChecks.delete(id);
      render();
    }, CHECK_SETTLE_MS));
    commit({ type: "toggle", id, bought: true });
    if (circle) {
      circle.classList.remove("pop");
      void circle.offsetWidth; // restart the animation
      circle.classList.add("pop");
      setTimeout(() => circle.classList.remove("pop"), 520);
    }
    burstConfetti(circle);
    haptic([30]);
  }

  /*
   * Deleting is one swipe or tap, so it can be undone for a few seconds. Several deletes
   * in a row share one toast, and "ביטול" brings all of them back where they were.
   */
  const UNDO_DELETE_MS = 5000;
  let recentlyDeleted = [];
  let recentlyDeletedTimer = null;

  function deleteItem(id) {
    const index = items.findIndex((i) => i.id === id);
    if (index < 0) return;
    const item = { ...items[index] };
    commit({ type: "delete", id });

    recentlyDeleted.push({ item, index });
    clearTimeout(recentlyDeletedTimer);
    recentlyDeletedTimer = setTimeout(() => { recentlyDeleted = []; }, UNDO_DELETE_MS);
    const batch = recentlyDeleted;
    toast({
      key: "deleted",
      text: batch.length === 1 ? `"${item.name}" נמחק` : `${batch.length} פריטים נמחקו`,
      ms: UNDO_DELETE_MS,
      action: {
        label: "ביטול",
        fn: () => {
          recentlyDeleted = [];
          batch.slice().reverse().forEach((d) => restoreItem(d.item, d.index));
        },
      },
    });
  }

  /* Puts a deleted item back as it was: same id, fields, place and checked state. */
  function restoreItem(item, index) {
    if (items.some((i) => i.id === item.id)) return;
    commit({ type: "add", item: { ...item }, at: index });
    if (item.bought) commit({ type: "toggle", id: item.id, bought: true });
  }

  function clearBought() {
    if (!items.some((i) => i.bought)) {
      showToast("אין פריטים שנקנו");
      return;
    }
    showConfirm("למחוק את כל הפריטים שנקנו?", () => {
      commit({ type: "clearBought" });
      showToast("הפריטים שנקנו נמחקו");
    });
  }

  function resetAll() {
    if (items.length === 0) {
      showToast("הרשימה כבר ריקה");
      return;
    }
    const msg = isSharedList()
      ? "לאפס את כל הרשימה? היא תתאפס גם אצל כל המשתתפים."
      : "לאפס את כל הרשימה? הפעולה לא ניתנת לביטול.";
    showConfirm(msg, () => {
      commit({ type: "reset" });
      showToast("הרשימה אופסה");
    });
  }

  /* ---------- Item details sheet ---------- */
  let editingId = null;
  let editingCategory = "misc";

  function renderCategoryGrid() {
    $.categoryGrid.innerHTML = "";
    Categories.LIST.forEach((c) => {
      const btn = document.createElement("button");
      btn.className = "cat-option" + (c.key === editingCategory ? " active" : "");
      btn.textContent = `${c.emoji} ${c.label}`;
      btn.addEventListener("click", () => {
        editingCategory = c.key;
        renderCategoryGrid();
      });
      $.categoryGrid.appendChild(btn);
    });
  }

  function relativeTime(ts) {
    const min = Math.round((Date.now() - ts) / 60000);
    if (min < 1) return "עכשיו";
    if (min < 60) return `לפני ${min} דק׳`;
    const h = Math.round(min / 60);
    if (h < 24) return `לפני ${h} שע׳`;
    return `לפני ${Math.round(h / 24)} ימים`;
  }

  function openItemEditor(id) {
    const item = items.find((i) => i.id === id);
    if (!item) return;
    editingId = id;
    editingCategory = item.category;
    $.itemNameInput.value = item.name;
    $.itemQtyInput.value = item.quantity;
    $.itemNotesInput.value = item.notes;
    renderCategoryGrid();
    const by = item.addedBy && account ? (item.addedBy === account.userId ? "את/ה" : memberName(item.addedBy)) : null;
    $.itemMeta.textContent = [by ? `נוסף ע״י ${by}` : "", item.createdAt ? relativeTime(item.createdAt) : ""].filter(Boolean).join(" · ");
    openSheet($.itemOverlay);
  }

  function closeItemEditor() {
    editingId = null;
    closeSheet($.itemOverlay);
  }

  /* "2 ק״ג" -> { n: 2, unit: "ק״ג" };  "" -> { n: null, unit: "" } */
  function splitQuantity(q) {
    const m = /^\s*(\d+(?:\.\d+)?|½)\s*(.*)$/.exec(q || "");
    if (!m) return { n: null, unit: (q || "").trim() };
    return { n: m[1] === "½" ? 0.5 : parseFloat(m[1]), unit: m[2].trim() };
  }
  function stepQuantity(delta) {
    const { n, unit } = splitQuantity($.itemQtyInput.value);
    const next = Math.max(1, (n === null ? 1 : n) + delta);
    $.itemQtyInput.value = unit ? `${next} ${unit}` : String(next);
  }
  function setUnit(unit) {
    const { n } = splitQuantity($.itemQtyInput.value);
    $.itemQtyInput.value = `${n === null ? 1 : n} ${unit}`;
  }

  function saveItemEditor() {
    const item = items.find((i) => i.id === editingId);
    if (!item) return closeItemEditor();
    const next = {
      name: $.itemNameInput.value.trim() || item.name,
      quantity: $.itemQtyInput.value.trim(),
      notes: $.itemNotesInput.value.trim(),
      category: editingCategory,
    };
    const changes = {};
    Object.keys(next).forEach((k) => { if (next[k] !== item[k]) changes[k] = next[k]; });
    if (changes.category) {
      Categories.learn(next.name, changes.category);
      writeJSON(STORAGE_KEYS.learnedCategories, Categories.learned);
    }
    if (Object.keys(changes).length) commit({ type: "update", id: item.id, changes });
    closeItemEditor();
  }

  UNIT_CHIPS.forEach((unit) => {
    const chip = document.createElement("button");
    chip.className = "suggestion-chip";
    chip.textContent = unit;
    chip.addEventListener("click", () => setUnit(unit));
    $.unitChips.appendChild(chip);
  });

  /* ---------- Store layout ---------- */
  function setViewMode(mode) {
    viewMode = mode;
    writeJSON(STORAGE_KEYS.viewMode, mode);
    $.layoutToggleBtn.classList.toggle("active", mode === "store");
    $.layoutToggleBtn.setAttribute("aria-pressed", String(mode === "store"));
    render();
  }

  function renderOrderList() {
    $.orderList.innerHTML = "";
    storeOrder.forEach((key, idx) => {
      const c = Categories.get(key);
      const row = document.createElement("div");
      row.className = "acc-row";
      const num = document.createElement("span");
      num.className = "order-num";
      num.textContent = idx + 1;
      const title = document.createElement("div");
      title.className = "acc-row-main acc-row-title";
      title.textContent = `${c.emoji} ${c.label}`;
      row.appendChild(num);
      row.appendChild(title);
      [["▲", -1, "למעלה"], ["▼", 1, "למטה"]].forEach(([icon, dir, label]) => {
        const btn = document.createElement("button");
        btn.className = "order-move";
        btn.textContent = icon;
        btn.setAttribute("aria-label", `${label}: ${c.label}`);
        btn.disabled = idx + dir < 0 || idx + dir >= storeOrder.length;
        btn.addEventListener("click", () => moveSection(idx, dir));
        row.appendChild(btn);
      });
      $.orderList.appendChild(row);
    });
  }

  function moveSection(idx, dir) {
    const next = storeOrder.slice();
    [next[idx], next[idx + dir]] = [next[idx + dir], next[idx]];
    storeOrder = next;
    writeJSON(STORAGE_KEYS.storeOrder, storeOrder);
    chipSignature = "";
    renderOrderList();
    render();
  }

  /* ---------- Quick add ---------- */
  const historyKey = () => activeListId || "local";

  function openNames() {
    return new Set(items.filter((i) => !i.bought).map((i) => norm(i.name)));
  }

  function addFromHistory(entry) {
    const existing = findOpen(entry.name);
    if (existing) {
      showToast(`"${entry.name}" כבר ברשימה`);
      return null;
    }
    return addNamed({ name: entry.name, category: entry.category, quantity: entry.quantity });
  }

  /* Chips above the input while typing: frequent items, filtered by what's typed. */
  function renderQuickStrip() {
    if (document.activeElement !== $.newItemInput) {
      $.quickStrip.classList.add("hidden");
      return;
    }
    const query = ItemParser.parseSingle($.newItemInput.value).name;
    const suggestions = QuickAdd.suggestions({ exclude: openNames(), query, limit: 10, listId: historyKey() });
    $.quickStrip.innerHTML = "";
    $.quickStrip.classList.toggle("hidden", !suggestions.length);
    suggestions.forEach((entry) => {
      const chip = document.createElement("button");
      chip.className = "quick-chip";
      chip.textContent = `${Categories.get(entry.category).emoji} ${entry.name}`;
      // Keep focus in the input so the keyboard stays open on mobile.
      chip.addEventListener("pointerdown", (e) => e.preventDefault());
      chip.addEventListener("click", () => {
        const typed = ItemParser.parseSingle($.newItemInput.value);
        const item = addFromHistory({ ...entry, quantity: typed.quantity || entry.quantity });
        if (item) {
          $.newItemInput.value = "";
          revealAdded(item);
        }
        renderQuickStrip();
      });
      $.quickStrip.appendChild(chip);
    });
  }

  function renderQuickList() {
    const open = openNames();
    const all = QuickAdd.suggestions({ query: $.quickSearchInput.value, limit: 60, listId: historyKey() });
    $.quickList.innerHTML = "";
    if (!all.length) {
      const empty = document.createElement("div");
      empty.className = "templates-empty";
      empty.textContent = QuickAdd.size() ? "לא נמצאו פריטים" : "פריטים שתוסיפו לרשימות יופיעו כאן להוספה מהירה";
      $.quickList.appendChild(empty);
      return;
    }
    all.forEach((entry) => {
      const inList = open.has(norm(entry.name));
      const row = document.createElement("div");
      row.className = "acc-row";

      const main = document.createElement("button");
      main.className = "acc-row-main quick-row-main";
      const title = document.createElement("div");
      title.className = "acc-row-title";
      title.textContent = `${Categories.get(entry.category).emoji} ${entry.name}`;
      const sub = document.createElement("div");
      sub.className = "acc-row-sub";
      sub.textContent = entry.count > 1 ? `נוסף ${entry.count} פעמים` : "נוסף פעם אחת";
      main.appendChild(title);
      main.appendChild(sub);

      const add = document.createElement("button");
      add.className = "quick-add-btn" + (inList ? " in-list" : "");
      add.textContent = inList ? "✓ ברשימה" : "+ הוספה";
      add.disabled = inList;
      const doAdd = () => { if (!inList) addFromHistory(entry); };
      add.addEventListener("click", doAdd);
      main.addEventListener("click", doAdd);

      const forget = document.createElement("button");
      forget.className = "acc-remove";
      forget.textContent = "✕";
      forget.setAttribute("aria-label", `הסרה מההיסטוריה: ${entry.name}`);
      forget.addEventListener("click", () => {
        QuickAdd.forget(entry.name);
        renderQuickList();
      });

      row.appendChild(main);
      row.appendChild(add);
      row.appendChild(forget);
      $.quickList.appendChild(row);
    });
  }

  /* ---------- Voice input ---------- */
  let voice = null;

  function voiceVocabulary() {
    return [...Categories.vocabulary(), ...QuickAdd.names(), ...items.map((i) => i.name)];
  }

  function handleSpoken(text) {
    const specs = ItemParser.parseSpoken(text, voiceVocabulary());
    const added = [];
    const skipped = [];
    specs.forEach((spec) => {
      const item = addNamed(spec);
      if (item) added.push(item);
      else skipped.push(spec.name);
    });

    if (!added.length) {
      showToast(skipped.length ? `כבר ברשימה: ${skipped.join(", ")}` : `לא זיהיתי פריטים ב"${text}"`, 3500);
      return;
    }
    revealAdded(added[added.length - 1]);
    const names = added.map((i) => i.name).join(", ");
    const already = skipped.length ? ` (כבר ברשימה: ${skipped.join(", ")})` : "";
    showToast(`נוספו: ${names}${already}`, 6000, { label: "ביטול", fn: () => undoAdded(added) });
  }

  function setupVoice() {
    if (!VoiceInput.supported) return;
    $.micBtn.classList.remove("hidden");
    voice = new VoiceInput({
      lang: "he-IL",
      onStart: () => {
        $.micBtn.classList.add("listening");
        $.voiceText.textContent = "מקשיב… אמרו למשל: ״חלב, ביצים ועגבניות״";
        $.voicePanel.classList.remove("hidden");
        $.quickStrip.classList.add("hidden");
      },
      onInterim: (text) => { $.voiceText.textContent = text; },
      onResult: handleSpoken,
      onError: (msg) => showToast(msg, 3500),
      onEnd: () => {
        $.micBtn.classList.remove("listening");
        $.voicePanel.classList.add("hidden");
      },
    });
    $.micBtn.addEventListener("click", () => (voice.listening ? voice.stop() : voice.start()));
    $.voiceStopBtn.addEventListener("click", () => voice.stop());
  }

  /* ---------- Templates ---------- */
  function renderTemplatesList() {
    $.templatesList.innerHTML = "";
    const names = Object.keys(templates);
    if (names.length === 0) {
      const empty = document.createElement("div");
      empty.className = "templates-empty";
      empty.textContent = "אין תבניות שמורות עדיין";
      $.templatesList.appendChild(empty);
      return;
    }
    names.forEach((name) => {
      const card = document.createElement("div");
      card.className = "template-card";

      const info = document.createElement("div");
      info.className = "template-info";
      const nameEl = document.createElement("div");
      nameEl.className = "template-name";
      nameEl.textContent = name;
      const countEl = document.createElement("div");
      countEl.className = "template-count";
      countEl.textContent = `${templates[name].length} פריטים`;
      info.appendChild(nameEl);
      info.appendChild(countEl);

      const actions = document.createElement("div");
      actions.className = "template-actions";
      const loadBtn = document.createElement("button");
      loadBtn.className = "template-btn";
      loadBtn.textContent = "טען";
      loadBtn.addEventListener("click", () => loadTemplate(name));
      const delBtn = document.createElement("button");
      delBtn.className = "template-del";
      delBtn.textContent = "✕";
      delBtn.addEventListener("click", () => {
        showConfirm(`למחוק את התבנית "${name}"?`, () => {
          delete templates[name];
          saveTemplates();
          renderTemplatesList();
          showToast("התבנית נמחקה");
        });
      });
      actions.appendChild(loadBtn);
      actions.appendChild(delBtn);

      card.appendChild(info);
      card.appendChild(actions);
      $.templatesList.appendChild(card);
    });
  }

  function saveCurrentAsTemplate() {
    const name = $.templateNameInput.value.trim();
    if (!name) {
      showToast("יש להזין שם לתבנית");
      return;
    }
    if (items.length === 0) {
      showToast("הרשימה ריקה, אין מה לשמור");
      return;
    }
    templates[name] = items.map((i) => ({ name: i.name, category: i.category, quantity: i.quantity }));
    saveTemplates();
    $.templateNameInput.value = "";
    renderTemplatesList();
    showToast(`התבנית "${name}" נשמרה`);
  }

  function loadTemplate(name) {
    const templateItems = templates[name];
    if (!templateItems) return;
    const addedCount = templateItems.filter((ti) => addNamed(ti)).length;
    closeSheet($.templatesOverlay);
    if (addedCount && activeTab === "home") openShop();
    showToast(addedCount > 0 ? `${addedCount} פריטים נוספו מהתבנית` : "כל הפריטים כבר ברשימה");
  }

  /* ================================================================
   * Accounts, lists, sharing & real-time sync
   * ================================================================ */
  function ownListId() {
    const own = lists.find((l) => account && l.ownerId === account.userId);
    return own ? own.listId : lists[0] && lists[0].listId;
  }
  function activeListMeta() {
    return lists.find((l) => l.listId === activeListId) || null;
  }
  function isOwnList() {
    const meta = activeListMeta();
    const ownerId = (listInfo && listInfo.ownerId) || (meta && meta.ownerId);
    return !!account && ownerId === account.userId;
  }
  function isSharedList() {
    const meta = activeListMeta();
    const count = listInfo ? listInfo.members.length : meta ? meta.memberCount : 1;
    return count > 1;
  }
  function listDisplayName(l) {
    if (!l) return "רשימת קניות";
    if (l.name) return l.name;
    return account && l.ownerId === account.userId ? "הרשימה שלי" : `הרשימה של ${l.ownerName || ""}`;
  }
  function activeListName() {
    const meta = activeListMeta();
    return listDisplayName({ ...(meta || {}), ...(listInfo ? { name: listInfo.name, ownerId: listInfo.ownerId } : {}) });
  }

  function saveLists() {
    writeJSON(STORAGE_KEYS.lists, lists);
  }

  function setActiveList(listId) {
    activeListId = listId;
    writeJSON(STORAGE_KEYS.activeList, listId);
  }

  function switchList(listId) {
    if (!listId) return;
    if (listId !== activeListId) {
      setActiveList(listId);
      loadListCache(listId);
      rowRefs.forEach((ref) => ref.row.remove());
      rowRefs.clear();
      headerEls.forEach((h) => h.remove());
      headerEls.clear();
      activeFilter = "all";
      chipSignature = "";
      if (isOpen($.itemOverlay)) closeItemEditor();
      render();
    }
    if (sync) sync.setActiveList(listId);
    renderAccountUI();
  }

  function forgetList(listId) {
    lists = lists.filter((l) => l.listId !== listId);
    saveLists();
    LocalDB.remove(listCacheKey(listId));
    if (sync) sync.dropList(listId);
  }

  const needsConnection = (res) => {
    const text = {
      offline: "הפעולה דורשת חיבור לשרת — נסו שוב כשתהיו מחוברים",
      timeout: "השרת לא הגיב, נסו שוב",
      "too many lists": "הגעתם למספר הרשימות המרבי (50). מחקו רשימה ישנה כדי ליצור חדשה",
    }[res.error];
    showToast(text || "הפעולה נכשלה", 3000);
  };

  /* ---------- Header ---------- */
  function renderAccountUI() {
    $.appTitle.classList.toggle("hidden", !!account);
    $.listSwitcherBtn.classList.toggle("hidden", !account);
    [$.connPill, $.homeConnPill].forEach((pill) => pill.classList.toggle("hidden", !showsConnection()));
    $.menuShareBtn.classList.toggle("hidden", !BACKEND_URL);
    $.menuMembersBtn.classList.toggle("hidden", !account);
    if (activeTab === "home") renderHome();
    if (activeTab === "manage") renderManage();
    if (!BACKEND_URL) return;

    renderProfile();
    if (aiSignedIn !== !!account) {
      aiSignedIn = !!account;
      AIChat.render();
    }
    if (!account) {
      $.syncBar.classList.add("hidden");
      return;
    }

    $.listTitle.textContent = activeListName();
    renderConnPill();
    $.menuMembersSub.textContent = sharingText();
    if (syncStatus === "online" && !invitePrefetched.has(activeListId)) {
      invitePrefetched.add(activeListId);
      prefetchInviteCode();
    }

    if (isOpen($.accountOverlay)) renderAccountModal();
    if (isOpen($.listsOverlay)) renderListsSheet();
  }

  /*
   * "Online" / "Syncing…" / "Offline · 3 pending". While the server is connecting or
   * waking up (Render cold start) the cached list stays usable and a thin bar under
   * the header shows that a sync is in progress.
   */
  /* "Only you" / "Shared with 2" / "Dana's list" for the active list. */
  function sharingText() {
    if (!account) return "";
    const meta = activeListMeta();
    const memberCount = listInfo ? listInfo.members.length : meta ? meta.memberCount : 1;
    if (!isOwnList()) {
      const ownerName = (meta && meta.ownerName) || (listInfo && memberName(listInfo.ownerId)) || "";
      return `הרשימה של ${ownerName}`;
    }
    return memberCount > 1 ? `משותפת עם ${memberCount - 1}` : "רק את/ה";
  }

  function renderConnPill() {
    const show = showsConnection();
    [$.connPill, $.homeConnPill].forEach((pill) => pill.classList.toggle("hidden", !show));
    let text;
    const waiting = pendingCount === 1 ? "1 ממתין" : `${pendingCount} ממתינים`;
    if (syncStatus === "online") {
      text = pendingCount ? `מסתנכרן ${pendingCount}…` : "מחובר";
    } else if (syncStatus === "offline") {
      text = pendingCount ? `לא מקוון · ${waiting}` : "לא מקוון";
    } else {
      text = pendingCount ? `מסתנכרן · ${waiting}` : "מסתנכרן…";
    }
    const syncing = syncStatus === "connecting" || syncStatus === "waking" || (syncStatus === "online" && pendingCount > 0);
    $.syncBar.classList.toggle("hidden", !show || !syncing);
    [$.connPill, $.homeConnPill].forEach((pill) => {
      pill.querySelector(".conn-text").textContent = text;
      pill.querySelector(".sync-dot").className = "sync-dot " + syncStatus;
      pill.classList.remove("online", "offline", "connecting", "waking");
      pill.classList.add(syncStatus);
      pill.classList.toggle("pending", !!pendingCount);
      pill.title = STATUS_TEXT[syncStatus] + (pendingCount === 1 ? " (שינוי אחד ממתין)" : pendingCount ? ` (${pendingCount} שינויים ממתינים)` : "");
    });
  }

  /* ---------- Roles (RBAC) ----------
   * The server decides the role (owner = the account verified as ADMIN_EMAIL) and
   * sends it with the user object; this only shows or hides UI. Every admin
   * endpoint checks the role again on the server, so hiding is cosmetic, not security.
   */
  const ROLE_LABEL = { owner: "👑 בעלים", user: "חבר" };
  const isOwnerAccount = () => !!(account && account.isAdmin && account.role === "owner");

  /*
   * Connection details (the status dot, the sync bar under the header, "the server is
   * waking up") are a developer's tool: only the app owner sees them. Everyone else
   * just uses the app; their changes are kept on the device and sync on their own.
   */
  const showsConnection = () => isOwnerAccount();

  /*
   * Merge a user object from the server (register, pairing, socket session, rename).
   * The id can change: after owner recovery the server folds this device's account
   * into the original one, and the same token then signs in as that account.
   */
  function applyUser(user) {
    if (!account || !user) return;
    if (user.userId && user.userId !== account.userId) {
      console.info("[account] this device now signs in as", user.userId);
      account.userId = user.userId;
    }
    account.username = user.username || account.username;
    if (typeof user.googleLinked === "boolean") account.googleLinked = user.googleLinked;
    if (user.avatarUrl !== undefined) account.avatarUrl = user.avatarUrl || null;
    if (user.role) {
      account.role = user.role === "owner" ? "owner" : "user";
      account.isAdmin = account.role === "owner" && user.isAdmin === true;
    }
    saveAccount();
    renderRole();
  }

  function saveAccount() {
    if (!account) return;
    writeJSON(STORAGE_KEYS.account, account);
    AccountStore.save(account);
  }

  /*
   * The Android app keeps a second copy of the account in its own storage
   * (SharedPreferences, through the local AccountStore plugin). Android may clear a
   * WebView's localStorage, and that copy is part of Android's app backup, so the
   * account also survives a cleared WebView or a restore onto a new phone.
   */
  const AccountStore = (() => {
    const plugin = Native.isApp ? Native.plugin("AccountStore") : null;
    let last = null;
    function save(acc) {
      if (!plugin) return;
      const value = acc ? JSON.stringify(acc) : null;
      if (value === last) return;
      last = value;
      Promise.resolve(value ? plugin.set({ value }) : plugin.clear()).catch(() => {});
    }
    /* Before boot: put the saved account back if localStorage lost it. Never waits more than 1.5s. */
    async function restore() {
      if (!plugin || !BACKEND_URL || readJSON(STORAGE_KEYS.account, null)) return;
      try {
        const got = await Promise.race([plugin.get(), sleep(1500).then(() => null)]);
        const saved = got && got.value ? JSON.parse(got.value) : null;
        if (saved && saved.token && saved.userId) {
          writeJSON(STORAGE_KEYS.account, saved);
          last = got.value;
          console.info("[account] restored from the app's storage");
        }
      } catch (e) {}
    }
    return { save, restore };
  })();

  function renderRole() {
    const signedIn = !!account;
    const owner = isOwnerAccount();
    [$.profileRoleBadge].forEach((badge) => {
      badge.classList.toggle("hidden", !signedIn);
      badge.classList.toggle("owner", owner);
      badge.textContent = owner ? ROLE_LABEL.owner : ROLE_LABEL.user;
      badge.title = owner ? "בעלי האפליקציה — גישה לכלי הניהול" : "חבר באפליקציה";
    });
    // Regular users get no admin UI at all, not a disabled one.
    $.ownerToolsSection.classList.toggle("hidden", !owner);
    $.premiumSection.classList.toggle("hidden", !owner);
    if (signedIn) renderConnPill(); // the role decides whether the connection status shows
    renderNotifySetting(); // its text depends on being signed in
  }

  function saveAdminSession(session) {
    if (session && session.token && !Native.isApp) writeJSON(STORAGE_KEYS.adminSession, session);
  }

  /* Owner sign-in: proves ADMIN_EMAIL + ADMIN_SECRET_KEY once, then this account is the owner. */
  function setOwnerStatus(text, isError) {
    $.ownerStatus.textContent = text;
    $.ownerStatus.classList.toggle("hidden", !text);
    $.ownerStatus.classList.toggle("error", !!isError);
  }

  function openOwnerSignIn() {
    if (!account || !BACKEND_URL) return;
    setOwnerStatus("");
    $.ownerKeyInput.value = "";
    openSheet($.ownerOverlay);
    $.ownerEmailInput.focus();
  }

  async function claimOwner() {
    const email = $.ownerEmailInput.value.trim();
    const secretKey = $.ownerKeyInput.value;
    if (!email || !secretKey) return setOwnerStatus("מלאו אימייל ומפתח ניהול", true);
    $.ownerClaimBtn.disabled = true;
    setOwnerStatus("מאמת…");
    try {
      const res = await backendFetch("/api/admin/claim-owner", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + account.token },
        body: JSON.stringify({ email, secretKey }),
      }, (text) => setOwnerStatus(text));
      if (!res.ok) {
        const text = res.status === 429 ? "יותר מדי ניסיונות. נסו שוב בעוד 15 דקות."
          : res.body.code === "ADMIN_DISABLED" ? "כלי הניהול כבויים בשרת (ADMIN_SECRET_KEY לא מוגדר)."
          : res.body.code === "INVALID_TOKEN" ? "החשבון לא אומת מול השרת."
          : res.status === 401 ? "האימייל או מפתח הניהול שגויים."
          : "האימות נכשל. נסו שוב.";
        setOwnerStatus(text, true);
        return;
      }
      applyUser(res.body.user);
      saveAdminSession(res.body.session);
      $.ownerKeyInput.value = "";
      closeSheet($.ownerOverlay);
      if (res.body.recovered) {
        // This device was on a fresh account; the server folded it into the original
        // owner account. Show its lists now (the socket reconnects as that account).
        applyLists(res.body.lists);
        renderProfile();
        toast({ text: "חשבון הבעלים המקורי שוחזר — הרשימות והבעלות עליהן חזרו", icon: "👑", ms: 5000 });
      } else {
        toast({ text: "החשבון חובר כחשבון הבעלים", icon: "👑", ms: 3500 });
      }
      requestPersistentStorage();
    } catch (e) {
      setOwnerStatus("השרת לא הגיב. נסו שוב בעוד רגע.", true);
    } finally {
      $.ownerClaimBtn.disabled = false;
    }
  }

  function openExternalUrl(url) {
    if (Native.isApp) location.href = url; // Capacitor hands non-app URLs to the system browser
    else window.open(url, "_blank", "noopener");
  }

  /* Owner tool: open the web dashboard already signed in (a fresh 12h session from the owner token). */
  async function openAdminDashboard() {
    if (!isOwnerAccount()) return;
    if (Native.isApp) {
      openExternalUrl((PUBLIC_URL || appBaseUrl()) + "admin.html"); // separate browser storage: sign in there
      return;
    }
    const tab = window.open("", "_blank"); // open inside the tap, so popup blockers allow it
    try {
      const res = await backendFetch("/api/admin/session", {
        method: "POST",
        headers: { Authorization: "Bearer " + account.token },
      }, () => {});
      if (res.status === 403) {
        // The server no longer sees this account as the owner: drop the owner UI.
        applyUser({ username: account.username, role: "user", isAdmin: false });
        if (tab) tab.close();
        showToast("לחשבון הזה כבר אין הרשאות בעלים", 3500);
        return;
      }
      if (res.ok) saveAdminSession(res.body);
    } catch (e) {}
    const url = appBaseUrl() + "admin.html";
    if (tab) tab.location.href = url;
    else location.href = url;
  }

  /* ---------- Profile tab ---------- */
  let aiSignedIn = null;

  function renderProfile() {
    const signedIn = !!account;
    $.profileGuestSection.classList.toggle("hidden", signedIn || !BACKEND_URL);
    // Google's script (~90 KB) loads only once a Google button is actually on screen.
    if (!signedIn && BACKEND_URL && activeTab === "profile") GoogleAuth.mount($.profileGuestSection);
    [$.profileAccountSection, $.profileSyncSection, $.deviceSection].forEach((x) => {
      x.classList.toggle("hidden", !signedIn);
    });
    if (!signedIn) return;

    const name = account.username || "";
    paintAvatar($.profileAvatar, initials(name));
    renderRole();
    renderSignInMethods();
    renderSignOutOthers();
    if (document.activeElement !== $.usernameInput) $.usernameInput.value = name;
    updateSaveNameBtn();
    $.syncStatusText.innerHTML = "";
    const parts = [];
    if (showsConnection()) {
      const dot = document.createElement("span");
      dot.className = "sync-dot " + syncStatus;
      $.syncStatusText.appendChild(dot);
      parts.push({ online: "מחובר", connecting: "מתחבר…", waking: "השרת מתעורר…", offline: "לא מקוון" }[syncStatus]);
    }
    if (lists.length > 1) parts.push(`${lists.length} רשימות`);
    if (account.googleLinked) parts.push(`${account.email || "Google"} ✓`);
    $.syncStatusText.appendChild(document.createTextNode(parts.join(" · ")));
    $.syncDetailText.textContent = pendingCount
      ? `${pendingCount} שינויים שמורים במכשיר וממתינים לשליחה`
      : syncStatus === "online" ? "כל השינויים נשמרו בשרת" : "הרשימות שמורות במכשיר וזמינות גם בלי חיבור";
  }

  /*
   * How this account signs in. With neither Google nor an email it exists only on this
   * device (a guest, or an account from before sign-in existed): ask to save it.
   * The methods arrive with the session, so an account cached before that shows nothing yet.
   */
  function renderSignInMethods() {
    const known = "loginEmail" in account;
    const saved = !!(account.googleLinked || account.loginEmail);
    const onScreen = activeTab === "profile";
    $.saveAccountSection.classList.toggle("hidden", !known || saved);
    $.signInMethodsSection.classList.toggle("hidden", !known || !saved);
    if (!known) return;
    if (!saved) {
      if (onScreen) GoogleAuth.mount($.saveAccountSection);
      return;
    }
    const offerGoogle = !account.googleLinked && GoogleAuth.available();
    $.googleMethodSub.textContent = account.googleLinked ? `מחובר${account.email ? " · " + account.email : ""} ✓` : "לא מחובר";
    $.googleLinkSection.classList.toggle("hidden", !offerGoogle);
    if (offerGoogle && onScreen) GoogleAuth.mount($.googleLinkSection);
    $.emailMethodSub.textContent = account.loginEmail ? `${account.loginEmail} ✓` : "לא הוגדר";
    $.addPasswordBtn.classList.toggle("hidden", !!account.loginEmail);
    $.changePasswordBtn.classList.toggle("hidden", !account.hasPassword);
  }

  /*
   * Lost phone: every other device of the account is signed out (they can sign back in
   * with Google / the email). Offered only to accounts that have a way back in.
   */
  function renderSignOutOthers() {
    const saved = !!(account && (account.googleLinked || account.loginEmail));
    $.signOutOthersBtn.classList.toggle("hidden", !saved);
  }
  function signOutOtherDevices() {
    if (!account) return;
    showConfirm("לנתק את החשבון מכל המכשירים האחרים? המכשיר הזה יישאר מחובר. במכשירים האחרים יצטרכו להתחבר שוב.", async () => {
      try {
        const res = await backendFetch("/api/auth/sign-out-others", {
          method: "POST",
          headers: { Authorization: "Bearer " + account.token },
        }, () => {});
        if (!res.ok) throw new Error(res.body.error || "failed");
        toast({ text: "כל המכשירים האחרים נותקו", icon: "📵", ms: 3500 });
      } catch (e) {
        showToast("הניתוק נכשל. בדקו את החיבור ונסו שוב.", 4000);
      }
    });
  }

  /* Add an email + password to this account (the server keeps the same account and lists). */
  function openAddEmail() {
    openWelcome("", "email");
    setEmailMode("register");
    setTimeout(() => $.authEmailInput.focus(), 60);
  }

  /* ---------- Change password ---------- */
  function setPasswordStatus(text, isError) {
    $.passwordStatus.textContent = text;
    $.passwordStatus.classList.toggle("hidden", !text);
    $.passwordStatus.classList.toggle("error", !!isError);
  }
  function openChangePassword() {
    if (!account) return;
    $.passwordUserField.value = account.loginEmail || "";
    $.currentPasswordInput.value = "";
    $.newPasswordInput.value = "";
    setPasswordStatus("");
    openSheet($.passwordOverlay);
    setTimeout(() => $.currentPasswordInput.focus(), 60);
  }
  async function changePassword() {
    const currentPassword = $.currentPasswordInput.value;
    const newPassword = $.newPasswordInput.value;
    if (!currentPassword) return setPasswordStatus("הזינו את הסיסמה הנוכחית", true);
    if (newPassword.length < MIN_PASSWORD) return setPasswordStatus(`הסיסמה החדשה צריכה לפחות ${MIN_PASSWORD} תווים`, true);
    $.passwordSaveBtn.disabled = true;
    setPasswordStatus("שומרים…");
    try {
      const res = await backendFetch("/api/auth/password/change", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + account.token },
        body: JSON.stringify({ currentPassword, newPassword }),
      }, (text) => setPasswordStatus(text));
      if (!res.ok) {
        setPasswordStatus(res.body.code === "INVALID_CREDENTIALS" ? "הסיסמה הנוכחית שגויה." : authErrorText(res), true);
        return;
      }
      closeSheet($.passwordOverlay);
      $.currentPasswordInput.value = "";
      $.newPasswordInput.value = "";
      toast({ text: "הסיסמה עודכנה. מכשירים אחרים יצטרכו להתחבר שוב.", icon: "🔑", ms: 4000 });
    } catch (e) {
      setPasswordStatus(unreachableText(e), true);
    } finally {
      $.passwordSaveBtn.disabled = false;
    }
  }

  /* ---------- Google Play testers ----------
   * Google Play wants 12 people testing for 14 days before a new developer's app opens to
   * everyone. While the owner is looking for them (a switch in admin.html), signed-in
   * Android users get a card on the home screen: yes -> their Gmail address goes to the
   * owner, who adds it to the testers' group -> the card comes back with the install link.
   * "Not now" brings it back once, a few days later, and never again; a row in the profile
   * stays for whoever changes their mind. Neither is shown on a phone where the Play
   * version was already opened (it shares Chrome's storage).
   */
  const TESTER_KEY = "shoppingList.tester.v1"; // { playApp, asks, askedAt, links, linkAt }
  const PLAY_APP_REFERRER = "android-app://io.github.eliya697.shopping";
  const PLAY_TEST_URL = "https://play.google.com/apps/testing/io.github.eliya697.shopping";
  const TESTER_ASK_AGAIN_MS = 4 * 24 * 60 * 60 * 1000;
  const TESTER_LINK_AGAIN_MS = 20 * 60 * 60 * 1000;
  const testerMemory = () => readJSON(TESTER_KEY, null) || {};
  const rememberTester = (changes) => writeJSON(TESTER_KEY, { ...testerMemory(), ...changes });
  const TESTER_CHECK_MS = 5 * 60 * 1000;
  const PLAY_OPEN_EVERY_MS = 60 * 60 * 1000;
  let testerCardMode = null; // "ask" | "link"
  let testerInfo = null; // { open, state: "none" | "waiting" | "added", email? }
  let testerCheckedAt = 0;

  const inPlayApp = document.referrer.replace(/\/$/, "") === PLAY_APP_REFERRER;
  let playOpenSentAt = 0;

  /* Running as the version installed from Google Play: tell the server, so the owner sees which volunteers installed it. */
  async function notePlayApp() {
    if (!inPlayApp) return;
    rememberTester({ playApp: true });
    if (!account || !BACKEND_URL || Date.now() - playOpenSentAt < PLAY_OPEN_EVERY_MS) return;
    playOpenSentAt = Date.now();
    try {
      const res = await backendFetch("/api/testers/opened", { method: "POST", headers: { Authorization: "Bearer " + account.token } }, () => {});
      if (!res.ok) playOpenSentAt = 0;
    } catch (e) {
      playOpenSentAt = 0; // offline: when it's opened again
    }
  }

  async function maybeInviteTester() {
    if (!account || !BACKEND_URL || Native.isApp || !/Android/i.test(navigator.userAgent)) return;
    const seen = testerMemory();
    if (seen.playApp) return;
    testerCheckedAt = Date.now();
    const token = account.token;
    let res;
    try {
      res = await backendFetch("/api/testers", { headers: { Authorization: "Bearer " + token } }, () => {});
    } catch (e) {
      return; // offline: next time
    }
    if (!res.ok || !account || account.token !== token) return;
    testerInfo = res.body;
    renderTesterRow();
    if (res.body.state === "added") {
      if ((seen.links || 0) >= 8 || Date.now() - (seen.linkAt || 0) < TESTER_LINK_AGAIN_MS) return;
      showTesterCard("link", res.body.email);
    } else if (res.body.state === "none" && res.body.open) {
      if ((seen.asks || 0) >= 2 || Date.now() - (seen.askedAt || 0) < TESTER_ASK_AGAIN_MS) return;
      showTesterCard("ask");
    }
  }

  /* An installed app can stay in memory for days: look again when it comes back to the front. */
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") notePlayApp();
    if (document.visibilityState === "visible" && testerCheckedAt && Date.now() - testerCheckedAt > TESTER_CHECK_MS) maybeInviteTester();
  });

  function renderTesterRow() {
    const state = testerInfo ? testerInfo.state : "none";
    $.testerRow.classList.toggle("hidden", !testerInfo || (state === "none" && !testerInfo.open));
    $.testerRowTitle.textContent = { added: "התקנה מ-Google Play", waiting: "נרשמתם לבדיקה ב-Google Play ✓" }[state] || "הצטרפות לבדיקה ב-Google Play";
    $.testerRowSub.textContent = {
      added: `אפשר להתקין עם ${testerInfo && testerInfo.email}`,
      waiting: `נוסיף את ${testerInfo && testerInfo.email}. לחצו לתיקון הכתובת`,
    }[state] || "עוזרים לנו להגיע לחנות";
  }

  function openTesterRow() {
    if (testerInfo && testerInfo.state === "added") openExternalUrl(PLAY_TEST_URL);
    else openTesterForm();
  }

  function showTesterCard(mode, email) {
    testerCardMode = mode;
    const link = mode === "link";
    $.testerIcon.textContent = link ? "🎉" : "🚀";
    $.testerTitle.textContent = link ? "אפשר להתקין מ-Google Play!" : "עוזרים לנו להגיע ל-Google Play?";
    $.testerText.textContent = link
      ? `פותחים עם ${email}, מאשרים את ההצטרפות ומתקינים. חשוב להשאיר מותקן 14 יום.`
      : "מחפשים בודקים: מתקינים את האפליקציה מחנות Google Play ומשתמשים בה כרגיל 14 יום. בחינם.";
    $.testerYesBtn.textContent = link ? "להתקנה" : "אני רוצה לעזור";
    $.testerNoBtn.textContent = link ? "אחר כך" : "לא עכשיו";
    $.testerCard.classList.remove("hidden");
  }

  /* The card was answered: it stays away for now (and for good after the second "not now"). */
  function hideTesterCard() {
    const seen = testerMemory();
    if (testerCardMode === "link") rememberTester({ links: (seen.links || 0) + 1, linkAt: Date.now() });
    else if (testerCardMode === "ask") rememberTester({ asks: (seen.asks || 0) + 1, askedAt: Date.now() });
    testerCardMode = null;
    $.testerCard.classList.add("hidden");
  }

  function setTesterStatus(text, isError) {
    $.testerStatus.textContent = text;
    $.testerStatus.classList.toggle("hidden", !text);
    $.testerStatus.classList.toggle("error", !!isError);
  }

  function acceptTesterCard() {
    if (testerCardMode === "link") {
      openExternalUrl(PLAY_TEST_URL);
      hideTesterCard();
      return;
    }
    openTesterForm();
  }

  function openTesterForm() {
    $.testerEmailInput.value = (testerInfo && testerInfo.email) || (account && (account.email || account.loginEmail)) || "";
    setTesterStatus("");
    openSheet($.testerOverlay);
    if (!$.testerEmailInput.value) setTimeout(() => $.testerEmailInput.focus(), 60);
  }

  async function sendTester() {
    if (!account) return;
    const email = $.testerEmailInput.value.trim();
    if (!EMAIL_RE.test(email)) return setTesterStatus("הזינו כתובת Gmail תקינה", true);
    $.testerSendBtn.disabled = true;
    setTesterStatus("שולחים…");
    try {
      const res = await backendFetch("/api/testers", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + account.token },
        body: JSON.stringify({ email }),
      }, (text) => setTesterStatus(text));
      if (!res.ok) {
        setTesterStatus(res.body.code === "TESTERS_CLOSED" ? "תודה! כבר יש לנו מספיק בודקים."
          : res.body.code === "INVALID_EMAIL" ? "הזינו כתובת Gmail תקינה" : authErrorText(res), true);
        return;
      }
      closeSheet($.testerOverlay);
      testerInfo = { ...testerInfo, state: res.body.state, email };
      renderTesterRow();
      testerCardMode = null; // said yes: nothing to count
      $.testerCard.classList.add("hidden");
      toast({ text: "תודה! נוסיף אתכם, וכפתור ההתקנה יופיע כאן במסך הבית.", icon: "🙏", ms: 6000 });
    } catch (e) {
      setTesterStatus(unreachableText(e), true);
    } finally {
      $.testerSendBtn.disabled = false;
    }
  }

  /* ---------- Delete the account (shared lists pass to another member) ---------- */
  function deleteOwnAccount() {
    if (!account) return;
    showConfirm("למחוק את החשבון לצמיתות? רשימות שאתם משתפים עם אחרים יעברו לחבר אחר ברשימה, ורשימות שרק שלכם יימחקו מהשרת. אי אפשר לבטל את זה.", async () => {
      const client = sync;
      if (client) client.stop(); // the server drops this device's socket; don't reconnect into an auth error
      try {
        const res = await backendFetch("/api/auth/account", {
          method: "DELETE",
          headers: { "Content-Type": "application/json", Authorization: "Bearer " + account.token },
          body: JSON.stringify({ confirm: true }),
        }, () => {});
        if (!res.ok) throw new Error(res.body.error || "delete failed");
        unsubscribePush(null); // the server already forgot this device's subscriptions
        dropAccount();
        GoogleAuth.signedOut();
        toast({ text: "החשבון נמחק. הפריטים שעל המסך נשארו במכשיר.", icon: "🗑️", ms: 4500 });
      } catch (e) {
        if (client && sync === client) client.start();
        showToast("מחיקת החשבון נכשלה. בדקו את החיבור ונסו שוב.", 4000);
      }
    });
  }

  /* ---------- Test notification (to this account's own devices) ---------- */
  async function sendTestNotification() {
    if (!account) return;
    $.notifyTestBtn.disabled = true;
    try {
      pushSyncedFor = null; // re-send this device's subscription first, in case the server lost it
      await subscribePush().catch(() => false);
      const res = await backendFetch("/api/push/test", { method: "POST", headers: { Authorization: "Bearer " + account.token } }, () => {});
      if (res.ok) toast({ text: NativePush ? "נשלחה התראת בדיקה…" : "נשלחה התראת בדיקה — היא אמורה להופיע בעוד כמה שניות", icon: "📨", ms: 4000 });
      else if (res.status === 501) showToast("ההתראות עדיין לא מוגדרות בשרת", 3500);
      else if (res.status === 429) showToast("אפשר לשלוח בדיקה נוספת בעוד דקה", 3000);
      else showToast("השרת לא מצא את המכשיר הזה. כבו והדליקו את ההתראות ונסו שוב.", 4500);
    } catch (e) {
      showToast("השרת לא הגיב. נסו שוב בעוד רגע.", 3500);
    } finally {
      $.notifyTestBtn.disabled = false;
    }
  }

  function updateSaveNameBtn() {
    const typed = $.usernameInput.value.trim();
    $.saveUsernameBtn.classList.toggle("hidden", !account || !typed || typed === account.username);
  }

  /* ---------- Navigation ----------
   * Home (dashboard), AI Chef, Lists and Profile sit on the floating dock. The shopping view
   * is a full-screen mode entered from the dashboard: no dock, just the list and the
   * add bar. It gets its own history entry, so the phone's back gesture (and the
   * Android back button) returns to the dashboard instead of leaving the app.
   */
  const tabPanels = document.querySelectorAll(".tab-panel");
  const navButtons = Array.from($.bottomNav.querySelectorAll(".nav-btn"));
  const tabOrder = ["home", "lists", "ai", "manage", "profile"];
  const dockOrder = navButtons.map((b) => b.dataset.tab);
  const navIndicator = $.bottomNav.querySelector(".nav-indicator");
  const LAST_VIEW_TTL_MS = 30 * 60 * 1000;
  const inShopHistory = () => !!(history.state && history.state.view === "lists");

  function openShop() {
    if (activeTab === "lists") return;
    if (!inShopHistory()) history.pushState({ view: "lists" }, "");
    switchTab("lists");
  }

  function leaveShop() {
    if (inShopHistory()) history.back(); // popstate does the switch
    else switchTab("home");
  }

  // Phone locked or app backgrounded mid-trip: remember where we were (see boot()).
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") writeJSON(STORAGE_KEYS.lastView, { view: activeTab, at: Date.now() });
  });

  window.addEventListener("popstate", () => {
    if (inShopHistory()) switchTab("lists");
    else if (activeTab === "lists") switchTab("home");
  });

  /* ---------- Keyboard (desktop) ----------
   * Esc closes the top sheet, or leaves the shopping view; "/" jumps to the add-item field.
   */
  document.addEventListener("keydown", (e) => {
    if (e.defaultPrevented || e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
    const typing = !!(e.target.closest && e.target.closest("input, textarea, select, [contenteditable='true']"));
    const sheets = [...document.querySelectorAll(".modal-overlay:not(.hidden)")];
    if (e.key === "Escape") {
      if (isOpen($.confirmOverlay)) {
        e.preventDefault();
        hideConfirm();
      } else if (sheets.length) {
        e.preventDefault();
        // Every sheet closes on a click on its backdrop (wireSheet): reuse that, onClose hooks included.
        sheets[sheets.length - 1].dispatchEvent(new MouseEvent("click"));
      } else if (typing) {
        e.target.blur();
      } else if (activeTab === "lists") {
        e.preventDefault();
        leaveShop();
      }
      return;
    }
    if (e.key === "/" && !typing && !sheets.length) {
      e.preventDefault();
      openShop();
      $.newItemInput.focus();
    }
  });

  function switchTab(tab) {
    if (tab === activeTab) {
      window.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }
    // Slide in from the side of the tab we're moving toward (RTL: later tabs are to the left).
    const forward = tabOrder.indexOf(tab) > tabOrder.indexOf(activeTab);
    if (activeTab === "lists" && document.activeElement === $.newItemInput) $.newItemInput.blur();
    activeTab = tab;
    document.body.dataset.tab = tab;
    let shown = null;
    tabPanels.forEach((panel) => {
      const on = panel.dataset.tab === tab;
      panel.classList.toggle("hidden", !on);
      if (on) shown = panel;
    });
    navButtons.forEach((b) => {
      const on = b.dataset.tab === tab;
      b.classList.toggle("active", on);
      if (on) b.setAttribute("aria-current", "page");
      else b.removeAttribute("aria-current");
    });
    if (dockOrder.includes(tab)) navIndicator.style.setProperty("--i", dockOrder.indexOf(tab));
    window.scrollTo(0, 0);

    // Fill the new view before its first frame, so the entrance never waits on rendering.
    if (tab === "home") renderHome();
    if (tab === "lists") render();
    if (tab === "ai") AIChat.onShow();
    if (tab === "manage") renderManage();
    if (tab === "profile") renderProfile();

    // A short, compositor-only entrance (opacity + transform). Web Animations: no forced
    // reflow to restart a CSS animation, and nothing is left on the element afterwards.
    if (shown && shown.animate && !reduceMotion) {
      shown.animate(
        [{ opacity: 0, transform: `translateX(${forward ? -12 : 12}px)` }, { opacity: 1, transform: "none" }],
        { duration: 140, easing: "cubic-bezier(0.22, 1, 0.36, 1)" }
      );
    }
    haptic([8]);
    writeJSON(STORAGE_KEYS.lastView, { view: tab, at: Date.now() });
  }
  navButtons.forEach((b) => b.addEventListener("click", () => {
    // The dock is hidden in the shopping view, but keep its history entry consistent anyway.
    if (activeTab === "lists" && inShopHistory()) history.replaceState(null, "");
    switchTab(b.dataset.tab);
  }));

  /* ---------- Home dashboard ---------- */
  const CHEF_PROMPTS = ["מה לבשל הערב? 🍝", "ארוחת שבת לשישה 🕯️", "מה לקנות בתקציב נמוך 💰"];

  function greeting() {
    const h = new Date().getHours();
    const part = h < 5 ? "לילה טוב" : h < 12 ? "בוקר טוב" : h < 17 ? "צהריים טובים" : h < 21 ? "ערב טוב" : "לילה טוב";
    const name = account && account.username && account.username !== GUEST_NAME ? `, ${account.username}` : "";
    return `${part}${name} 👋`;
  }

  function initials(name) {
    return (String(name || "").trim()[0] || "?").toUpperCase();
  }

  /* The Google profile picture when there is one, else the initial. Touches the DOM only on change. */
  function paintAvatar(node, fallback) {
    const url = (account && account.avatarUrl) || "";
    if (url && node.dataset.src === url) return;
    if (!url) {
      if (node.dataset.src || node.textContent !== fallback) node.textContent = fallback;
      delete node.dataset.src;
      return;
    }
    const img = document.createElement("img");
    img.alt = "";
    img.decoding = "async";
    img.referrerPolicy = "no-referrer"; // Google's image host refuses some referrers
    img.onerror = () => {
      node.textContent = fallback;
      node.dataset.src = url; // don't retry a broken picture on every render
    };
    img.src = url;
    node.textContent = "";
    node.appendChild(img);
    node.dataset.src = url;
  }

  function renderHome() {
    $.homeHello.textContent = greeting();
    paintAvatar($.homeAvatarBtn, account ? initials(account.username) : "🧑");

    // Active list hero
    $.homeListName.textContent = "🛒 " + (account ? activeListName() : "רשימת קניות");
    $.homeListChev.classList.toggle("hidden", !account);
    const total = items.length;
    const remaining = items.filter((i) => !i.bought).length;
    const pct = total ? Math.round(((total - remaining) / total) * 100) : 0;
    $.homeRingFill.style.strokeDasharray = `${pct} 100`;
    // An empty list has no progress to show: a cart, not "0%" (and no dot on the ring).
    $.homeRingText.textContent = total ? `${pct}%` : "🛒";
    $.homeRingFill.style.visibility = total ? "" : "hidden";
    if (!total) {
      $.homeRemaining.textContent = "הרשימה ריקה";
      $.homeProgressSub.textContent = "הוסיפו פריטים — בהקלדה, בקול או מה-AI Chef";
      $.startShoppingText.textContent = "פתיחת הרשימה";
    } else if (!remaining) {
      $.homeRemaining.textContent = "הכל נקנה! 🎉";
      $.homeProgressSub.textContent = `${total} פריטים סומנו`;
      $.startShoppingText.textContent = "לרשימת הקניות";
    } else {
      $.homeRemaining.textContent = `${remaining} פריטים לקנייה`;
      $.homeProgressSub.textContent = total - remaining ? `${total - remaining} מתוך ${total} כבר בעגלה` : `${total} פריטים ברשימה`;
      $.startShoppingText.textContent = total - remaining ? "המשך לקנות" : "התחילו לקנות";
    }
    $.homePreview.innerHTML = "";
    const open = items.filter((i) => !i.bought);
    open.slice(0, 5).forEach((i) => {
      const chip = document.createElement("span");
      chip.className = "preview-chip";
      chip.textContent = `${Categories.emojiFor(i.name, i.category)} ${i.name}`;
      $.homePreview.appendChild(chip);
    });
    if (open.length > 5) {
      const more = document.createElement("span");
      more.className = "preview-chip more";
      more.textContent = `+${open.length - 5}`;
      $.homePreview.appendChild(more);
    }
    $.homePreview.classList.toggle("hidden", !open.length);

    // Family sharing: the full card on wider screens, a header badge on a phone
    const members = account && listInfo ? listInfo.members : [];
    fillMemberStack($.memberStack, members, 4);
    fillMemberStack($.badgeStack, members, 3);
    const shared = members.length > 1;
    $.familyBadge.classList.toggle("hidden", !BACKEND_URL);
    $.familyBadge.classList.toggle("shared", shared);
    // One short word next to the faces: the header has no room for "Dana's list" (the full text is in the label).
    $.familyBadgeText.textContent = shared ? "משותפת" : "הזמנה";
    $.familyBadge.setAttribute("aria-label", shared ? `משפחה ושיתוף: ${sharingText()}` : "הזמנת בני הבית לרשימה");
    $.familyText.textContent = !BACKEND_URL
      ? "שיתוף זמין כשהאפליקציה מחוברת לשרת"
      : !account
        ? "צרו חשבון (חינם) ושתפו את הרשימה עם בני הבית"
        : members.length > 1
          ? `${sharingText()} · ${members.filter((m) => m.userId !== account.userId).map((m) => m.username).slice(0, 3).join(", ")}`
          : "רק את/ה ברשימה — הזמינו את בני הבית";
    $.homeInviteBtn.classList.toggle("hidden", !BACKEND_URL);
    $.homeMembersBtn.classList.toggle("hidden", !account);

    // Every list, one tap into shopping
    const showLists = !!account && lists.length > 1;
    $.homeListsSection.classList.toggle("hidden", !showLists);
    $.homeNewListBtn.classList.toggle("hidden", !account);
    if (showLists) fillListRows($.homeLists);
  }

  /* Up to `max` member initials (me in green), then "+N". */
  function fillMemberStack(node, members, max) {
    node.innerHTML = "";
    members.slice(0, max).forEach((m) => {
      const a = document.createElement("span");
      a.className = "member-dot" + (m.userId === (account && account.userId) ? " me" : "");
      a.textContent = initials(m.username);
      a.title = m.username;
      node.appendChild(a);
    });
    if (members.length > max) {
      const more = document.createElement("span");
      more.className = "member-dot more";
      more.textContent = `+${members.length - max}`;
      node.appendChild(more);
    }
  }

  /* One row per list; a tap makes it active and opens the shopping view. */
  function fillListRows(container, { removable = false } = {}) {
    const remaining = items.filter((i) => !i.bought).length;
    container.innerHTML = "";
    const withRemove = removable && lists.length > 1;
    lists.forEach((l) => {
      const isActive = l.listId === activeListId;
      const left = isActive ? remaining : l.remaining || 0;
      const row = document.createElement("button");
      row.className = "row row-btn" + (isActive ? " active" : "");
      const icon = document.createElement("span");
      icon.className = "row-icon";
      icon.textContent = l.memberCount > 1 ? "👥" : "📋";
      const main = document.createElement("div");
      main.className = "row-main";
      const title = document.createElement("div");
      title.className = "row-title";
      title.textContent = listDisplayName(isActive ? { ...l, name: (listInfo && listInfo.name) || l.name } : l);
      const sub = document.createElement("div");
      sub.className = "row-sub";
      sub.textContent = left ? `${left} לקנייה` : "אין פריטים פתוחים";
      main.append(title, sub);
      const chev = document.createElement("span");
      chev.className = "row-chev";
      chev.textContent = "‹";
      row.append(icon, main, chev);
      row.addEventListener("click", () => {
        switchList(l.listId);
        openShop();
      });
      if (!withRemove) {
        container.appendChild(row);
        return;
      }
      const wrap = document.createElement("div");
      wrap.className = "row-wrap";
      wrap.append(row, removeListButton(l));
      container.appendChild(wrap);
    });
  }

  /* 🗑️ beside a list: delete it if it's yours, leave it if it's someone else's. */
  function removeListButton(l) {
    const mine = l.ownerId === account.userId;
    const btn = document.createElement("button");
    btn.className = "list-remove";
    btn.textContent = "🗑️";
    btn.setAttribute("aria-label", `${mine ? "מחיקת" : "עזיבת"} הרשימה ${listDisplayName(l)}`);
    btn.addEventListener("click", () => removeList(l.listId));
    return btn;
  }

  function removeList(listId) {
    const meta = lists.find((l) => l.listId === listId);
    if (!meta) return;
    if (lists.length <= 1) {
      showToast("זו הרשימה היחידה שלך. אפשר לאפס אותה מתפריט ⋮ ברשימה.", 3500);
      return;
    }
    const info = listId === activeListId ? listInfo : null;
    const name = info ? activeListName() : listDisplayName(meta);
    const mine = ((info && info.ownerId) || meta.ownerId) === account.userId;
    const memberCount = info ? info.members.length : meta.memberCount || 1;
    const message = mine
      ? `למחוק את הרשימה "${name}" לצמיתות?${memberCount > 1 ? " היא תימחק גם אצל כל המשתתפים." : ""}`
      : `לעזוב את הרשימה "${name}"? היא תמשיך אצל ${meta.ownerName || "הבעלים"}, אבל לא תופיע אצלך יותר.`;
    showConfirm(message, async () => {
      const res = mine
        ? await sync.request("list:delete", { listId })
        : await sync.request("list:remove_member", { listId, userId: account.userId });
      if (!res.ok) {
        if (/only list/.test(res.error || "")) showToast("זו הרשימה היחידה שלך — צרו רשימה אחרת קודם");
        else needsConnection(res);
        return;
      }
      if (isOpen($.accountOverlay)) closeSheet($.accountOverlay);
      forgetList(listId);
      // The server's "list:removed" may have switched away already.
      if (listId === activeListId) switchList(ownListId());
      else renderAccountUI();
      showToast(mine ? "הרשימה נמחקה" : "עזבת את הרשימה");
    });
  }

  /* ---------- Lists & management tab ---------- */
  function renderManage() {
    if (account && lists.length) {
      fillListRows($.manageLists, { removable: true });
    } else {
      // Guest (or no lists synced yet): the one local list.
      const remaining = items.filter((i) => !i.bought).length;
      $.manageLists.innerHTML = "";
      const row = document.createElement("button");
      row.className = "row row-btn active";
      row.innerHTML = '<span class="row-icon">📋</span><div class="row-main"><div class="row-title"></div><div class="row-sub"></div></div><span class="row-chev">‹</span>';
      row.querySelector(".row-title").textContent = account ? activeListName() : "רשימת קניות";
      row.querySelector(".row-sub").textContent = remaining ? `${remaining} לקנייה` : "אין פריטים פתוחים";
      row.addEventListener("click", openShop);
      $.manageLists.appendChild(row);
    }
    $.manageNewListBtn.classList.toggle("hidden", !BACKEND_URL);
    $.manageInviteBtn.classList.toggle("hidden", !BACKEND_URL);
    $.manageInviteSub.textContent = account && listInfo && listInfo.members.length > 1
      ? sharingText()
      : "קישור שמצרף את בני הבית מיד";
  }

  /* Several lists need an account (they live on the server). */
  function openNewList() {
    if (!account) {
      openWelcome("כדי ליצור כמה רשימות או להצטרף לרשימה של מישהו אחר צריך חשבון (חינם). הפריטים שכבר ברשימה יישמרו.");
      return;
    }
    openListsSheet();
    setTimeout(() => $.newListInput.focus(), 50);
  }

  CHEF_PROMPTS.forEach((prompt) => {
    const chip = document.createElement("button");
    chip.className = "chip ai-chip";
    chip.textContent = prompt;
    chip.addEventListener("click", () => {
      if (!account) {
        openWelcome("צרו חשבון כדי להשתמש ב-AI Chef. הפריטים שכבר ברשימה יישמרו.");
        return;
      }
      switchTab("ai");
      AIChat.ask(prompt);
    });
    $.chefPrompts.appendChild(chip);
  });

  /* ---------- Lists sheet ---------- */
  function renderListsSheet() {
    $.listsList.innerHTML = "";
    lists.forEach((l) => {
      const isActive = l.listId === activeListId;
      const remaining = isActive ? items.filter((i) => !i.bought).length : l.remaining || 0;
      const btn = document.createElement("button");
      btn.className = "acc-row" + (isActive ? " active" : "");
      const main = document.createElement("div");
      main.className = "acc-row-main";
      const title = document.createElement("div");
      title.className = "acc-row-title";
      title.textContent = listDisplayName(isActive ? { ...l, name: (listInfo && listInfo.name) || l.name } : l);
      const sub = document.createElement("div");
      sub.className = "acc-row-sub";
      const who = l.ownerId === account.userId
        ? (l.memberCount > 1 ? `משותפת עם ${l.memberCount - 1}` : "רק את/ה")
        : `של ${l.ownerName}`;
      sub.textContent = `${who} · ${remaining ? `${remaining} לקנייה` : "אין פריטים פתוחים"}`;
      main.appendChild(title);
      main.appendChild(sub);
      btn.appendChild(main);
      if (isActive) {
        const tag = document.createElement("span");
        tag.className = "acc-tag";
        tag.textContent = "פעילה";
        btn.appendChild(tag);
      }
      btn.addEventListener("click", () => {
        switchList(l.listId);
        closeSheet($.listsOverlay);
        if (activeTab === "home") openShop();
      });
      if (lists.length <= 1) {
        $.listsList.appendChild(btn);
        return;
      }
      const wrap = document.createElement("div");
      wrap.className = "acc-row-wrap";
      wrap.append(btn, removeListButton(l));
      $.listsList.appendChild(wrap);
    });
  }

  function openListsSheet() {
    renderListsSheet();
    openSheet($.listsOverlay);
  }

  LIST_NAME_SUGGESTIONS.forEach((name) => {
    const chip = document.createElement("button");
    chip.className = "suggestion-chip";
    chip.textContent = name;
    chip.addEventListener("click", () => { $.newListInput.value = name; createList(); });
    $.listNameSuggestions.appendChild(chip);
  });

  async function createList() {
    const name = $.newListInput.value.trim();
    if (!name) {
      showToast("תנו שם לרשימה");
      return;
    }
    $.createListBtn.disabled = true;
    const res = await sync.request("list:create", { listId: uid(), name });
    $.createListBtn.disabled = false;
    if (!res.ok) return needsConnection(res);
    const list = res.list;
    if (!lists.some((l) => l.listId === list.listId)) {
      lists.push({ listId: list.listId, ownerId: list.ownerId, ownerName: account.username, name: list.name, memberCount: 1, remaining: 0 });
      saveLists();
    }
    $.newListInput.value = "";
    closeSheet($.listsOverlay);
    switchList(list.listId);
    showToast(`הרשימה "${list.name}" נוצרה`);
  }

  /* "ABCD2345", "abcd-2345" or a whole invite link -> the code. */
  function extractInviteCode(input) {
    const text = String(input || "").trim();
    const fromUrl = /[?&](?:code|join)=([A-Za-z0-9-]+)/.exec(text);
    return fromUrl ? fromUrl[1] : text;
  }

  /* Resolves true when joined, false on a real refusal, "retry" when the connection or server failed. */
  async function joinByCode(code) {
    const clean = extractInviteCode(code);
    if (!clean) {
      showToast("הזינו קוד הזמנה");
      return false;
    }
    const res = await sync.request("list:join_by_code", { code: clean });
    if (!res.ok) {
      if (res.error === "invalid code") showToast("קוד ההזמנה לא תקין או שפג תוקפו", 3000);
      else if (res.error === "too many attempts, try again later") showToast("יותר מדי ניסיונות, נסו שוב מאוחר יותר", 3000);
      else needsConnection(res);
      return res.retryable || res.error === "offline" || res.error === "timeout" ? "retry" : false;
    }
    closeSheet($.listsOverlay);
    $.joinCodeInput.value = "";
    switchList(res.listId);
    showToast(res.already ? "כבר חברים ברשימה הזו" : `הצטרפת לרשימה "${activeListName()}" 🎉`, 3000);
    suggestRename();
    suggestNotifications(1200);
    return true;
  }

  /* ---------- "צור רשימה ביחד": one button, native share ----------
   * The invite code is fetched ahead of time (prefetchInviteCode) so that the tap
   * can open the share sheet immediately: browsers only allow navigator.share()
   * shortly after a user gesture.
   */
  const inviteCodes = new Map(); // listId -> code
  const invitePrefetched = new Set(); // lists we already tried to prefetch a code for
  let invitePending = null; // in-flight request promise

  // The app's folder URL ("…/shopping/"). Inside the Android app the page lives on
  // https://localhost, so links point at the public web app instead.
  const appBaseUrl = () => (Native.isApp && PUBLIC_URL ? PUBLIC_URL : location.origin + location.pathname.replace(/[^/]*$/, ""));
  // Deep link: join/index.html (and the service worker) forward it to ?join=CODE, which joins automatically.
  const inviteLink = (code) => `${appBaseUrl()}join/?code=${encodeURIComponent(code)}`;
  const inviteText = () => `בואו נעשה קניות ביחד! הצטרפו לרשימה "${activeListName()}" 🛒`;

  async function loadInviteCode(regenerate = false) {
    if (!sync || !activeListId) return null;
    const listId = activeListId;
    const res = await sync.request("list:share_code", { listId, regenerate });
    if (!res.ok) {
      if (regenerate) needsConnection(res);
      return null;
    }
    inviteCodes.set(listId, res.code);
    if (regenerate) showToast("נוצר קישור חדש — הקישור הקודם כבר לא עובד");
    return res.code;
  }

  function prefetchInviteCode() {
    if (invitePending || !sync || !activeListId) return invitePending;
    invitePending = loadInviteCode().finally(() => { invitePending = null; });
    return invitePending;
  }

  function openShareFallback(url, text, title, note) {
    const message = `${text}
${url}`;
    $.shareFallbackTitle.textContent = title;
    $.shareFallbackText.textContent = note;
    $.shareWhatsappLink.href = `whatsapp://send?text=${encodeURIComponent(message)}`;
    // "sms:?&body=" works on both Android and iOS.
    $.shareSmsLink.href = `sms:?&body=${encodeURIComponent(message)}`;
    openSheet($.shareFallbackOverlay);
  }

  // The phone's share sheet (the native one in the Android app), else WhatsApp/SMS buttons.
  async function shareLink(share) {
    const { url, title, text, sheetTitle, sheetNote, readyText } = share;
    const nativeShare = Native.isApp && Native.plugin("Share"); // the Android app's system share sheet
    try {
      if (nativeShare) {
        await nativeShare.share({ title, text, url, dialogTitle: sheetTitle });
        return;
      }
      if (navigator.share) {
        await navigator.share({ title, text, url });
        return;
      }
    } catch (e) {
      const msg = String((e && (e.name + " " + e.message)) || "");
      if (/AbortError|cancel/i.test(msg)) return; // the user closed the share sheet
      if (/NotAllowedError/i.test(msg)) {
        // The gesture expired while the link loaded: one more tap shares instantly.
        showToast(readyText, 6000, { label: "שיתוף", fn: () => shareLink(share) });
        return;
      }
    }
    openShareFallback(url, text, sheetTitle, sheetNote);
  }

  function shareInvite(url) {
    return shareLink({
      url,
      title: activeListName(),
      text: inviteText(),
      sheetTitle: "צור רשימה ביחד",
      sheetNote: "שלחו את קישור ההזמנה — מי שיפתח אותו יצטרף לרשימה מיד.",
      readyText: "קישור ההזמנה מוכן",
    });
  }

  // "שיתוף האפליקציה": install/ offers to install the app in one or two taps.
  function shareApp() {
    haptic([15]);
    shareLink({
      url: `${appBaseUrl()}install/`,
      title: "רשימת קניות",
      text: "הורידו את רשימת הקניות: רשימות משותפות בזמן אמת ועוזר AI לארוחות 🛒",
      sheetTitle: "שיתוף האפליקציה",
      sheetNote: "שלחו את הקישור — מי שיפתח אותו יוכל להתקין את האפליקציה בקלות.",
      readyText: "הקישור מוכן",
    });
  }

  async function makeListTogether() {
    if (!BACKEND_URL) return;
    if (!account) {
      openWelcome("כדי ליצור רשימה ביחד צריך חשבון (חינם). הפריטים שכבר ברשימה יישמרו ויסונכרנו לכולם.");
      return;
    }
    haptic([15]);
    let code = inviteCodes.get(activeListId);
    if (!code) {
      $.homeInviteBtn.classList.add("loading");
      if (syncStatus !== "online") showToast("מכינים קישור הזמנה…", 8000);
      code = await (prefetchInviteCode() || loadInviteCode());
      $.homeInviteBtn.classList.remove("loading");
      if (!code) {
        showToast("כדי ליצור קישור הזמנה צריך חיבור לשרת. נסו שוב בעוד רגע.", 3500);
        return;
      }
    }
    shareInvite(inviteLink(code));
  }

  function renderAccountModal() {
    if (!account) return;
    const own = isOwnList();
    $.accountTitle.textContent = activeListName();

    $.listSettingsSection.classList.toggle("hidden", !own);
    if (own && document.activeElement !== $.listNameInput) $.listNameInput.value = (listInfo && listInfo.name) || (activeListMeta() || {}).name || "";
    $.regenCodeBtn.classList.toggle("hidden", !own);
    $.deleteListSection.classList.toggle("hidden", !own);
    $.sharedWithMeSection.classList.toggle("hidden", own);
    if (!own) {
      const meta = activeListMeta();
      const ownerName = (meta && meta.ownerName) || (listInfo && memberName(listInfo.ownerId)) || "";
      $.sharedByText.textContent = `הרשימה שייכת ל${ownerName}. שינויים שתעשו יופיעו אצל כל המשתתפים.`;
      // The owner hasn't opened the app for a week (often: lost their account): a member can take over.
      const canClaim = !!(listInfo && listInfo.ownerInactive);
      $.claimOwnerCard.classList.toggle("hidden", !canClaim);
      if (canClaim) $.claimOwnerText.textContent = `${ownerName || "הבעלים"} לא נכנס/ה לאפליקציה כבר יותר משבוע. אפשר לקבל את הבעלות כדי לנהל את הרשימה: שם, קישור הזמנה ומשתתפים.`;
    }
    // The owner can leave a shared list: it passes to the member who joined first.
    const heir = own && listInfo ? listInfo.members.find((m) => m.userId !== account.userId) : null;
    $.ownerLeaveSection.classList.toggle("hidden", !heir);
    if (heir) $.ownerLeaveText.textContent = `אם תעזבו, הבעלות תעבור ל${heir.username} והרשימה תמשיך אצל שאר המשתתפים.`;

    // Members
    $.membersList.innerHTML = "";
    const members = listInfo ? listInfo.members : [];
    $.membersTitle.textContent = `משתתפים (${members.length || 1})`;
    members.forEach((m) => {
      const row = document.createElement("div");
      row.className = "acc-row";
      const main = document.createElement("div");
      main.className = "acc-row-main";
      const title = document.createElement("div");
      title.className = "acc-row-title";
      title.textContent = m.username + (m.userId === account.userId ? " (את/ה)" : "");
      main.appendChild(title);
      row.appendChild(main);
      if (listInfo && m.userId === listInfo.ownerId) {
        const tag = document.createElement("span");
        tag.className = "acc-tag";
        tag.textContent = "בעלים";
        row.appendChild(tag);
      } else if (own) {
        const crown = document.createElement("button");
        crown.className = "acc-make-owner";
        crown.textContent = "👑";
        crown.title = "העברת הבעלות";
        crown.setAttribute("aria-label", `העברת הבעלות ל${m.username}`);
        crown.addEventListener("click", () => {
          showConfirm(`להעביר את הבעלות על הרשימה ל${m.username}? אחרי זה רק ${m.username} יוכל/תוכל לשנות את שם הרשימה, להסיר משתתפים ולמחוק אותה.`, () => transferOwner(m.userId, m.username));
        });
        row.appendChild(crown);
        const rm = document.createElement("button");
        rm.className = "acc-remove";
        rm.textContent = "✕";
        rm.setAttribute("aria-label", `הסר את ${m.username}`);
        rm.addEventListener("click", () => {
          showConfirm(`להסיר את ${m.username} מהרשימה?`, () => removeMember(m.userId));
        });
        row.appendChild(rm);
      }
      $.membersList.appendChild(row);
    });
    if (!members.length) {
      const empty = document.createElement("div");
      empty.className = "templates-empty";
      empty.textContent = "הפרטים ייטענו כשהחיבור לשרת יתחדש";
      $.membersList.appendChild(empty);
    }
  }

  function openAccountModal() {
    renderAccountModal();
    openSheet($.accountOverlay);
  }

  async function saveListName() {
    const name = $.listNameInput.value.trim();
    if (!name) return;
    const res = await sync.request("list:rename", { listId: activeListId, name });
    if (!res.ok) return needsConnection(res);
    $.listNameInput.blur();
    showToast("שם הרשימה עודכן");
  }

  async function removeMember(userId) {
    const res = await sync.request("list:remove_member", { listId: activeListId, userId });
    if (!res.ok) needsConnection(res);
  }

  async function transferOwner(userId, username) {
    const res = await sync.request("list:transfer_owner", { listId: activeListId, userId });
    if (!res.ok) return needsConnection(res);
    toast({ text: `הבעלות על הרשימה עברה ל${username}`, icon: "👑", ms: 3500 });
  }

  async function claimListOwnership() {
    const res = await sync.request("list:claim_owner", { listId: activeListId });
    if (!res.ok) {
      if (res.error === "the owner is still active") showToast("הבעלים נכנס/ה לאפליקציה לאחרונה — בקשו להעביר אליכם את הבעלות", 4500);
      else needsConnection(res);
      return;
    }
    toast({ text: "עכשיו את/ה הבעלים של הרשימה", icon: "👑", ms: 3500 });
  }

  function leaveList() {
    const heir = isOwnList() && listInfo ? listInfo.members.find((m) => m.userId !== account.userId) : null;
    const message = heir
      ? `לעזוב את הרשימה? הבעלות תעבור ל${heir.username}, ולא תוכלו לראות אותה יותר.`
      : "לעזוב את הרשימה המשותפת? לא תוכלו לראות אותה יותר.";
    showConfirm(message, async () => {
      const listId = activeListId;
      const res = await sync.request("list:remove_member", { listId, userId: account.userId });
      if (!res.ok) {
        if (res.error === "cannot leave your only list") showToast("זו הרשימה היחידה שלך — צרו רשימה אחרת קודם");
        else needsConnection(res);
        return;
      }
      closeSheet($.accountOverlay);
      forgetList(listId);
      switchList(ownListId());
      showToast("עזבת את הרשימה");
    });
  }

  function deleteList() {
    removeList(activeListId);
  }

  async function saveUsername() {
    const username = $.usernameInput.value.trim();
    if (!username || username === account.username) return;
    const res = await sync.request("user:rename", { username });
    if (!res.ok) return needsConnection(res);
    applyUser(res.user);
    $.usernameInput.blur();
    showToast("השם עודכן");
  }

  /* Leave account mode, keeping what's on screen as the local list. */
  function dropAccount() {
    if (sync) {
      sync.stop();
      sync.clearQueue();
      sync = null;
    }
    lists.forEach((l) => LocalDB.remove(listCacheKey(l.listId)));
    [STORAGE_KEYS.account, STORAGE_KEYS.lists, STORAGE_KEYS.activeList, STORAGE_KEYS.adminSession].forEach(removeKey);
    AccountStore.save(null);
    account = null;
    lists = [];
    activeListId = null;
    listInfo = null;
    syncStatus = "offline";
    pendingCount = 0;
    testerCardMode = null;
    testerInfo = null;
    $.testerCard.classList.add("hidden");
    renderTesterRow();
    renderRole();
    saveItems(); // now writes to the local-only key
    render();
    renderAccountUI();
  }

  function logout() {
    const ways = account ? [account.googleLinked && '"המשך עם Google"', account.loginEmail && "האימייל והסיסמה"].filter(Boolean) : [];
    const message = ways.length
      ? `להתנתק מהחשבון במכשיר הזה? תוכלו לחזור בכל רגע עם ${ways.join(" או ")}. הרשימה הנוכחית תישאר במכשיר.`
      : "⚠️ לחשבון הזה אין עדיין דרך התחברות (Google או אימייל). אם תתנתקו, תוכלו לחזור רק עם קוד ממכשיר אחר שמחובר אליו — ואם זה המכשיר היחיד, החשבון והרשימות המשותפות יאבדו. כדאי קודם לשמור את החשבון בפרופיל. להתנתק בכל זאת?";
    showConfirm(message, () => {
      closeSheet($.accountOverlay);
      unsubscribePush(account && account.token);
      dropAccount();
      GoogleAuth.signedOut();
      showToast("התנתקת מהחשבון");
    });
  }

  /* ---------- Links: invites (?join=CODE) and device pairing (?pair=123456) ---------- */
  let pendingPair = null;

  function takeLinkParamsFromUrl() {
    const params = new URLSearchParams(location.search);
    const join = params.get("join") || params.get("code");
    const pair = params.get("pair");
    const list = params.get("list");
    if (!join && !pair && !list) return;
    ["join", "code", "pair", "list"].forEach((k) => params.delete(k));
    const rest = params.toString();
    history.replaceState(null, "", location.pathname + (rest ? "?" + rest : "") + location.hash);
    if (join && BACKEND_URL) writeJSON(STORAGE_KEYS.pendingJoin, join);
    if (pair && BACKEND_URL) pendingPair = pair.replace(/\D/g, "");
    if (list) pendingOpenList = list;
  }

  /* The invite code stays saved until the server answers: a timeout on a cold start retries on the next connect. */
  let pendingJoinBusy = false;
  async function processPendingJoin() {
    const code = readJSON(STORAGE_KEYS.pendingJoin, null);
    if (!code || !sync || syncStatus !== "online" || pendingJoinBusy) return;
    pendingJoinBusy = true;
    try {
      if ((await joinByCode(code)) !== "retry") removeKey(STORAGE_KEYS.pendingJoin);
    } finally {
      pendingJoinBusy = false;
    }
  }

  /*
   * Opened an invite link without an account: the sign-in page shows the invite, and
   * signing in (or "join as a guest") joins the list. A guest account has a name only
   * (it can be set later in Profile) and can be saved with Google or an email later.
   * The join itself runs as soon as the socket is online (processPendingJoin).
   */
  const GUEST_NAME = "אורח/ת";
  async function joinAsNewUser() {
    showToast("מצטרפים לרשימה המשותפת…", 60000);
    try {
      await createAccount(GUEST_NAME, (text) => showToast(text, 60000));
      showToast("כמעט שם — מצטרפים לרשימה…", 60000);
    } catch (e) {
      openWelcome("לא הצלחנו להתחבר לשרת. בדקו את החיבור ונסו שוב.", "main", { invite: true });
    }
  }

  /* After auto-joining as a guest, invite them to set a real name. */
  function suggestRename() {
    if (!account || account.username !== GUEST_NAME) return;
    setTimeout(() => showToast("הצטרפת לרשימה 🎉 איך לקרוא לך?", 8000, {
      label: "הגדרת שם",
      fn: () => {
        switchTab("profile");
        $.usernameInput.focus();
        $.usernameInput.select();
      },
    }), 3200);
  }

  /* ---------- Real-time wiring ---------- */
  function startSync() {
    const client = new window.SyncClient({ url: BACKEND_URL, token: account.token });
    sync = client;
    pendingCount = client.pendingCount;
    let wakeToastShown = false;

    // Socket events about the active list: apply and persist now, render once per frame.
    const forActive = (fn) => (data) => {
      if (!data || data.listId !== activeListId) return;
      fn(data);
      saveItems();
      scheduleRender();
    };

    client.on("status", (status) => {
      syncStatus = status;
      renderAccountUI();
      if (status === "waking" && !wakeToastShown && showsConnection()) {
        wakeToastShown = true;
        showToast("השרת מתעורר… הרשימה זמינה ותסתנכרן בעוד רגע", 3500);
      }
      if (status === "online") processPendingJoin();
    });

    client.on("queue", (count) => {
      pendingCount = count;
      renderConnPill();
    });

    client.on("session", ({ user, account: info, lists: serverLists }) => {
      applyUser(user);
      applyAccountInfo(info);
      applyLists(serverLists);
      // A tapped notification for a list this device didn't know yet (e.g. just shared): one try, now.
      if (pendingOpenList && lists.some((l) => l.listId === pendingOpenList)) openListFromNotification(pendingOpenList);
      pendingOpenList = null;
      syncPushSubscription();
    });

    client.on("lists:updated", ({ lists: serverLists }) => applyLists(serverLists));

    client.on("list:state", ({ list, items: serverItems }) => {
      if (!list || list.listId !== activeListId || !Array.isArray(serverItems)) return;
      const before = items;
      listInfo = list;
      items = serverItems.map(fromServerItem);
      // Re-apply local changes the server hasn't confirmed yet.
      client.pendingFor(activeListId).forEach((entry) => entry.op && applyOp(entry.op));
      saveItems();
      render();
      renderAccountUI();
      if (!items.length && before.length) offerRestore(list.listId, before);
    });

    client.on("list:members", ({ listId, members, ownerId, name, ownerInactive }) => {
      const meta = lists.find((l) => l.listId === listId);
      if (meta) {
        meta.memberCount = members.length;
        meta.name = name;
        saveLists();
      }
      if (listId !== activeListId) return;
      listInfo = { listId, ownerId, name, members, ownerInactive: !!ownerInactive };
      saveItems();
      render();
      renderAccountUI();
    });

    // Someone changed one of my OTHER lists (the list on screen shows each change itself).
    client.on("list:activity", ({ listId, body } = {}) => {
      if (!body || listId === activeListId) return;
      const meta = lists.find((l) => l.listId === listId);
      if (!meta) return;
      toast({
        key: "activity:" + listId,
        text: `${listDisplayName(meta)}: ${body}`,
        icon: "🛒",
        ms: 6000,
        remote: true,
        action: { label: "פתיחה", fn: () => { switchList(listId); openShop(); } },
      });
    });

    // A list became mine: its owner handed it over, or left it.
    client.on("list:owner_changed", ({ listId, reason, from } = {}) => {
      const meta = lists.find((l) => l.listId === listId);
      const name = (meta && meta.name) || "הרשימה המשותפת"; // not "X's list": X may be the previous owner
      toast({
        key: "owner:" + listId,
        icon: "👑",
        ms: 6000,
        text: reason === "transferred" ? `${from || "הבעלים"} העביר/ה אליך את הבעלות על "${name}"` : `עכשיו את/ה הבעלים של "${name}"`,
      });
    });

    client.on("list:member_joined", ({ listId, user }) => {
      if (listId === activeListId && user.userId !== account.userId) showToast(`${user.username} הצטרפ/ה לרשימה 👋`, 3000);
      if (user.userId !== account.userId) suggestNotifications(1500);
    });

    client.on("item:added", forActive(({ listId, item }) => {
      if (client.hasPending(listId, item.itemId)) return;
      const isNew = !items.some((i) => i.id === item.itemId);
      const local = fromServerItem(item);
      applyOp({ type: "add", item: local });
      if (isNew && item.addedBy !== account.userId) {
        flashIds.add(item.itemId);
        QuickAdd.record(local, listId);
        queueRemoteAdd(local);
      }
    }));
    client.on("item:toggled", forActive(({ listId, itemId, isCompleted }) => {
      if (!client.hasPending(listId, itemId)) applyOp({ type: "toggle", id: itemId, bought: isCompleted });
    }));
    client.on("item:updated", forActive(({ listId, item }) => {
      if (!client.hasPending(listId, item.itemId)) applyOp({ type: "add", item: fromServerItem(item) });
    }));
    client.on("item:deleted", forActive(({ itemId }) => {
      applyOp({ type: "delete", id: itemId });
      if (editingId === itemId) {
        closeItemEditor();
        showToast("הפריט נמחק ע״י משתתף אחר");
      }
    }));
    client.on("item:cleared", forActive(({ itemIds }) => {
      applyOp({ type: "remove", ids: itemIds });
      if (itemIds.includes(editingId)) closeItemEditor();
    }));

    // Our offline add collided with the same item added by someone else: keep theirs.
    client.on("item_merged", forActive(({ fromId, item }) => {
      applyOp({ type: "delete", id: fromId });
      applyOp({ type: "add", item: fromServerItem(item) });
      if (editingId === fromId) closeItemEditor();
      showToast(`"${item.text}" כבר נוסף ע״י משתתף אחר — אוחד`, 3000);
    }));

    client.on("list:shared_notification", ({ listId, from, name }) => {
      const what = name ? `את הרשימה "${name}"` : "רשימה";
      showToast(`${from.username} שיתף/ה איתך ${what}`, 7000, { label: "פתיחה", fn: () => switchList(listId) });
    });

    client.on("list:removed", ({ listId, reason }) => {
      const wasActive = listId === activeListId;
      const meta = lists.find((l) => l.listId === listId);
      const name = listDisplayName(meta);
      const mine = !!(meta && account && meta.ownerId === account.userId); // deleted on another of my devices
      forgetList(listId);
      if (wasActive) switchList(ownListId());
      if (reason === "deleted") showToast(mine ? `הרשימה "${name}" נמחקה` : `הרשימה "${name}" נמחקה ע״י הבעלים`, 3500);
      else if (reason === "removed") showToast(`הוסרת מהרשימה "${name}"`, 3500);
      renderAccountUI();
    });

    // The active list isn't accessible anymore (e.g. removed while offline).
    client.on("join_failed", ({ listId }) => {
      if (listId !== activeListId) return;
      forgetList(listId);
      const fallback = ownListId();
      if (fallback && fallback !== listId) switchList(fallback);
    });

    // Server refused a queued change: re-sync so the screen matches the truth.
    client.on("op_rejected", ({ error } = {}) => {
      if (error === "list is full") showToast("הרשימה מלאה (500 פריטים). נקו פריטים שסומנו כדי להוסיף עוד", 5000);
      client.join();
    });

    // Fired only after the server's database confirmed the token is unknown or blocked
    // (INVALID_TOKEN / USER_BANNED). Cold starts, timeouts and DB hiccups never get here:
    // the client stays in "connecting"/"waking" and keeps the account and outbox.
    client.on("auth_error", ({ code } = {}) => {
      const couldSignIn = !!(account && (account.googleLinked || account.loginEmail));
      dropAccount();
      if (code === "USER_BANNED") {
        showToast("החשבון הזה הושבת. הרשימה נשמרה במכשיר.", 6000);
        return;
      }
      openWelcome(couldSignIn
        ? "המכשיר התנתק מהחשבון. התחברו שוב — כל הרשימות מחכות בחשבון. הפריטים שעל המסך נשמרו."
        : "החשבון הקודם לא נמצא בשרת. התחברו או צרו חשבון כדי להמשיך לסנכרן — הפריטים שעל המסך נשמרו.");
    });

    client.setActiveList(activeListId);
    return client;
  }

  /*
   * The server answered with an empty list while this device still had items. That's
   * either a clear from another device or lost server data; either way, never drop
   * the device's copy silently: offer to put it back.
   */
  function offerRestore(listId, snapshot) {
    const n = snapshot.length;
    showToast(`הרשימה ריקה בשרת (אולי נוקתה ממכשיר אחר). לשחזר ${n} פריטים מהמכשיר?`, 12000, {
      label: "שחזור",
      fn: () => {
        if (listId !== activeListId) return;
        snapshot.forEach((item) => {
          if (items.some((i) => i.id === item.id)) return;
          commit({ type: "add", item: { ...item, bought: false } });
          if (item.bought) commit({ type: "toggle", id: item.id, bought: true });
        });
        showToast(`שוחזרו ${n} פריטים`);
      },
    });
  }

  function applyLists(serverLists) {
    // Every account always has at least one list, so an empty array is a bad answer, not "no lists".
    if (!Array.isArray(serverLists) || !serverLists.length) return;
    lists = serverLists;
    saveLists();
    if (!lists.some((l) => l.listId === activeListId)) {
      switchList(ownListId());
    } else {
      renderAccountUI();
    }
  }

  /* ---------- Sign-up / sign-in page ----------
   * One full-screen page with panels: "main" (Google, email, pairing code, no account),
   * "email" (register / login tabs), "forgot" (a reset code by email) and "link" (the
   * 6-digit pairing code). openWelcome(message, panel) keeps its old signature;
   * "register" means the main panel.
   */
  const WELCOME_DEFAULT = "סנכרון בין מכשירים ורשימות משותפות עם בני הבית בזמן אמת. הפריטים שכבר ברשימה יישמרו.";
  const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
  const MIN_PASSWORD = 8;
  const AUTH_PANELS = { main: "registerPanel", email: "emailPanel", forgot: "forgotPanel", link: "linkPanel" };
  const authConfig = { passwordReset: null }; // from /api/auth/config: can the server email reset codes?
  let authPanel = "main";
  let emailMode = "register"; // or "login"
  let forgotEmail = "";

  function openWelcome(message, panel = "main", { invite } = {}) {
    const inviting = invite !== undefined ? !!invite : !account && !!readJSON(STORAGE_KEYS.pendingJoin, null);
    let text = message != null ? message : inviting ? "" : WELCOME_DEFAULT;
    // "The items already on the list will be kept" only means something when there are some.
    if (!items.length) text = text.replace(/\s*הפריטים שכבר ברשימה[^.]*\./, "");
    $.welcomeText.textContent = text;
    $.authInvite.classList.toggle("hidden", !inviting);
    if (inviting) showInvitePreview();
    $.welcomeOverlay.dataset.invite = inviting ? "1" : "";
    $.skipWelcomeBtn.textContent = account ? "לא עכשיו" : inviting ? "הצטרפות כאורח/ת, בלי חשבון" : "המשך בלי חשבון";
    openSheet($.welcomeOverlay);
    showAuthPanel(panel === "register" ? "main" : panel);
    $.welcomeOverlay.querySelector(".auth-scroll").scrollTop = 0;
  }
  /*
   * "You're invited to Dana's list 'Home'": the server tells the list's name and owner
   * for the invite code (a cold start can take a while; the card updates when it answers).
   */
  const INVITE_TEXT = { title: "הוזמנת לרשימה משותפת", text: "התחברו או צרו חשבון — ותצטרפו לרשימה מיד." };
  let invitePreview = { code: null, title: null, text: null };
  function paintInvite(view) {
    $.inviteTitle.textContent = view.title || INVITE_TEXT.title;
    $.inviteText.textContent = view.text || INVITE_TEXT.text;
  }
  function showInvitePreview() {
    const code = readJSON(STORAGE_KEYS.pendingJoin, null);
    if (code && invitePreview.code === code) return paintInvite(invitePreview); // known, or still asking
    paintInvite({});
    if (!code || !BACKEND_URL) return;
    invitePreview = { code, title: null, text: null };
    backendFetch(`/api/invite/${encodeURIComponent(code)}`, {}, () => {})
      .then((res) => {
        if (invitePreview.code !== code) return;
        if (res.ok) {
          const { listName, ownerName } = res.body;
          const name = listName ? `"${listName}"` : "";
          invitePreview.title = ownerName ? `הוזמנת לרשימה ${name} של ${ownerName}`.replace("  ", " ") : name ? `הוזמנת לרשימה ${name}` : null;
        } else if (res.status === 404) {
          invitePreview.title = "הקישור להזמנה כבר לא פעיל";
          invitePreview.text = "בקשו קישור חדש ממי ששלח לכם אותו. אפשר להמשיך גם בלי.";
        } else {
          invitePreview.code = null; // busy or rate-limited: try again next time
          return;
        }
        const stillShown = isOpen($.welcomeOverlay) && $.welcomeOverlay.dataset.invite === "1"
          && readJSON(STORAGE_KEYS.pendingJoin, null) === code;
        if (stillShown) paintInvite(invitePreview);
      })
      .catch(() => { if (invitePreview.code === code) invitePreview.code = null; });
  }

  let offlineReadyPending = false; // the "works offline" toast, held while this screen is open
  function closeWelcome() {
    closeSheet($.welcomeOverlay);
    writeJSON(STORAGE_KEYS.welcomeSeen, true);
    setWelcomeStatus("");
    if (offlineReadyPending) setTimeout(showOfflineReady, 600);
  }
  function showAuthPanel(panel) {
    authPanel = AUTH_PANELS[panel] ? panel : "main";
    Object.entries(AUTH_PANELS).forEach(([key, id]) => $[id].classList.toggle("hidden", key !== authPanel));
    $.authBackBtn.classList.toggle("hidden", authPanel === "main");
    setWelcomeStatus("");
    if (authPanel === "main") renderAuthGoogle();
    if (authPanel === "email") setEmailMode(emailMode);
  }
  /* Android back / the page's back arrow: one step back, then close. */
  function authBack() {
    if (authPanel === "forgot") showAuthPanel("email");
    else if (authPanel !== "main") showAuthPanel("main");
    else closeWelcome();
  }
  function renderAuthGoogle() {
    const google = GoogleAuth.available();
    $.welcomeOrDivider.classList.toggle("hidden", !google);
    // Without Google, signing up with an email is the main way in.
    $.emailSignupBtn.classList.toggle("btn-primary", !google);
    $.emailSignupBtn.classList.toggle("btn-soft", google);
    if (google) GoogleAuth.mount($.registerPanel);
  }
  function setWelcomeStatus(text, isError) {
    $.welcomeStatus.textContent = text;
    $.welcomeStatus.classList.toggle("hidden", !text);
    $.welcomeStatus.classList.toggle("error", !!isError);
  }
  function setWelcomeBusy(busy) {
    $.welcomeOverlay.querySelectorAll(".auth-panel input, .auth-panel button").forEach((x) => { x.disabled = busy; });
  }
  function authFieldError(input, text) {
    setWelcomeStatus(text, true);
    input.focus();
  }
  const unreachableText = (e) => (e && e.name === "AbortError" ? "השרת לא הגיב. נסו שוב בעוד רגע." : "אין חיבור לשרת. בדקו את האינטרנט ונסו שוב.");

  /* The account on this device has no email sign-in yet: "register" adds one to it (same lists). */
  const addingEmailToAccount = () => !!account && !account.loginEmail;

  function setEmailMode(mode) {
    emailMode = mode === "login" ? "login" : "register";
    const register = emailMode === "register";
    const upgrading = register && addingEmailToAccount();
    $.authTabRegister.classList.toggle("active", register);
    $.authTabLogin.classList.toggle("active", !register);
    $.authTabRegister.setAttribute("aria-selected", String(register));
    $.authTabLogin.setAttribute("aria-selected", String(!register));
    $.authTabRegister.textContent = upgrading ? "שמירת החשבון" : "הרשמה";
    $.authNameField.classList.toggle("hidden", !register || upgrading);
    $.authPasswordInput.setAttribute("autocomplete", register ? "new-password" : "current-password");
    $.authPasswordHint.classList.toggle("hidden", !register);
    $.registerBtn.textContent = !register ? "התחברות" : upgrading ? "שמירת החשבון" : "יצירת חשבון";
    $.forgotBtn.classList.toggle("hidden", register);
    setWelcomeStatus("");
  }
  function openEmailPanel(mode) {
    setEmailMode(mode);
    showAuthPanel("email");
    const first = mode === "register" && !addingEmailToAccount() ? $.welcomeNameInput : $.authEmailInput;
    setTimeout(() => first.focus(), 60);
  }

  function authErrorText(res) {
    switch (res.body && res.body.code) {
      case "INVALID_CREDENTIALS": return "האימייל או הסיסמה שגויים.";
      case "EMAIL_TAKEN": return "לאימייל הזה כבר יש חשבון — התחברו אליו עם הסיסמה (או \"שכחתי סיסמה\").";
      case "INVALID_EMAIL": return "כתובת האימייל לא תקינה.";
      case "PASSWORD_TOO_SHORT": return `הסיסמה צריכה לפחות ${MIN_PASSWORD} תווים.`;
      case "PASSWORD_TOO_LONG": return "הסיסמה ארוכה מדי (עד 128 תווים).";
      case "NAME_REQUIRED": return "הזינו שם.";
      case "INVALID_CODE": return "הקוד שגוי או שפג תוקפו. אפשר לשלוח קוד חדש.";
      case "RESET_DISABLED": return "איפוס סיסמה במייל עוד לא הופעל.";
      case "MAIL_FAILED": return "לא הצלחנו לשלוח את המייל. נסו שוב בעוד רגע.";
      case "EMAIL_HAS_PASSWORD": return "לאימייל הזה כבר יש חשבון עם סיסמה. התחברו עם האימייל והסיסמה, ואחר כך תוכלו לחבר גם את Google מהפרופיל.";
      case "GOOGLE_DISABLED": return "התחברות עם Google עדיין לא הוגדרה בשרת.";
      case "GOOGLE_INVALID": return "Google לא אישר את ההתחברות. נסו שוב.";
      case "RATE_LIMITED": return "יותר מדי ניסיונות. נסו שוב בעוד כמה דקות.";
      default: return res.status === 429 ? "יותר מדי ניסיונות. נסו שוב בעוד כמה דקות." : "משהו השתבש. נסו שוב.";
    }
  }

  /* POST to the auth API as this device (a guest account on it is merged into the account signed in to). */
  function authPost(path, body, onWaking) {
    const headers = { "Content-Type": "application/json" };
    if (account) headers.Authorization = "Bearer " + account.token;
    return backendFetch(path, { method: "POST", headers, body: JSON.stringify(body) }, onWaking);
  }

  async function submitEmailForm() {
    const register = emailMode === "register";
    const upgrading = register && addingEmailToAccount();
    const name = $.welcomeNameInput.value.trim();
    const email = $.authEmailInput.value.trim();
    const password = $.authPasswordInput.value;
    if (register && !upgrading && !name) return authFieldError($.welcomeNameInput, "איך לקרוא לך? הזינו שם");
    if (!EMAIL_RE.test(email)) return authFieldError($.authEmailInput, "הזינו כתובת אימייל תקינה");
    if (!password) return authFieldError($.authPasswordInput, "הזינו סיסמה");
    if (register && password.length < MIN_PASSWORD) return authFieldError($.authPasswordInput, `הסיסמה צריכה לפחות ${MIN_PASSWORD} תווים`);
    setWelcomeBusy(true);
    setWelcomeStatus(!register ? "מתחברים…" : upgrading ? "שומרים את החשבון…" : "יוצרים חשבון…");
    try {
      const res = await authPost(register ? "/api/auth/register" : "/api/auth/login", register ? { name, email, password } : { email, password });
      if (!res.ok) {
        if (res.body.code === "EMAIL_TAKEN") setEmailMode("login"); // the email is right there: just sign in
        setWelcomeStatus(authErrorText(res), true);
        return;
      }
      $.authPasswordInput.value = "";
      enterAuthAnswer(res.body, "email");
    } catch (e) {
      setWelcomeStatus(unreachableText(e), true);
    } finally {
      setWelcomeBusy(false);
    }
  }

  /* Forgot password: email a 6-digit code, then set a new password with it (which also signs in). */
  function openForgot() {
    $.forgotEmailInput.value = $.authEmailInput.value.trim();
    showAuthPanel("forgot");
    showForgotStep(authConfig.passwordReset === false ? "nomail" : "email");
  }
  function showForgotStep(step) {
    $.forgotStepEmail.classList.toggle("hidden", step !== "email");
    $.forgotStepCode.classList.toggle("hidden", step !== "code");
    $.forgotNoMail.classList.toggle("hidden", step !== "nomail");
  }
  async function sendResetCode() {
    const email = $.forgotEmailInput.value.trim();
    if (!EMAIL_RE.test(email)) return authFieldError($.forgotEmailInput, "הזינו כתובת אימייל תקינה");
    setWelcomeBusy(true);
    setWelcomeStatus("שולחים קוד…");
    try {
      const res = await authPost("/api/auth/password/forgot", { email });
      if (res.body.code === "RESET_DISABLED") {
        authConfig.passwordReset = false;
        setWelcomeStatus("");
        showForgotStep("nomail");
        return;
      }
      if (!res.ok) return setWelcomeStatus(authErrorText(res), true);
      forgotEmail = email;
      $.forgotSentText.textContent = `אם יש חשבון עם ${email}, שלחנו אליו קוד בן 6 ספרות (תקף ל-15 דקות). כדאי לבדוק גם בתיקיית הספאם.`;
      $.resetCodeInput.value = "";
      $.resetPasswordInput.value = "";
      showForgotStep("code");
      setWelcomeStatus("");
      setTimeout(() => $.resetCodeInput.focus(), 60);
    } catch (e) {
      setWelcomeStatus(unreachableText(e), true);
    } finally {
      setWelcomeBusy(false);
    }
  }
  async function submitReset() {
    const code = $.resetCodeInput.value.replace(/\D/g, "");
    const password = $.resetPasswordInput.value;
    if (code.length !== 6) return authFieldError($.resetCodeInput, "הזינו את 6 הספרות מהמייל");
    if (password.length < MIN_PASSWORD) return authFieldError($.resetPasswordInput, `הסיסמה צריכה לפחות ${MIN_PASSWORD} תווים`);
    setWelcomeBusy(true);
    setWelcomeStatus("שומרים את הסיסמה…");
    try {
      const res = await authPost("/api/auth/password/reset", { email: forgotEmail, code, password });
      if (!res.ok) return setWelcomeStatus(authErrorText(res), true);
      $.resetPasswordInput.value = "";
      $.authPasswordInput.value = "";
      enterAuthAnswer(res.body, "reset");
    } catch (e) {
      setWelcomeStatus(unreachableText(e), true);
    } finally {
      setWelcomeBusy(false);
    }
  }

  /*
   * HTTP call that survives a Render cold start: while the instance boots, requests
   * fail with network errors or proxy 502/503/504, and then our own
   * SERVER_UNAVAILABLE while the database connects. Those are retried for up to
   * ~100s, with onWaking() showing a friendly status instead of an error.
   */
  const WAKING_TEXT = "מתחברים, עוד רגע…";
  async function backendFetch(path, options = {}, onWaking = (text) => setWelcomeStatus(text)) {
    const deadline = Date.now() + 100000;
    const slow = setTimeout(() => onWaking(WAKING_TEXT), 3000);
    try {
      for (let attempt = 0; ; attempt++) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 60000);
        let res = null;
        let body = {};
        try {
          res = await fetch(BACKEND_URL + path, { ...options, signal: controller.signal });
          body = await res.json().catch(() => ({}));
        } catch (e) {
          res = null;
        } finally {
          clearTimeout(timer);
        }
        const asleep = !res || (!body.code && [502, 503, 504].includes(res.status)) || body.code === "SERVER_UNAVAILABLE";
        if (!asleep) return { ok: res.ok, status: res.status, body };
        if (Date.now() > deadline || navigator.onLine === false) {
          const err = new Error("server unreachable");
          err.name = "AbortError";
          throw err;
        }
        onWaking(WAKING_TEXT);
        await sleep(Math.min(2000 * (attempt + 1), 6000));
      }
    } finally {
      clearTimeout(slow);
    }
  }

  /* A guest account (name only, nothing to sign back in with): used to join an invite without signing up. Throws on failure. */
  async function createAccount(username, onWaking) {
    const res = await backendFetch("/api/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username }),
    }, onWaking);
    if (!res.ok) throw new Error(res.body.error || "register failed");
    const { user, token, listId } = res.body;

    const localItems = items.slice();
    account = { userId: user.userId, username: user.username, token, role: "user", isAdmin: false, loginEmail: null, googleLinked: false };
    applyUser(user);
    lists = [{ listId, ownerId: user.userId, ownerName: user.username, name: null, memberCount: 1, remaining: 0 }];
    saveLists();
    setActiveList(listId);
    listInfo = { listId, ownerId: user.userId, name: null, members: [{ userId: user.userId, username: user.username }] };
    items = localItems.map((i) => ({ ...i, addedBy: user.userId }));
    saveItems();

    // Upload what was already on the device, then connect.
    sync = startSync();
    uploadItems(listId);
    sync.start();
    writeJSON(STORAGE_KEYS.welcomeSeen, true);
    requestPersistentStorage();
    render();
    renderAccountUI();
    return user;
  }

  /* New device: redeem the 6-digit code shown on a signed-in device (typed, or from a ?pair= link). */
  async function linkDevice(codeArg) {
    const code = String(codeArg || $.linkCodeInput.value).replace(/\D/g, "");
    if (code.length !== 6) {
      authFieldError($.linkCodeInput, "הזינו את 6 הספרות שמופיעות במכשיר השני");
      return;
    }
    setWelcomeBusy(true);
    setWelcomeStatus("מתחבר…");
    try {
      const res = await backendFetch("/api/pair/redeem", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      });
      if (res.status === 404) {
        setWelcomeStatus("הקוד לא תקין או שפג תוקפו. צרו קוד חדש במכשיר השני.", true);
        $.linkCodeInput.select();
        return;
      }
      if (res.status === 429) {
        setWelcomeStatus("יותר מדי ניסיונות. נסו שוב בעוד כמה דקות.", true);
        return;
      }
      if (!res.ok) throw new Error("link failed");
      $.linkCodeInput.value = "";
      // Pairing hands this device the other device's account; anything on this device stays in its local list.
      if (account) await switchAccount(res.body);
      else startSession(res.body, false);
    } catch (e) {
      setWelcomeStatus(e.name === "AbortError" ? "השרת לא הגיב. נסו שוב בעוד רגע." : "החיבור נכשל. בדקו את החיבור לאינטרנט ונסו שוב.", true);
    } finally {
      setWelcomeBusy(false);
    }
  }

  /* ---------- Sign in with Google ----------
   * On the web, Google Identity Services renders the button and hands back a signed ID
   * token. In the Android app (where Google blocks its web sign-in), the local
   * GoogleSignIn plugin asks Android's Credential Manager for the same kind of ID token,
   * issued for the web client id. Either way the server verifies it and answers with
   * this device's token for the linked account (server/auth.js). The client id comes
   * from config.js, or from the server (GOOGLE_CLIENT_ID) and is then remembered.
   */
  const G_LOGO = '<svg class="g-logo" viewBox="0 0 48 48" aria-hidden="true"><path fill="#FFC107" d="M43.6 20.5H42V20H24v8h11.3C33.7 32.7 29.2 36 24 36c-6.6 0-12-5.4-12-12s5.4-12 12-12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 12.9 4 4 12.9 4 24s8.9 20 20 20 20-8.9 20-20c0-1.3-.1-2.4-.4-3.5z"/><path fill="#FF3D00" d="M6.3 14.7l6.6 4.8C14.7 15.1 19 12 24 12c3.1 0 5.8 1.2 7.9 3.1l5.7-5.7C34 6.1 29.3 4 24 4 16.3 4 9.7 8.3 6.3 14.7z"/><path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2C29.2 35.1 26.7 36 24 36c-5.2 0-9.6-3.3-11.3-7.9l-6.5 5C9.5 39.6 16.2 44 24 44z"/><path fill="#1976D2" d="M43.6 20.5H42V20H24v8h11.3c-.8 2.2-2.2 4.2-4.1 5.6l6.2 5.2C37 39.2 44 34 44 24c0-1.3-.1-2.4-.4-3.5z"/></svg>';

  const GoogleAuth = (() => {
    const CLIENT_ID_KEY = "shoppingList.googleClientId.v1";
    const configured = (window.APP_CONFIG && window.APP_CONFIG.GOOGLE_CLIENT_ID) || "";
    let clientId = configured || readJSON(CLIENT_ID_KEY, "") || "";
    let gis = null; // Promise<google.accounts.id>
    let initialized = false;
    let busy = false;

    const nativePlugin = () => (Native.isApp ? Native.plugin("GoogleSignIn") : null);
    const supported = () => !!BACKEND_URL && (!Native.isApp || !!nativePlugin());
    const available = () => supported() && !!clientId;

    /* Ask the server once per run whether Google sign-in and password-reset emails are set up. */
    let configAsked = false;
    function refreshConfig() {
      if (!BACKEND_URL || configAsked) return;
      configAsked = true;
      fetch(BACKEND_URL + "/api/auth/config")
        .then((r) => (r.ok ? r.json() : null))
        .then((cfg) => {
          if (!cfg) return;
          authConfig.passwordReset = cfg.passwordReset === true;
          const next = configured || cfg.googleClientId || "";
          if (next === clientId) return;
          clientId = next;
          writeJSON(CLIENT_ID_KEY, clientId);
          initialized = false;
          renderProfile();
          if (isOpen($.welcomeOverlay) && authPanel === "main") renderAuthGoogle();
        })
        .catch(() => { configAsked = false; });
    }

    function load() {
      if (gis) return gis;
      gis = new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.src = "https://accounts.google.com/gsi/client";
        script.async = true;
        script.onload = () => (window.google && google.accounts && google.accounts.id ? resolve(google.accounts.id) : reject(new Error("gis missing")));
        script.onerror = () => reject(new Error("gis load failed"));
        document.head.appendChild(script);
      });
      gis.catch(() => { gis = null; }); // offline: try again next time a button is shown
      return gis;
    }

    /* Show the Google button inside `root`: our own [data-google-native] button in the app, Google's in [data-google-slot] on the web. */
    async function mount(root) {
      if (!available()) return;
      const natives = [...root.querySelectorAll("[data-google-native]")];
      const slots = [...root.querySelectorAll("[data-google-slot]")];
      if (Native.isApp) {
        slots.forEach((slot) => slot.classList.add("hidden"));
        natives.forEach((btn) => {
          if (!btn.firstChild) btn.innerHTML = G_LOGO + "<span>המשך עם Google</span>";
          btn.classList.remove("hidden");
        });
        return;
      }
      natives.forEach((btn) => btn.classList.add("hidden"));
      slots.forEach((slot) => slot.classList.remove("hidden"));
      let id;
      try {
        id = await load();
      } catch (e) {
        slots.forEach((slot) => slot.classList.add("hidden"));
        return;
      }
      if (!initialized) {
        id.initialize({
          client_id: clientId,
          callback: onCredential,
          ux_mode: "popup",
          auto_select: false,
          cancel_on_tap_outside: true,
          itp_support: true,
          use_fedcm_for_button: true,
        });
        initialized = true;
      }
      const dark = document.documentElement.dataset.theme !== "light";
      slots.forEach((slot) => {
        const width = Math.min(400, Math.max(200, Math.round(slot.clientWidth || 300)));
        const key = `${clientId}:${width}:${dark}`;
        if (slot.dataset.rendered === key) return;
        slot.dataset.rendered = key;
        id.renderButton(slot, {
          type: "standard",
          theme: dark ? "filled_black" : "outline",
          size: "large",
          shape: "pill",
          text: "continue_with",
          logo_alignment: "center",
          locale: "he",
          width,
        });
      });
    }

    function status(text, isError) {
      if (isOpen($.welcomeOverlay)) setWelcomeStatus(text, isError);
      else if (text) showToast(text, isError ? 5000 : 60000);
    }

    /* The app's button: Android shows its account picker and returns a Google ID token. */
    async function signInNative() {
      const plugin = nativePlugin();
      if (!plugin || !clientId || busy) return;
      let result;
      try {
        result = await plugin.signIn({ serverClientId: clientId });
      } catch (e) {
        const code = e && e.code;
        if (code === "CANCELED") return;
        console.warn("[google] native sign-in failed:", code, e && e.message);
        const detail = e && e.message && e.message.length < 140 ? ` (${e.message})` : "";
        status(code === "NO_CREDENTIAL"
          ? "לא נמצא חשבון Google בטלפון. הוסיפו חשבון בהגדרות הטלפון, או הירשמו עם אימייל."
          : "ההתחברות עם Google לא הצליחה. נסו שוב, או הירשמו עם אימייל." + detail, true);
        return;
      }
      if (result && result.idToken) onCredential({ credential: result.idToken });
    }

    async function onCredential(response) {
      if (busy || !response || !response.credential) return;
      busy = true;
      status("מתחברים עם Google…");
      try {
        const res = await authPost("/api/auth/google", { credential: response.credential }, (text) => status(text));
        if (!res.ok) {
          if (res.body.code === "EMAIL_HAS_PASSWORD") {
            // That email already signs in with a password: sign in with it (Google can be linked afterwards).
            if (!isOpen($.welcomeOverlay)) openWelcome("");
            openEmailPanel("login");
            setWelcomeStatus(authErrorText(res), true);
            return;
          }
          status(authErrorText(res), true);
          return;
        }
        enterAuthAnswer(res.body, "google");
      } catch (e) {
        status("השרת לא הגיב. נסו שוב בעוד רגע.", true);
      } finally {
        busy = false;
      }
    }

    function signedOut() {
      // Don't let Google silently pick the same account right after an explicit sign-out.
      if (window.google && google.accounts && google.accounts.id) google.accounts.id.disableAutoSelect();
      const plugin = nativePlugin();
      if (plugin && plugin.signOut) Promise.resolve(plugin.signOut()).catch(() => {});
    }

    return { available, mount, refreshConfig, signedOut, signInNative };
  })();

  /* The sign-in methods of this device's account, from the server (session, sign-in answers). */
  function applyAccountInfo(info) {
    if (!account || !info) return;
    account.loginEmail = info.loginEmail || null;
    account.hasPassword = !!info.hasPassword;
    account.googleLinked = !!info.googleLinked;
    account.email = info.googleEmail || null;
    saveAccount();
  }

  /*
   * Apply a sign-in answer: { token, user, account, lists, created, merged, upgraded }.
   * Same token as before = this device's account was kept (Google linked, email added)
   * or its guest account was merged into the one signed in to: just refresh. Otherwise
   * the device enters that account, like pairing; a brand-new account takes over this
   * device's items.
   */
  function enterAuthAnswer(answer, via) {
    const { token, user, lists: serverLists, merged, upgraded } = answer;
    if (account && account.token === token) {
      applyUser(user);
      applyAccountInfo(answer.account);
      applyLists(serverLists);
      if (isOpen($.welcomeOverlay)) closeWelcome();
      renderProfile();
      toast(merged ? { text: `ברוך שובך, ${user.username}! כל הרשימות כאן`, icon: "🎉", ms: 4500 }
        : via === "google" ? { text: "החשבון מחובר ל-Google. מעכשיו הוא לא ילך לאיבוד", icon: "🛡️", ms: 4000 }
        : upgraded ? { text: "החשבון נשמר — אפשר להתחבר עם האימייל והסיסמה מכל מכשיר", icon: "🛡️", ms: 4500 }
        : { text: "החשבון מחובר ✓", ms: 2500 });
      afterSignIn();
      return;
    }
    if (account) {
      switchAccount(answer);
      return;
    }
    startSession(answer, true);
  }

  /*
   * This device was on another account: the person is switching accounts. Send what's
   * still queued first; if that's impossible (offline), ask before dropping it. The old
   * account's items are not carried into the new one — it may be someone else's list.
   */
  async function switchAccount(answer) {
    if (sync && sync.pendingCount) await sync.flush();
    const unsent = sync ? sync.pendingCount : 0;
    const go = () => {
      dropAccount();
      startSession(answer, false);
    };
    if (!unsent) return go();
    if (isOpen($.welcomeOverlay)) closeWelcome();
    showConfirm(`בחשבון "${account.username}" יש ${unsent} שינויים שעוד לא נשלחו לשרת, והם יימחקו אם תחליפו חשבון עכשיו. להחליף בכל זאת?`, go);
  }

  /* Enter the account from a sign-in answer on a device that has no account now. */
  function startSession({ token, user, account: info, lists: serverLists, created }, carryLocalItems) {
    const localItems = carryLocalItems ? items.slice() : [];
    account = { userId: user.userId, username: user.username, token, role: "user", isAdmin: false };
    applyUser(user);
    applyAccountInfo(info);
    lists = serverLists;
    saveLists();
    setActiveList(ownListId());
    rowRefs.forEach((ref) => ref.row.remove());
    rowRefs.clear();

    sync = startSync();
    if (created && localItems.length) {
      // New account: its empty list takes over what this device had.
      const listId = activeListId;
      listInfo = { listId, ownerId: user.userId, name: null, members: [{ userId: user.userId, username: user.username }] };
      items = localItems.map((i) => ({ ...i, addedBy: user.userId }));
      saveItems();
      uploadItems(listId);
    } else {
      loadListCache(activeListId); // existing account: its lists come from the server; local-only items stay put
    }
    sync.start();
    if (isOpen($.welcomeOverlay)) closeWelcome();
    render();
    renderAccountUI();
    renderProfile();
    showToast(created ? `ברוכים הבאים, ${user.username}! 🎉` : `ברוך שובך, ${user.username} ✓`);
    afterSignIn();
  }

  function afterSignIn() {
    writeJSON(STORAGE_KEYS.welcomeSeen, true);
    requestPersistentStorage();
    processPendingJoin(); // an invite opened before signing in (runs now if online, else on connect)
    suggestNotifications(2500);
    notePlayApp();
  }

  /* Queue every item on screen for upload to `listId` (a new account taking over the device's list). */
  function uploadItems(listId) {
    items.forEach((item) => {
      const add = { type: "add", item };
      sync.send(...toWire(add, listId), add);
      if (item.bought) {
        const toggle = { type: "toggle", id: item.id, bought: true };
        sync.send(...toWire(toggle, listId), toggle);
      }
    });
  }

  /* ---------- Pair another device (this device shows a one-time 6-digit code) ---------- */
  let pairTicker = null;
  let pairExpiresAt = 0;

  function stopPairTicker() {
    clearInterval(pairTicker);
    pairTicker = null;
  }

  function tickPairCode() {
    const left = Math.max(0, pairExpiresAt - Date.now());
    if (!left) {
      stopPairTicker();
      $.pairTimer.textContent = "הקוד פג תוקף";
      $.pairCode.classList.add("expired");
      $.pairRefreshBtn.classList.remove("hidden");
      return;
    }
    const sec = Math.ceil(left / 1000);
    $.pairTimer.textContent = `בתוקף עוד ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
  }

  async function refreshPairCode() {
    stopPairTicker();
    $.pairRefreshBtn.classList.add("hidden");
    $.pairCode.classList.remove("expired");
    $.pairCode.classList.add("loading");
    $.pairCode.textContent = "••• •••";
    $.pairTimer.textContent = "יוצר קוד…";
    let res = null;
    try {
      res = await backendFetch("/api/pair/start", {
        method: "POST",
        headers: { Authorization: "Bearer " + account.token },
      }, (text) => { $.pairTimer.textContent = text; });
    } catch (e) {
      res = null;
    }
    $.pairCode.classList.remove("loading");
    if (!isOpen($.pairOverlay)) return;
    if (!res || !res.ok) {
      $.pairTimer.textContent = res && res.status === 401
        ? "החשבון לא אומת מול השרת."
        : "לא הצלחנו ליצור קוד. בדקו את החיבור ונסו שוב.";
      $.pairRefreshBtn.classList.remove("hidden");
      return;
    }
    const { code, ttlMs } = res.body;
    pairExpiresAt = Date.now() + (ttlMs || 5 * 60 * 1000); // relative, so a wrong device clock doesn't matter
    $.pairCode.textContent = `${code.slice(0, 3)} ${code.slice(3)}`;
    tickPairCode();
    pairTicker = setInterval(tickPairCode, 1000);
  }

  function openPairSheet() {
    if (!account) return;
    openSheet($.pairOverlay);
    refreshPairCode();
  }

  /* ---------- Event wiring ---------- */
  $.addBtn.addEventListener("click", addFromInput);
  $.newItemInput.addEventListener("keydown", (e) => { if (e.key === "Enter") addFromInput(); });
  $.newItemInput.addEventListener("focus", renderQuickStrip);
  $.newItemInput.addEventListener("input", renderQuickStrip);
  $.newItemInput.addEventListener("blur", () => setTimeout(() => {
    if (document.activeElement !== $.newItemInput) $.quickStrip.classList.add("hidden");
  }, 150));

  $.searchInput.addEventListener("input", () => {
    searchQuery = $.searchInput.value;
    $.clearSearchBtn.classList.toggle("hidden", !searchQuery);
    render();
  });
  $.clearSearchBtn.addEventListener("click", () => {
    $.searchInput.value = "";
    searchQuery = "";
    $.clearSearchBtn.classList.add("hidden");
    render();
  });

  // Shopping view chrome
  $.shopBackBtn.addEventListener("click", leaveShop);
  $.shopMenuBtn.addEventListener("click", () => openSheet($.shopMenuOverlay));
  wireSheet($.shopMenuOverlay, $.closeShopMenuBtn);
  // Each option closes the menu first, then opens its own sheet or confirm.
  const fromMenu = (fn) => () => { closeSheet($.shopMenuOverlay); fn(); };
  $.resetAllBtn.addEventListener("click", fromMenu(resetAll));
  $.menuClearBtn.addEventListener("click", fromMenu(clearBought));

  // Layout
  $.layoutToggleBtn.addEventListener("click", () => {
    setViewMode(viewMode === "store" ? "list" : "store");
    showToast(viewMode === "store" ? "🧭 מסודר לפי המעברים בסופר" : "📋 תצוגת רשימה רגילה");
  });
  const openOrder = () => { renderOrderList(); openSheet($.orderOverlay); };
  $.menuOrderBtn.addEventListener("click", fromMenu(openOrder));
  wireSheet($.orderOverlay, $.closeOrderBtn);
  $.resetOrderBtn.addEventListener("click", () => {
    storeOrder = Categories.DEFAULT_STORE_ORDER.slice();
    writeJSON(STORAGE_KEYS.storeOrder, storeOrder);
    chipSignature = "";
    renderOrderList();
    render();
  });

  // Item sheet
  wireSheet($.itemOverlay, $.closeItemBtn, () => { editingId = null; });
  $.saveItemBtn.addEventListener("click", saveItemEditor);
  $.deleteItemBtn.addEventListener("click", () => {
    const id = editingId;
    closeItemEditor();
    if (id) deleteItem(id);
  });
  $.qtyMinusBtn.addEventListener("click", () => stepQuantity(-1));
  $.qtyPlusBtn.addEventListener("click", () => stepQuantity(1));
  [$.itemNameInput, $.itemQtyInput].forEach((input) => {
    input.addEventListener("keydown", (e) => { if (e.key === "Enter") saveItemEditor(); });
  });

  // Quick add
  $.quickAddBtn.addEventListener("click", () => {
    $.quickSearchInput.value = "";
    renderQuickList();
    openSheet($.quickOverlay);
  });
  wireSheet($.quickOverlay, $.closeQuickBtn);
  $.quickSearchInput.addEventListener("input", renderQuickList);

  // Templates
  const openTemplates = () => {
    renderTemplatesList();
    openSheet($.templatesOverlay);
  };
  $.menuTemplatesBtn.addEventListener("click", fromMenu(openTemplates));
  wireSheet($.templatesOverlay, $.closeTemplatesBtn);
  $.saveTemplateBtn.addEventListener("click", saveCurrentAsTemplate);

  // Lists
  $.listSwitcherBtn.addEventListener("click", openListsSheet);
  wireSheet($.listsOverlay, $.closeListsBtn);
  $.createListBtn.addEventListener("click", createList);
  $.newListInput.addEventListener("keydown", (e) => { if (e.key === "Enter") createList(); });
  $.joinCodeBtn.addEventListener("click", () => joinByCode($.joinCodeInput.value));
  $.joinCodeInput.addEventListener("keydown", (e) => { if (e.key === "Enter") joinByCode($.joinCodeInput.value); });

  // Connection pill: explain, and retry right away.
  $.connPill.addEventListener("click", () => {
    showToast($.connPill.title, 3500);
    if (sync) sync.kick();
  });

  // Share & account
  $.menuMembersBtn.addEventListener("click", fromMenu(openAccountModal));
  $.menuShareBtn.addEventListener("click", fromMenu(makeListTogether));
  wireSheet($.accountOverlay, $.closeAccountBtn);
  $.saveListNameBtn.addEventListener("click", saveListName);
  $.listNameInput.addEventListener("keydown", (e) => { if (e.key === "Enter") saveListName(); });

  // Home dashboard
  $.startShoppingBtn.addEventListener("click", () => { haptic([12]); openShop(); });
  $.homeListBtn.addEventListener("click", () => (account ? openListsSheet() : openShop()));
  $.homeConnPill.addEventListener("click", () => {
    showToast($.homeConnPill.title, 3500);
    if (sync) sync.kick();
  });
  $.homeAvatarBtn.addEventListener("click", () => switchTab("profile"));
  $.homeInviteBtn.addEventListener("click", makeListTogether);
  $.homeMembersBtn.addEventListener("click", openAccountModal);
  $.homeChefBtn.addEventListener("click", () => switchTab("ai"));
  $.homeFridgeBtn.addEventListener("click", () => openFridgeVision());
  $.homeTemplatesBtn.addEventListener("click", () => openTemplates());
  $.homeOrderBtn.addEventListener("click", () => openOrder());
  $.homeNewListBtn.addEventListener("click", openNewList);
  $.familyBadge.addEventListener("click", () => {
    if (account && listInfo && listInfo.members.length > 1) openAccountModal();
    else makeListTogether();
  });

  // Phone home "+": straight to typing a new item, like the "+" in the shopping view.
  $.fabBtn.addEventListener("click", () => {
    haptic([12]);
    openShop();
    $.newItemInput.focus();
  });

  $.manageNewListBtn.addEventListener("click", openNewList);
  $.manageInviteBtn.addEventListener("click", makeListTogether);
  $.manageTemplatesBtn.addEventListener("click", () => openTemplates());
  $.manageOrderBtn.addEventListener("click", () => openOrder());
  wireSheet($.shareFallbackOverlay, $.closeShareFallbackBtn);
  [$.shareWhatsappLink, $.shareSmsLink].forEach((a) => a.addEventListener("click", () => {
    setTimeout(() => closeSheet($.shareFallbackOverlay), 300);
  }));
  $.regenCodeBtn.addEventListener("click", () => {
    showConfirm("ליצור קישור הזמנה חדש? הקישור הקודם יפסיק לעבוד (מי שכבר הצטרף יישאר).", () => loadInviteCode(true));
  });
  $.leaveListBtn.addEventListener("click", leaveList);
  $.ownerLeaveBtn.addEventListener("click", leaveList);
  $.claimOwnerBtn.addEventListener("click", claimListOwnership);
  $.deleteListBtn.addEventListener("click", deleteList);
  $.saveUsernameBtn.addEventListener("click", saveUsername);
  $.usernameInput.addEventListener("keydown", (e) => { if (e.key === "Enter") saveUsername(); });
  $.usernameInput.addEventListener("input", updateSaveNameBtn);

  // Device pairing
  $.pairDeviceBtn.addEventListener("click", openPairSheet);
  wireSheet($.pairOverlay, $.closePairBtn, stopPairTicker);
  $.pairRefreshBtn.addEventListener("click", refreshPairCode);
  $.profilePairBtn.addEventListener("click", () => openWelcome("חברו את המכשיר הזה לחשבון שכבר קיים אצלכם במכשיר אחר.", "link"));
  $.linkCodeInput.addEventListener("input", () => {
    const digits = $.linkCodeInput.value.replace(/\D/g, "").slice(0, 6);
    if ($.linkCodeInput.value !== digits) $.linkCodeInput.value = digits;
    if (digits.length === 6) linkDevice(digits);
  });
  $.logoutBtn.addEventListener("click", logout);

  // Roles: owner tools, and a hidden owner sign-in (tap the version line 5 times).
  $.adminDashboardBtn.addEventListener("click", openAdminDashboard);
  wireSheet($.ownerOverlay, $.closeOwnerBtn, () => { $.ownerKeyInput.value = ""; });
  $.ownerClaimBtn.addEventListener("click", claimOwner);
  $.ownerKeyInput.addEventListener("keydown", (e) => { if (e.key === "Enter") claimOwner(); });
  let versionTaps = [];
  $.appVersion.addEventListener("click", () => {
    const now = Date.now();
    versionTaps = versionTaps.filter((t) => now - t < 2000).concat(now);
    if (versionTaps.length >= 5 && account && !isOwnerAccount()) {
      versionTaps = [];
      openOwnerSignIn();
    }
  });

  // Profile tab
  $.premiumBtn.addEventListener("click", () => {
    haptic([15]);
    toast({ text: "Premium יגיע בקרוב — נעדכן אתכם ראשונים!", icon: "✨", ms: 3500 });
  });
  $.profileSyncBtn.addEventListener("click", () => openWelcome());
  $.syncNowBtn.addEventListener("click", () => {
    if (!sync) return;
    sync.kick();
    sync.flush();
    if (syncStatus === "online") sync.join();
    showToast(syncStatus === "online" ? "מסתנכרן…" : "מנסה להתחבר לשרת…");
  });

  // Android hardware back: close the top sheet, then return to the Lists tab, then exit.
  const appPlugin = Native.plugin("App");
  if (Native.isApp && appPlugin) {
    appPlugin.addListener("backButton", () => {
      const open = Array.from(document.querySelectorAll(".modal-overlay")).reverse().find(isOpen);
      if (isOpen($.welcomeOverlay)) authBack(); // the sign-in page sits above every sheet
      else if (open) open.click(); // every other sheet closes on a backdrop click
      else if (activeTab === "lists") leaveShop();
      else if (activeTab !== "home") switchTab("home");
      else appPlugin.exitApp();
    });
    // Invite / pairing links opened in the app (warm start; a cold start is read in boot()).
    appPlugin.addListener("appUrlOpen", ({ url } = {}) => handleAppLink(url));
  }

  /*
   * A link the app was opened with: shoppinglist://join?code=…, shoppinglist://pair?code=…
   * (offered by join/index.html on Android), or the web app's own ?join= / ?pair= links.
   * Handled like the same link on the web. Links that arrive before boot wait for it.
   */
  let booted = false;
  let earlyAppLink = null;
  let lastAppLink = { url: "", at: 0 };
  function handleAppLink(url) {
    if (!url) return;
    if (!booted) {
      earlyAppLink = url;
      return;
    }
    if (url === lastAppLink.url && Date.now() - lastAppLink.at < 10000) return; // the same launch, reported twice
    lastAppLink = { url, at: Date.now() };
    let parsed;
    try { parsed = new URL(url); } catch (e) { return; }
    const params = parsed.searchParams;
    const kind = parsed.protocol === "shoppinglist:" ? parsed.host
      : params.has("pair") ? "pair"
      : params.has("join") || /\/join\/?$/.test(parsed.pathname) ? "join" : "";
    if (!BACKEND_URL) return;
    if (kind === "join") {
      const code = (params.get("code") || params.get("join") || "").replace(/[^A-Za-z0-9-]/g, "");
      if (!code) return;
      writeJSON(STORAGE_KEYS.pendingJoin, code);
      if (account) {
        showToast("מצטרפים לרשימה המשותפת…", 8000);
        processPendingJoin();
      } else {
        openWelcome(null, "main", { invite: true });
      }
    } else if (kind === "pair") {
      const code = (params.get("pair") || params.get("code") || "").replace(/\D/g, "");
      if (code.length !== 6) return;
      if (account) {
        showToast("המכשיר הזה כבר מחובר לחשבון ✓", 3500);
        return;
      }
      openWelcome("מחברים את המכשיר לחשבון שלכם…", "link");
      $.linkCodeInput.value = code;
      linkDevice(code);
    }
  }

  // Profile: saving the account, sign-in methods, password, test push, deletion
  $.saveWithEmailBtn.addEventListener("click", openAddEmail);
  $.addPasswordBtn.addEventListener("click", openAddEmail);
  $.changePasswordBtn.addEventListener("click", openChangePassword);
  wireSheet($.passwordOverlay, $.closePasswordBtn);
  wireSheet($.testerOverlay, $.closeTesterBtn);
  $.testerYesBtn.addEventListener("click", acceptTesterCard);
  $.testerNoBtn.addEventListener("click", () => {
    const asked = testerCardMode === "ask";
    hideTesterCard();
    if (asked) showToast("אפשר להצטרף בכל רגע דרך ״פרופיל״", 4000);
  });
  $.testerRow.addEventListener("click", openTesterRow);
  $.testerForm.addEventListener("submit", (e) => { e.preventDefault(); sendTester(); });
  $.passwordForm.addEventListener("submit", (e) => {
    e.preventDefault();
    changePassword();
  });
  $.notifyTestBtn.addEventListener("click", sendTestNotification);
  $.shareAppBtn.addEventListener("click", shareApp);
  $.deleteAccountBtn.addEventListener("click", deleteOwnAccount);
  $.signOutOthersBtn.addEventListener("click", signOutOtherDevices);

  // Sign-in page
  $.closeWelcomeBtn.addEventListener("click", closeWelcome);
  $.authBackBtn.addEventListener("click", authBack);
  $.skipWelcomeBtn.addEventListener("click", () => {
    const inviteAsGuest = !account && $.welcomeOverlay.dataset.invite === "1" && readJSON(STORAGE_KEYS.pendingJoin, null);
    closeWelcome();
    if (inviteAsGuest) joinAsNewUser();
  });
  $.emailSignupBtn.addEventListener("click", () => openEmailPanel("register"));
  $.emailLoginBtn.addEventListener("click", () => openEmailPanel("login"));
  $.authTabRegister.addEventListener("click", () => setEmailMode("register"));
  $.authTabLogin.addEventListener("click", () => setEmailMode("login"));
  $.emailForm.addEventListener("submit", (e) => {
    e.preventDefault();
    submitEmailForm();
  });
  $.forgotBtn.addEventListener("click", openForgot);
  $.forgotSendBtn.addEventListener("click", sendResetCode);
  $.forgotEmailInput.addEventListener("keydown", (e) => { if (e.key === "Enter") sendResetCode(); });
  $.resetSubmitBtn.addEventListener("click", submitReset);
  $.resetPasswordInput.addEventListener("keydown", (e) => { if (e.key === "Enter") submitReset(); });
  $.forgotResendBtn.addEventListener("click", () => {
    setWelcomeStatus("");
    showForgotStep("email");
  });
  $.showLinkPanelBtn.addEventListener("click", () => {
    showAuthPanel("link");
    setTimeout(() => $.linkCodeInput.focus(), 60);
  });
  $.linkCodeInput.addEventListener("keydown", (e) => { if (e.key === "Enter") linkDevice(); });
  $.linkDeviceBtn.addEventListener("click", () => linkDevice());
  // Show / hide a password field.
  document.addEventListener("click", (e) => {
    const toggle = e.target.closest("[data-pw-toggle]");
    if (toggle) {
      const input = el(toggle.dataset.pwToggle);
      const show = input.type === "password";
      input.type = show ? "text" : "password";
      toggle.setAttribute("aria-pressed", String(show));
      toggle.setAttribute("aria-label", show ? "הסתרת הסיסמה" : "הצגת הסיסמה");
      return;
    }
    if (e.target.closest("[data-google-native]")) GoogleAuth.signInNative();
  });
  // Privacy page: in the app, open the public page in the system browser.
  [el("privacyLink"), $.profilePrivacyLink].forEach((link) => link.addEventListener("click", (e) => {
    if (!Native.isApp || !PUBLIC_URL) return;
    e.preventDefault();
    openExternalUrl(PUBLIC_URL + "privacy.html");
  }));

  /* ---------- AI Fridge Vision ---------- */
  function openFridgeVision() {
    if (!account) {
      openWelcome("צרו חשבון כדי להשתמש ב-AI Chef ובזיהוי המקרר. הפריטים שכבר ברשימה יישמרו.");
      return;
    }
    openSheet($.fridgeOverlay);
  }

  async function onFridgePhoto(input) {
    const file = input.files && input.files[0];
    input.value = ""; // picking the same photo again must fire "change" again
    closeSheet($.fridgeOverlay);
    if (!file) return;
    let image;
    try {
      image = await window.FridgeVision.prepareImage(file);
    } catch (e) {
      showToast("לא הצלחנו לקרוא את התמונה. נסו תמונה אחרת.", 3500);
      return;
    }
    // The answer streams into the AI Chef chat, so show it there.
    switchTab("ai");
    AIChat.sendPhoto(image, window.FridgeVision.QUESTION);
  }

  $.fridgeBtn.addEventListener("click", openFridgeVision);
  wireSheet($.fridgeOverlay, $.closeFridgeBtn);
  $.fridgeCameraBtn.addEventListener("click", () => $.fridgeCameraInput.click());
  $.fridgeUploadBtn.addEventListener("click", () => $.fridgeUploadInput.click());
  $.fridgeCameraInput.addEventListener("change", () => onFridgePhoto($.fridgeCameraInput));
  $.fridgeUploadInput.addEventListener("change", () => onFridgePhoto($.fridgeUploadInput));

  /* ---------- Init ----------
   * LocalDB loads the device's lists and outbox from IndexedDB into memory first
   * (typically a few milliseconds); from then on every read is synchronous.
   */
  function boot() {
    takeLinkParamsFromUrl();
    loadState();
    applyTheme(document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark");
    QuickAdd.seed(items, historyKey());
    AIChat.init({
      backendUrl: BACKEND_URL,
      getToken: () => (account ? account.token : null),
      isOwner: () => isOwnerAccount(),
      getListNames: () => items.filter((i) => !i.bought).map((i) => i.name),
      isInList: (name) => !!findOpen(name),
      // Prefer this device's own categorizer (it knows the user's corrections); the model's guess fills gaps.
      addItem: (spec) => !!addNamed({
        name: spec.name,
        quantity: spec.quantity || "",
        category: Categories.categorize(spec.name) === "misc" && Categories.MAP[spec.category] ? spec.category : undefined,
      }),
      showToast,
      onNeedAccount: () => openWelcome("צרו חשבון כדי להשתמש בעוזר החכם ולסנכרן את הרשימות. הפריטים שכבר ברשימה יישמרו."),
    });
    $.appVersion.textContent = `רשימת קניות ${(window.APP_CONFIG && window.APP_CONFIG.APP_VERSION) || ""}${Native.isApp ? " · Android" : ""}`;
    setViewMode(viewMode);
    renderAccountUI();
    renderNotifySetting();
    setupVoice();
    GoogleAuth.refreshConfig();

    const hasInvite = BACKEND_URL && !!readJSON(STORAGE_KEYS.pendingJoin, null);
    if (account) {
      sync = startSync();
      sync.start();
      if (pendingPair) showToast("המכשיר הזה כבר מחובר לחשבון ✓", 3500);
      else if (hasInvite) showToast("מצטרפים לרשימה המשותפת…", 8000);
    } else if (pendingPair) {
      // Opened a ?pair=CODE link from a signed-in device: connect without typing.
      openWelcome("מחברים את המכשיר לחשבון שלכם…", "link");
      $.linkCodeInput.value = pendingPair;
      linkDevice(pendingPair);
    } else if (hasInvite) {
      openWelcome(null, "main", { invite: true });
    } else if (BACKEND_URL && !readJSON(STORAGE_KEYS.welcomeSeen, false)) {
      openWelcome();
    }

    // Back in the supermarket after the phone killed the app: reopen the list, not the dashboard.
    const lastView = readJSON(STORAGE_KEYS.lastView, null);
    if (account && pendingOpenList && lists.some((l) => l.listId === pendingOpenList)) {
      openListFromNotification(pendingOpenList);
    } else if (lastView && lastView.view === "lists" && Date.now() - lastView.at < LAST_VIEW_TTL_MS && !hasInvite && !pendingPair) openShop();
    else renderHome();

    notePlayApp();
    // The Android app ships its files inside the APK; updates come from the store, not a service worker.
    if (window.PWAUpdate && !Native.isApp) window.PWAUpdate.register("sw.js");
    if (account) {
      requestPersistentStorage();
      maybeHintIosHomeScreen();
      maybeInviteTester(); // only accounts that were here before this visit, never someone who just signed up
    }

    booted = true;
    if (earlyAppLink) handleAppLink(earlyAppLink);
    if (Native.isApp && appPlugin && appPlugin.getLaunchUrl) {
      Promise.resolve(appPlugin.getLaunchUrl()).then((r) => r && handleAppLink(r.url)).catch(() => {});
    }
  }

  // Not over the welcome screen (it lands on a first visit, right when people are deciding
  // how to sign in): hold it until that screen is closed.
  function showOfflineReady() {
    if (isOpen($.welcomeOverlay)) { offlineReadyPending = true; return; }
    offlineReadyPending = false;
    toast({ text: "האפליקציה שמורה במכשיר — עובדת גם בלי קליטה בסופר", icon: "📶", ms: 4000 });
  }
  window.addEventListener("pwa:offline-ready", showOfflineReady);

  /*
   * The account exists only in this device's storage (there are no passwords), so the
   * browser evicting it is how people "get logged out" and end up on a new account.
   * Ask for persistent storage: Chromium decides silently (no prompt), so ask there
   * even in a normal tab; Firefox would show a prompt, so only in the installed app.
   */
  const isStandalone = () => !!(window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) || navigator.standalone === true;
  /*
   * Installed (home screen or Google Play): no pinch or double-tap zoom, like any other
   * app (.as-app in style.css). On the website zooming stays, for whoever needs it.
   */
  if (isStandalone() || inPlayApp || Native.isApp) document.documentElement.classList.add("as-app");

  function requestPersistentStorage() {
    if (Native.isApp || !navigator.storage || !navigator.storage.persist) return;
    if (/Firefox\//.test(navigator.userAgent) && !isStandalone()) return;
    navigator.storage.persisted().then((yes) => yes || navigator.storage.persist()).catch(() => {});
  }

  /*
   * iPhone/iPad Safari erases a website's storage after 7 days without a visit, which
   * signs the account out for good. Added to the home screen it's exempt: say so, once
   * every two weeks, to signed-in users still using it as a website.
   */
  const IOS_HINT_KEY = "shoppingList.iosHomeHint.v1";
  function maybeHintIosHomeScreen() {
    const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    if (!ios || !account || Native.isApp || isStandalone()) return;
    const last = readJSON(IOS_HINT_KEY, 0);
    if (Date.now() - last < 14 * 24 * 60 * 60 * 1000) return;
    writeJSON(IOS_HINT_KEY, Date.now());
    setTimeout(() => toast({
      key: "ios-hint",
      icon: "📲",
      ms: 12000,
      text: "ב-Safari החשבון נמחק אחרי שבוע בלי כניסה. כדי לשמור אותו: שיתוף ← ״הוספה למסך הבית״.",
    }), 4000);
  }

  Promise.all([LocalDB.ready.catch(() => {}), AccountStore.restore()]).then(boot, boot);
})();
