# 🛒 Shopping List PWA + Android app

An offline-first shopping list (Hebrew, RTL, dark Listonic-style UI) with multiple real-time shared lists, a Gemini-powered meal-planning assistant, smart supermarket sorting, quick-add, voice input and in-app update prompts.

- **Frontend:** vanilla JS, served from GitHub Pages, and wrapped as a native Android app with **Capacitor**
- **Backend:** Node.js + Express + Socket.io + libSQL/**Turso** (hosted SQLite; a local file in development), hosted on Render
- **AI:** Google Gemini via its REST API (`/api/ai/chat`)

## Features

| | |
|---|---|
| **Dashboard + shopping view** | The app opens on a **dashboard** (🏠). On a phone it shows only the active list (progress ring, preview, big *המשך לקנות* button), with family sharing as a compact badge in the header and a floating **+** that opens the list ready to type a new item. From 700px wide the dashboard adds the family-sharing card, AI Chef shortcuts and all your lists. The **shopping view** is a distraction-free full-screen mode: a one-row header (back, list name, sync dot, ⋮ options), search + aisle toggle, the list, and the add bar on the bottom edge. Templates, aisle order, members, clear and reset live in the ⋮ sheet. Back gesture / Android back returns to the dashboard; reopening the app within 30 minutes of shopping goes straight back to the list. The floating dock (a side rail on desktop) has 🏠 *Home*, ✦ *AI Chef*, 📋 *Lists* (all lists, new/join, invite, templates, aisle order) and 👤 *Profile*. |
| **AI assistant** | Chat with Gemini about meals, recipes, what's in season, budget shopping. Suggested products come back as cards with **הוסף לרשימה** per item and **הוסף הכל** per recipe. Quick-prompt chips, voice questions, and the open items on your list are sent as context so it doesn't suggest what you already have. Signed-in users only. |
| **Item icons** | Every item gets an emoji from its name (“חלב” → 🥛, “לחם” → 🍞, “עגבניה” → 🍅), falling back to its section's icon. |
| **Checked items drawer** | Checked items collapse into a *פריטים שסומנו (n)* drawer at the bottom of the list, with a 🧹 clear button. A search always shows its checked matches. |
| **Multiple lists** | Create lists (“קניות שבועיות”, “בית מרקחת”, “ארוחת שבת”…), switch from the title in the header, rename or delete them. A 🗑️ beside each list (Lists tab and the list switcher) deletes a list of yours or leaves someone else's, after a confirm; hidden when only one list is left. |
| **Sharing** | One tap opens the phone's share sheet (`navigator.share`, or the native sheet in the Android app), with **WhatsApp**, **SMS** and **copy link** buttons as fallbacks. The link (`…/join/?code=ABCD2345`) joins the list automatically. Someone without an account gets one created on the spot (named *אורח/ת*, and the app prompts them to set their name), so joining takes no typing. Members, joins, renames and deletions sync live. |
| **Device pairing** | Profile → *חיבור מכשיר נוסף* shows a one-time **6-digit code** (valid 5 minutes). Type the digits on the new phone under *יש לי חשבון במכשיר אחר*. No IDs or tokens are ever shown in the UI. |
| **Quantity & notes** | Free-text quantity (“3”, “1 ק״ג”, “2 חבילות”) and notes (“אורגני בלבד”). Tap an item to edit. The row shows a small quantity pill and a one-line note. |
| **Smart categories** | 11 supermarket sections, auto-detected from the name. The head noun wins (“מיץ תפוזים” → drinks), and corrections you make are remembered. |
| **Store layout** | 🧭 toggle groups the list by aisle along a walking path: produce first, chilled and frozen last so they stay cold. ⚙️ reorders the aisles for your store. |
| **Quick add** | Chips above the input while typing, plus a ⚡ drawer. Ranked by how often and how recently you added each item, favoring items from the current list. |
| **Undo** | Deleting an item (swipe or the editor) and adding several at once (typing a comma list, voice) show a toast with **ביטול** for 5 seconds. Deletes in a row undo together, each item back in its place. |
| **Offline-first** | Lists and the outbox live in **IndexedDB** (`local-db.js`): read from memory, written in one batched transaction after the frame that shows the change, so checking an item off is instant. Every change is queued and replayed on reconnect; the queue folds redundant ops (check/uncheck, add-then-delete, repeated edits) so a long offline stretch replays fast. The service worker precaches the whole app shell, so it opens with no reception at all. The header shows *מחובר* / *מסנכרן 3…* / *לא מקוון · 3 ממתינים*. |
| **Voice** | 🎤 → “תוסיף שני קילו עגבניות, חלב ונייר טואלט” → three items (with “2 ק״ג”), with an **undo** button. |

Typed input understands quantities too: `2 חלב`, `חלב x2`, `חצי קילו גבינה`, and comma-separated lists.

## Project structure

```
shop app/
├── index.html              # UI: dashboard, shopping view, AI / Lists / Profile tabs, dock, FAB, sheets, update banner
├── style.css               # glassmorphism design system: dark (default) + light tokens
├── app.js                  # state, rendering (keyed DOM patching), actions, sync wiring, dashboard + views
├── local-db.js             # IndexedDB key-value store (memory-first reads, batched writes, localStorage fallback)
├── ai-chat.js              # AI assistant tab: chat UI, cold-start-aware /api/ai/chat client, "add to list" cards
├── join/index.html         # invite deep link (…/join/?code=X) -> app with ?join=X
├── install/               # the link to send people so they install the app (…/install/)
├── categories.js           # supermarket sections, auto-categorize, item emojis, default walking order
├── item-parser.js          # "2 ק״ג עגבניות" and dictated lists -> items
├── quick-add.js            # purchase history + frequency/recency ranking
├── voice.js                # Web Speech API wrapper
├── socket-client.js        # SyncClient: reconnection, persisted outbox, id remapping
├── pwa-update.js           # SW registration + "new version available" banner
├── sw.js                   # service worker (versioned precache, SKIP_WAITING)
├── config.js               # BACKEND_URL
├── admin.html / admin.js   # hidden admin dashboard (developer only)
├── vendor/socket.io.min.js # Socket.io client (same-origin, so it works offline)
├── fridge-vision.js        # AI Fridge Vision: camera/gallery photo -> Gemini-ready payload (stub)
├── tests/parser.test.js    # categorizer + parser tests:  node tests/parser.test.js
├── .github/workflows/deploy.yml  # Pages deploy; stamps a new version into sw.js
├── render.yaml             # Render blueprint for the backend
├── package.json            # Capacitor dependencies + build scripts (the web app itself has no build)
├── capacitor.config.json   # Android shell: app id, splash, system bars
├── scripts/build-web.js    # copies the frontend into www/ for Capacitor
├── android/                # generated Capacitor Android project (Android Studio opens this)
└── server/
    ├── server.js           # Express app, CORS, /health, /api/register, /api/me
    ├── ai.js               # /api/ai/chat: Gemini call with model fallback + retries, auth, rate limit
    ├── pairing.js          # /api/pair: 6-digit device pairing codes
    ├── sockets.js          # Socket.io auth + events
    ├── admin.js            # /api/admin/* (login, health, users, lists, AI reports, cleanup, export)
    ├── db.js               # libSQL/Turso schema, additive migrations, queries
    └── test/               # end-to-end socket tests:  npm test  (server must be running)
```

## How it works

### Identity

`POST /api/register { username }` returns three things:

| Value | Public? | Purpose |
|---|---|---|
| `userId` (UUID v4) | internal | Identifies the user; never shown in the app |
| `token` (256-bit random) | ❌ secret | Authenticates the socket and API calls; never shown in the app |
| `listId` | – | Your first list, created with the account |

The server stores only a SHA-256 hash of the token. Tokens never expire: a device stays signed in until it signs out. The Android app also keeps the account in its own storage (`AccountStore`, a local plugin over SharedPreferences, included in Android's app backup), so a cleared WebView doesn't sign it out.

An account made this way (a *guest*: a name only) has no way back in from another device. The sign-in page (`#welcomeOverlay`, full screen) offers the ways that do, and Profile asks guests to save their account with one of them:

| Endpoint (`/api/auth`) | |
|---|---|
| `GET /config` | `{ googleClientId, passwordReset }` (whether reset emails can be sent) |
| `POST /google { credential }` | Sign in with Google (below) |
| `POST /register { name, email, password }` | A new account (201). With the Bearer token of an account that has no email sign-in yet (a guest, or a Google account), adds it to that account instead: same account, same token, `upgraded: true`. `EMAIL_TAKEN` (409), `INVALID_EMAIL`, `PASSWORD_TOO_SHORT` (< 8), `NAME_REQUIRED` |
| `POST /login { email, password }` | `INVALID_CREDENTIALS` (401) for a wrong email or password alike |
| `POST /password/forgot { email }` | Emails a 6-digit code (15 minutes, 5 tries). Same answer with or without an account. 501 `RESET_DISABLED` without `BREVO_API_KEY` |
| `POST /password/reset { email, code, password }` | Sets the password and signs in. `INVALID_CODE` |
| `POST /password/change { currentPassword, newPassword }` *(Bearer)* | |
| `GET /account` *(Bearer)* | `{ user, account }` |
| `DELETE /account { confirm: true }` *(Bearer)* | Deletes the account: lists shared with others pass to the member who joined first, lists of its own are deleted |

Sign-in answers are `{ token, user, account: { loginEmail, hasPassword, googleLinked, googleEmail }, lists, created, merged }`; the socket's `session` event carries the same `account`. Signing in on a device that is on a guest account merges the guest into the account signed in to (keeping the device's token), so a list joined from an invite comes along; a device on another real account switches accounts instead. Passwords are stored as scrypt hashes (N=16384, r=8, p=1). Rate limits: login 20 failures per IP / 8 per email per 15 minutes, register 10 per IP per hour, reset codes 3 per email per hour.

### Device pairing

| Endpoint | |
|---|---|
| `POST /api/pair/start` *(Bearer token)* | `{ code: "123456", expiresAt, ttlMs }`. A new code replaces the account's previous one. |
| `POST /api/pair/redeem { code }` | `{ token, user, lists }`, or 404 `INVALID_CODE` |

Because the database only has the token's hash, the code carries the signed-in device's token **in server memory**. Codes are single use, expire after 5 minutes, and vanish on a restart. Wrong guesses are limited to 8 per IP and 60 in total per 10 minutes, so the million-code space can't be swept within a code's lifetime. A `…/?pair=123456` link still works: opening it on a device without an account signs it in automatically, and on a device that's already signed in it does nothing.

### Invite deep links

**Install link.** Send people `…/install/` (or tap *Profile → שיתוף האפליקציה*). The page has a WhatsApp link preview and one big install button. In Chrome and Samsung Internet the button opens the browser's own install dialog. Chrome offers that only after the visitor has tapped the page and spent about 30 seconds on the site, so until then the button shows the two menu taps instead (⋮ → *התקנת האפליקציה*). On iPhone the page shows the *Add to Home Screen* steps, and inside Facebook/Instagram-style in-app browsers it offers to open the link in Chrome (or Safari). Opened inside the installed app, it goes straight to the app. The service worker never swaps it for the app shell.

`…/join/?code=ABCD2345` is served by `join/index.html`, which has link-preview meta tags for WhatsApp/SMS and forwards to `…/?join=ABCD2345`. For installed users the service worker does that redirect itself. On Android the page instead offers **פתיחה באפליקציה**: an `intent://` link to `shoppinglist://join?code=…` that opens the Android app (falling back to the web app when it isn't installed), so the invite joins the account the app is signed in to rather than a new one in the browser. The app also handles `shoppinglist://pair?code=123456`. Without an account, an invite opens the sign-in page with the invite on top (signing in joins the list; *join as a guest* is one tap). The app then joins as soon as the socket is online. You can also paste a whole link (or just the code) in *My lists → join*.

### Data model (SQLite dialect, stored in Turso)

- `users(user_id, username, token_hash, created_at, last_seen_at, email, google_sub, avatar_url, login_email, password_hash)` — `email` is a verified email (owner claim or Google); `login_email` + `password_hash` are the email sign-in
- `password_resets(email, code_hash, expires_at, attempts)` — pending *forgot password* codes
- `user_tokens(token_hash, user_id, created_at)` — extra device tokens of an account, filled when one account is merged into another (owner recovery)
- `lists(list_id, owner_id, name, share_code, created_at)`
- `list_members(list_id, user_id, joined_at)` is the members array, stored as a join table
- `items(item_id, list_id, text, category, quantity, notes, is_completed, added_by, created_at, updated_at)`

`db.js` connects to Turso when `TURSO_DATABASE_URL` is set, otherwise to `server/data/shopping.db`. It migrates older databases on startup with additive `ALTER TABLE`s only. The old integer `qty` becomes the text `quantity`, and the migration is safe to re-run.

### Socket events

Client → server calls all take an ack callback `{ ok, error? }`.

| Client emits | Server sends |
|---|---|
| `join:list { listId }` | `list:state { list, items }` to the caller |
| `list:create { listId, name }` | `lists:updated` to your devices |
| `list:rename { listId, name }` *(owner)* | `list:members` (includes `name`), `lists:updated` |
| `list:delete { listId }` *(owner)* | `list:removed { reason: "deleted" }` to every member |
| `list:share_code { listId, regenerate? }` | ack `{ code }`; only the owner can regenerate |
| `list:join_by_code { code }` | `list:member_joined`, `list:members`, `lists:updated` |
| `share:list { listId, targetUserId }` *(owner)* | `list:shared_notification` to the target, `list:members`, `lists:updated` |
| `list:remove_member { listId, userId }` | `list:removed { reason }` to that user, `list:members`. The owner can leave a shared list: it passes to the member who joined first (`list:owner_changed { reason: "left" }` to them, ack `{ newOwnerId }`) |
| `list:transfer_owner { listId, userId }` *(owner)* | `list:owner_changed { reason: "transferred", from }` to the new owner, `list:members`, `lists:updated` |
| `list:claim_owner { listId }` | Only when the owner hasn't been seen for 7 days (`list.ownerInactive`); then the caller becomes the owner |
| `item:add { listId, item }` | `item:added`, or ack `{ mergedInto }` for a duplicate (see below) |
| `item:update { listId, itemId, changes }` | `item:updated`; only the fields you send change |
| `item:toggle { listId, itemId, isCompleted }` | `item:toggled` |
| `item:delete { listId, itemId }` | `item:deleted` |
| `item:clear_completed` / `list:reset { listId }` | `item:cleared { itemIds }` |
| `user:rename { username }` | `list:members` |

`list:state` and `list:members` include `ownerInactive`. The admin dashboard can also merge an account into another one (*מיזוג לחשבון…*), which moves its lists, ownership and devices: the repair for someone who lost their account and came back on a new one.

Every write checks list membership. Nobody can end up with zero lists: you can't delete or leave your only list, and a user removed from their last list gets a fresh one. Wrong invite codes are rate-limited per user (10 per 10 minutes).

**Backward compatibility:** clients still running v1 (before they tap *Update*) keep working. The server still accepts `item:update_qty` and integer `qty`, and it sends `qty` alongside `quantity`.

### Offline-first sync and conflicts

- Every change applies to the screen immediately and goes into a **persisted outbox** (`localStorage`). The outbox is sent in order, with acks, whenever the socket is up. It survives reloads, dead zones and Render cold starts.
- Replays are safe: ids are generated on the client, adds are idempotent, and toggles and edits send absolute values.
- **Field-level edits:** `item:update` sends only the changed fields. So if one person changes the quantity while another adds a note, both edits survive.
- **Duplicate merge:** two people add “חלב” while offline. The second add to reach the server is merged into the existing open item instead of creating a duplicate. The server answers `{ mergedInto }`, and the client points its queued edits and check-offs for that item at the surviving id, then shows a toast.
- **Edits to deleted items** are ignored (`{ missing: true }`). Ops for a list you were removed from are dropped, and the client re-syncs.
- While the outbox holds unacknowledged changes for an item, echoes for that item are ignored, so the screen doesn't flicker. After the flush, a fresh `list:state` settles everything.
- List management (create, rename, delete, invite, join) needs a connection and says so when offline. Item actions all work offline.

### Cold starts and sign-out rules

The server listens right away and connects to the database in the background, retrying until it answers. The app only signs out on a **confirmed** answer from the database:

| Handshake result | `err.data.code` | App behaviour |
|---|---|---|
| Token not in the database | `INVALID_TOKEN` (message `unauthorized`) | Sign out, keep items as a local list |
| Account blocked | `USER_BANNED` | Sign out |
| Database not connected yet / query failed | `SERVER_UNAVAILABLE` (message `server_unavailable`) | Stay signed in, show *השרת מתעורר*, retry with backoff |
| Network error / timeout | – | Stay signed in, Socket.io retries |

Server-side failures during a call answer `{ ok: false, retryable: true }`. The outbox keeps those operations and retries them, and a failed `join:list` never makes the app forget a list.

A device that already has items never loses them to an empty server answer. If the server reports a list as empty while the device's cached copy has items (cleared from another device, or server data lost), the app shows them as cleared but offers **שחזור** to put the device's copy back. An empty `lists` array from the server is ignored, since every account always has at least one list.

### AI assistant

`POST /api/ai/chat` with `Authorization: Bearer <device token>` and `{ message, history: [{ role: "user"|"model", text }], listItems: ["חלב", …] }` returns:

```json
{ "reply": "conversational Hebrew text",
  "sections": [{ "title": "שקשוקה", "items": [{ "name": "ביצים", "quantity": "6", "category": "dairy" }] }] }
```

- Gemini is called with a system prompt (Hebrew meal-planning and shopping expert, today's date in Israel for seasonality) and a JSON `responseSchema`, so the product list is structured, not parsed out of prose. The server cleans the answer anyway: unknown categories become `misc`, duplicates and empty sections are dropped.
- Only registered users can call it, with **40 questions per user per hour**, so the API key can't be drained anonymously.
- Every app start begins with a fresh chat: the conversation is kept in memory only, and the last 12 turns are sent as history. **שיחה חדשה** in the tab header clears it (even mid-answer), leaving just the suggestion cards.
- **Resilient Gemini client:** on startup the server lists the models the key can use. The Render log then shows either `[ai] Gemini key OK — … using <model>` or the exact reason it failed. Each question tries `GEMINI_MODEL`, then `gemini-flash-latest`, `gemini-2.5-flash`, `gemini-2.0-flash`, and then **every Flash model the key's model list reports** (newest stable first), up to 5 models. A model that answers "not found" is skipped from then on. Transient failures (503 "overloaded", 500, timeouts, malformed JSON) are retried with backoff. If Gemini rejects the JSON schema, the question is retried without it, since the prompt also spells out the format. Everything fits in a 45-second budget. Failed calls don't count against the user's hourly limit.
- **Quota (429):** Gemini's quotas are per model. On a 429 the model rests for Gemini's `retryDelay` (default 60 s), and after a **2-second pause** the question goes to the next model, ending with lite models (`gemini-flash-lite-latest`, `gemini-2.5-flash-lite`), which have separate, larger free quotas. That's at most 2 quota fallbacks per question, and transient errors get one retry per model. While every model is resting, the server answers at once without calling Gemini. The app shows *מכסת ה-AI הזמנית התמלאה. נסו שוב בעוד דקה.*, and the send button locks for 3 s after each question so a double tap can't fire two requests. `gemini-1.5-flash`, `gemini-2.0-flash-lite` and `gemini-1.5-pro` are tried first only if the key's model list still offers them (Google retired the 1.5 models).
- **Errors say why:** `AI_DISABLED` (no key), `INVALID_TOKEN`, `RATE_LIMITED` (our 40/hour), `AI_QUOTA` (Gemini's quota), or `AI_FAILED` with a `reason` (`invalid_key`, `forbidden`, `model_not_found`, `overloaded`, `timeout`, `bad_response`). The app shows a specific Hebrew message for each.
- **Google Play testers** (`server/testers.js`): while the owner has the invitation switched on in the dashboard, signed-in Android users get a card on the home screen. "אני רוצה לעזור" sends their Gmail address (`POST /api/testers { email }`, table `tester_requests`); the owner copies the addresses into the testers' Google Group (Google has no API for that) and marks them as added, and the card comes back with the install link. "לא עכשיו" brings it back once, after 4 days; a row in the profile stays for joining later. Not shown where the Play version was already opened. When a volunteer opens the version installed from Google Play (referrer `android-app://…`), the app calls `POST /api/testers/opened` and the dashboard shows "התקין ✓" and the last time they opened it. Addresses are deleted with the account and after 180 days.
- **Report an answer** (Google Play's AI-generated content policy): every AI answer has a quiet **🚩 דיווח** button. It opens a dialog with a reason (offensive / wrong / unsafe / other) and an optional note, and sends `POST /api/ai/report { reason, note, question, answer }` (Bearer token, 20 reports per user per hour, works even when Gemini is off). Reports land in the `ai_reports` table and in the dashboard's **דיווחים על AI Chef** table, where **✓ טופל** deletes one. They're deleted with the account, and automatically after 180 days.
- **Cold start:** while Render wakes up (network errors, proxy 502/503/504, `SERVER_UNAVAILABLE`), the chat shows *השרת מתעורר, מיד מתחברים…* and keeps retrying for up to ~100 s instead of failing.
- **Diagnose in production:** `GET /api/ai/status` returns `{ enabled, ok, model, tryOrder, availableFlash, notFound, reason, lastError: { reason, detail, model }, checkedAt }` (no secrets; any key in Gemini's error text is redacted). Add `?refresh=1` to re-run the key check (at most once a minute). Failed answers also carry `reason` and Gemini's own `detail`, which the chat shows under the Hebrew error. A missing key answers `AI_DISABLED` with the message *מפתח GEMINI_API_KEY חסר בשרת (Render)*. If `reason` is `invalid_key`, re-paste `GEMINI_API_KEY` in Render (surrounding spaces and quotes are stripped automatically).

### Admin dashboard

`admin.html` isn't linked from the app. Log in with the admin email and `ADMIN_SECRET_KEY`. You get a 12-hour HMAC-signed session token, stored in `localStorage` and sent as `Authorization: Bearer …`. Failed logins are limited to 5 per 15 minutes per IP.

#### Limits and the security log

Sign-ups, sign-ins, reset codes, device codes, invite lookups and admin logins are limited per visitor (`server/rate-limit.js`). On Render `req.ip` is a proxy address shared by many visitors, so the visitor's address comes from Cloudflare's `CF-Connecting-IP`, through `clientIp()`: use that, never `req.ip`. Where only failures count, a try is counted before it is checked and taken back afterwards, so guesses sent all at once are limited too.

Wrong passwords, limits reached and admin sign-ins are written to the server log (Render → Logs, search `[security]`). A source is shown as a short tag that changes on every restart; addresses and emails are never logged, as the privacy policy promises.

#### Roles (RBAC)

There are two roles: `owner` (בעלים) and `user` (חבר). An account is the owner only when its **verified** email equals `ADMIN_EMAIL` (default `eliyamistriel1234@gmail.com`). Accounts are name-only, with no passwords, so an email is never accepted from user input alone. It is stored on an account only by `POST /api/admin/claim-owner`, which also requires `ADMIN_SECRET_KEY`. Emails are compared trimmed and case-insensitively everywhere. Every user object the server returns carries `role` and `isAdmin`, but never the email.

**Sessions never expire on the server.** An app account is a random token kept in the device's storage. "Getting logged out" means the device lost that storage: browser eviction, iPhone Safari's 7-day limit for sites not added to the home screen, "clear site data", or opening a link in a different browser. The device then starts over on a new account. The app reduces this by requesting persistent storage (`navigator.storage.persist()`) and by telling iPhone Safari users to add the app to the home screen.

**Owner recovery.** If the owner account still exists when `claim-owner` is called from a *different* account, that account is **merged into** the owner account instead of the role moving onto it. Its lists, memberships and items move over, its auto-created empty list is dropped, and its device tokens become tokens of the owner account (stored in `user_tokens`), so the device stays signed in, now as the original owner with their lists and list ownership. Without this, the role used to move onto the new, empty account while the original lists stayed owned by an account nobody could reach. For an account lost *before* this existed, the dashboard's users table has **מיזוג לבעלים** (`POST /api/admin/users/:id/merge`), which folds the old account into the current owner account.

In the app, tap the version line at the bottom of Profile 5 times to open *כניסת בעלים*. The owner sees a gold *בעלים* badge and a *כלי בעלים* section; everyone else sees *חבר* and no admin UI at all.

Every `/api/admin/*` route except `check`, `login` and `claim-owner` is behind `requireAdmin` in `server.js`. It accepts a dashboard session token or the owner account's token. Missing or unknown credentials get `401`; a valid account that isn't the owner gets `403 { code: "FORBIDDEN" }`.

| Endpoint | |
|---|---|
| `POST /api/admin/login` | `{ email, secretKey }` → `{ token, expiresAt }` |
| `POST /api/admin/claim-owner` | app account token + `{ email, secretKey }` → `{ user, session, recovered }`; makes that account the owner, or merges it into the existing owner account (`recovered: true`, plus `lists`) |
| `POST /api/admin/users/:id/merge` | `{ intoUserId? }` (default: the owner account) → folds that account into the target; its devices stay signed in as the target |
| `POST /api/admin/session` | owner account token → a fresh dashboard session (used by Profile → לוח ניהול) |
| `GET /api/admin/health` | uptime, memory, active sockets, DB status/latency/size/counts |
| `GET /api/admin/users` · `DELETE /api/admin/users/:id` | users with last activity and list ids; deleting removes their owned lists and memberships and disconnects them |
| `GET /api/admin/lists` · `DELETE /api/admin/lists/:id` | lists with item/member counts; members are evicted live |
| `POST /api/admin/cleanup` | permanently deletes items checked more than 14 days ago |
| `GET /api/admin/testers` · `POST /api/admin/testers/open { open }` · `POST /api/admin/testers/added { userIds }` · `DELETE /api/admin/testers/:id` | people who offered to test on Google Play, the switch for the invitation, marking who was added to the testers' group |
| `GET /api/admin/ai-reports` · `DELETE /api/admin/ai-reports/:id` | AI Chef answers people reported (newest first, with the reporter's name); deleting marks one handled |
| `GET /api/admin/export` | full JSON backup of every table (includes token hashes, so keep it private) |

### Sign in with Google

`POST /api/auth/google { credential }` (optionally with the device's `Authorization: Bearer <token>`) verifies the Google ID token with Google's keys (`aud` must be `GOOGLE_CLIENT_ID`) and answers `{ token, user, email, lists, created, merged }`. The Google account (`users.google_sub`) is what makes an account survive a wiped browser: signing in with it on any device returns the same account and lists. Resolution order: the account already linked to that Google id → an account holding the same verified email (an owner claimed with the secret key) → the device's current account (gets linked) → a new account. A fresh device account is merged into the linked one, so nothing on the device is lost. A Google email marked verified is stored as the account's verified email, so `ADMIN_EMAIL`'s Google account is the owner. An account that signs in with that email and a password is never taken over by Google alone (`EMAIL_HAS_PASSWORD`, 409) unless the device is signed in to it, which links Google to it. `GET /api/auth/config` serves the public client id, so it's set only on Render.

Inside the Android app Google blocks its web sign-in, so the app has its own button: the local `GoogleSignIn` plugin (`android/app/src/main/java/…/GoogleSignInPlugin.java`) asks Android's Credential Manager for a Google ID token issued for the **web** client id, and the app sends it to the same endpoint. This needs an OAuth client of type *Android* in the same Google Cloud project, with package `io.github.eliya697.shopping` and the SHA-1 of the key the APK is signed with (`cd android && ./gradlew signingReport`; the debug key differs from a release key, so add one client per key).

### Notifications (Web Push)

The Profile switch subscribes the browser (`POST /api/push/subscribe`, `/unsubscribe`, `GET /api/push/key`). When someone adds or buys items, clears a list, joins, or shares a list, `server/notify.js` pushes to the *other* members. A burst by one person on one list is batched into one notification after 8 s of quiet (30 s at most): "דנה הוסיף/ה 5 פריטים: …", or "סיים/ה את הקניות 🎉" when the last item is bought. `sw.js` shows it, even with the app closed (nothing while an app page is visible), and tapping it opens that list. Subscriptions the push service reports gone (404/410) are deleted. On iPhone, push needs the app added to the home screen (iOS 16.4+).

**Android app:** a WebView has no Web Push, so the app uses Firebase Cloud Messaging through `@capacitor/push-notifications`. The Profile switch asks for Android 13+'s notification permission, registers an FCM token and sends it as `POST /api/push/subscribe { fcmToken }` (stored as endpoint `fcm:<token>`); the server sends it through the FCM HTTP v1 API, and tapping the notification opens the list. This needs two things, both from one Firebase project: `android/app/google-services.json` in the APK build, and `FCM_SERVICE_ACCOUNT` on Render (see below). Without the JSON, `scripts/build-web.js` builds the app with push off (`NATIVE_PUSH: false`), because the plugin crashes the app when Firebase isn't configured.

### Voice input

This uses the browser's `SpeechRecognition` in `he-IL`. The mic button only appears where it's supported: Chrome, Edge, Android and Safari 14.5+, but not Firefox. The parser:
- strips command words (תוסיף / צריך / add…),
- splits on commas, “וגם” and a leading “ו” before a known item,
- reads number words and units into the quantity,
- keeps descriptive words with their item (“שמן זית”).

Multi-word items it already knows about (from your history) stay together. Note: in Chrome, speech is processed by Google's speech service.

### PWA updates

1. Each deploy through `deploy.yml` replaces `__BUILD_VERSION__` in `sw.js` with the commit SHA, so every deploy changes `sw.js`.
2. The browser installs the new worker, which **waits** (it no longer calls `skipWaiting` on install).
3. `pwa-update.js` notices (`updatefound` → `installed` while a controller exists) and shows **"🚀 גרסה חדשה זמינה! [עדכן עכשיו]"**.
4. Tapping it posts `{ action: 'SKIP_WAITING' }`. The new worker activates, `controllerchange` fires, and the page reloads once.

The app checks for updates on load, when the app returns to the foreground, and every 30 minutes. `sw.js` is fetched with `updateViaCache: 'none'` and precached with `cache: 'reload'`, so GitHub Pages' 10-minute HTTP cache can't hold an update back.

Users on the old version (cache `shopping-list-v2`) have no banner code yet, so the new worker takes over immediately **one time only**. After that, every update goes through the banner.

---

## Deployment

### 1. Deploy the backend to Render

1. Push this repo to GitHub.
2. In Render, choose **New → Blueprint**, pick the repo, and Render reads `render.yaml`.
   *Or do it by hand:* **New → Web Service** with these settings:
   - Root Directory: `server`
   - Build Command: `npm ci`
   - Start Command: `node server.js`
   - Health Check Path: `/health`
3. Environment variables:

   | Key | Value |
   |---|---|
   | `ALLOWED_ORIGINS` | `https://eliya697.github.io` (origin only, **no** `/shopping` path; comma-separate extra origins) |
   | `NODE_VERSION` | `24` |
   | `TURSO_DATABASE_URL` | `libsql://<db>-<org>.turso.io` (see below) |
   | `TURSO_AUTH_TOKEN` | the database token from `turso db tokens create` |
   | `ADMIN_SECRET_KEY` | 16+ random characters; enables `admin.html` |
   | `GEMINI_API_KEY` | from [Google AI Studio](https://aistudio.google.com/apikey); enables the AI tab |
   | `GEMINI_MODEL` | optional, defaults to `gemini-2.5-flash` |
   | `GOOGLE_CLIENT_ID` | OAuth client id (type *Web application*) from [Google Cloud Console](https://console.cloud.google.com/apis/credentials); enables *Sign in with Google*. Add `https://eliya697.github.io` and `http://localhost:5173` as Authorized JavaScript origins |
   | `VAPID_PUBLIC_KEY` / `VAPID_PRIVATE_KEY` | from `npx web-push generate-vapid-keys`; enable push notifications. Generate once and keep them: new keys drop every existing subscription |
   | `FCM_SERVICE_ACCOUNT` | push in the Android app: the Firebase project's service-account key (Firebase console → Project settings → Service accounts → *Generate new private key*), the whole JSON or its base64 |
   | `BREVO_API_KEY` | optional: an API key from [Brevo](https://www.brevo.com) (free tier) for *forgot password* emails. Render's free plan blocks SMTP, so mail goes through Brevo's HTTP API. Without it the app shows other ways back in. Brevo expires a key after 90 days without use, so the server uses it at startup and every 3 days (a read-only call, no email) and logs `[mail] Brevo key OK` or the failure. Leave *Block unknown IP addresses* off in Brevo: Render's outbound IP can change |
   | `MAIL_FROM` / `MAIL_FROM_NAME` | the sender address (verified in Brevo) and name for those emails |

   `PORT` is set by Render automatically.

   **Keep-alive:** Render's free instance sleeps after 15 idle minutes, and while it is asleep or waking up Render answers with **503** (the server's own `/api/ping` and `/health` always return `200 {"status":"ok","timestamp":…}`, accept GET and HEAD, and never touch the database). Two layers keep it awake:
   - **The server pings itself** (`server/keep-alive.js`): every 5 minutes it requests its own public URL (`RENDER_EXTERNAL_URL`, which Render sets), which counts as inbound traffic. It runs as long as the process does and restarts with it. Set `KEEP_ALIVE=off` to stop it.
   - **An external pinger wakes it** if it ever does fall asleep: point [cron-job.org](https://cron-job.org) at `https://<your-service>.onrender.com/api/ping` every 10 minutes. cron-job.org **switches a job off after about 25 failures**, so turn on its email notifications for failures and for the job being disabled.

   An always-on free service uses ~744 of the workspace's 750 free instance hours a month: keep only one free web service running in that Render workspace, or every free service there is suspended (503) until the 1st.
4. After the deploy, open `https://<your-service>.onrender.com/health` and check that it returns `{"ok":true,...}`.

> ⚠️ **Persistence:** Render's free plan has an ephemeral disk that is wiped whenever the instance spins down, so the data lives in **Turso** instead. Create the database once:
>
> ```bash
> turso auth signup            # or: turso auth login
> turso db create shopping-list
> turso db show shopping-list --url      # -> TURSO_DATABASE_URL
> turso db tokens create shopping-list   # -> TURSO_AUTH_TOKEN
> ```
>
> The schema is created automatically on first start. Without `TURSO_DATABASE_URL` the server falls back to a local file and logs a warning, and the admin dashboard shows *"קובץ מקומי"*.

### 2. Point the frontend at the backend

Edit `config.js`:

```js
BACKEND_URL: isLocal ? "http://localhost:3000" : "https://<your-service>.onrender.com",
```

With `BACKEND_URL` empty, the app runs exactly as before: local-only, with no account UI.

### 3. Deploy the frontend to GitHub Pages

1. On GitHub, go to **Settings → Pages → Build and deployment → Source** and choose **GitHub Actions** (instead of "Deploy from a branch").
2. Commit and push to `main`. The **Deploy to GitHub Pages** workflow publishes the site (without `server/`) and stamps the service worker version.
3. Open `https://eliya697.github.io/shopping/`. Every later push makes installed copies show the update banner.

### 4. Build the Android app (Capacitor)

The Android app bundles the same frontend files (no service worker; updates ship with new APKs) and talks to the same Render backend. Invite links created in the app point to the public web URL (`PUBLIC_URL` in `config.js`).

Requirements: Node 20+, [Android Studio](https://developer.android.com/studio) (it includes the Android SDK and the JDK 21 that Capacitor 8 needs).

```bash
npm install          # Capacitor packages (repo root)
npm run android      # copies the web files into www/, syncs them into android/, opens Android Studio
```

In Android Studio, press ▶ to run on a device or emulator, or use **Build → Generate Signed App Bundle / APK** for a release. Run `npm run cap:sync` after every web change.

- **Theme:** dark window and splash (`#121212`) in `android/app/src/main/res/values/styles.xml` + `colors.xml`, so the app never flashes white on launch.
- **Full screen:** no action bar, edge-to-edge (`EdgeToEdge.enable` in `MainActivity`). The page background shows behind the status bar, and Capacitor's `SystemBars` plugin passes the bar sizes to CSS as `--safe-area-inset-*`. The status-bar icon color follows the in-app theme.
- **Keyboard:** `adjustResize`, so the add bar and chat input stay above the keyboard.
- **Back button:** steps back on the sign-in page, closes the open sheet, then returns to the Lists tab, then exits.
- **Google sign-in and the saved account:** two local plugins registered in `MainActivity`: `GoogleSignInPlugin` (see *Sign in with Google*) and `AccountStorePlugin`. Install new APKs as an update over the old one (same signing key): uninstalling first erases the app's data.
- **Deep links:** `shoppinglist://join?code=…` and `shoppinglist://pair?code=…` (intent filter in `AndroidManifest.xml`, handled through the App plugin's `appUrlOpen` / `getLaunchUrl`).
- **Icons:** the generated project uses Capacitor's default launcher icon. Replace it with `npx @capacitor/assets generate` (from a 1024×1024 `assets/icon.png`) or Android Studio's *Image Asset* tool.
- **Push notifications:** in the Firebase console, add an Android app with package `io.github.eliya697.shopping`, download `google-services.json` into `android/app/` (gitignored, so it stays on your machine; the build needs it), then `npm run cap:sync`; the build prints whether push is on. Set `FCM_SERVICE_ACCOUNT` on Render from the same project.
- **Voice input** is hidden in the Android app: Android's WebView has no Web Speech API. A native speech-recognition plugin would be needed to bring it back.

## Local development

```bash
cd server && npm install && npm run dev      # backend on http://localhost:3000 (reads server/.env, see .env.example)
cd server && npm test                        # Gemini client tests (fake Gemini) + socket/API/pairing tests against the running backend
node tests/parser.test.js                    # parser/categorizer tests
python -m http.server 5173                   # frontend on http://localhost:5173
```

On `localhost` / `127.0.0.1` the app talks to `http://localhost:3000` automatically, and the server always allows localhost origins. To try sharing, open the app on both `localhost:5173` and `127.0.0.1:5173`. They are different origins, so they act as two separate users.

To test the update banner locally, change `__BUILD_VERSION__` in `sw.js` to any other string and reload (or refocus) the page. Change it back before committing.
