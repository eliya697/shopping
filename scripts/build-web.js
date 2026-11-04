/*
 * Copies the frontend into www/, the folder Capacitor bundles into the Android app
 * (capacitor.config.json -> webDir). The site has no build step, so this is a plain
 * copy of the same files GitHub Pages serves, minus the developer-only admin page.
 *
 *   npm run build:web      (npm run cap:sync also runs this)
 */
"use strict";

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const OUT = path.join(ROOT, "www");

const FILES = [
  "index.html",
  "style.css",
  "manifest.json",
  "icon.svg",
  "icons/icon-192.png",
  "icons/icon-512.png",
  "icons/maskable-192.png",
  "icons/maskable-512.png",
  "icons/apple-touch-icon.png",
  "icons/badge-96.png",
  "config.js",
  "theme-init.js",
  "local-db.js",
  "categories.js",
  "item-parser.js",
  "quick-add.js",
  "voice.js",
  "ai-chat.js",
  "fridge-vision.js",
  "socket-client.js",
  "pwa-update.js",
  "sw.js",
  "app.js",
  "vendor/socket.io.min.js",
];

fs.rmSync(OUT, { recursive: true, force: true });
for (const file of FILES) {
  const from = path.join(ROOT, file);
  if (!fs.existsSync(from)) throw new Error(`build-web: missing ${file}`);
  const to = path.join(OUT, file);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
}

// The web Content-Security-Policy blocks inline scripts, and Capacitor injects its native
// bridge as one: the Android copy of index.html goes without it (it only loads bundled files).
const outHtml = path.join(OUT, "index.html");
const stripped = fs.readFileSync(outHtml, "utf8").replace(/<meta http-equiv="Content-Security-Policy"[^>]*>\s*/, "");
if (/Content-Security-Policy/.test(stripped.replace(/<!--[\s\S]*?-->/g, ""))) throw new Error("build-web: could not strip the CSP");
fs.writeFileSync(outHtml, stripped);

// Push notifications in the app go through Firebase Cloud Messaging, which needs the
// project's google-services.json at build time; without it the push plugin crashes the
// app, so the bundled config only turns native push on when the file is there.
const firebase = fs.existsSync(path.join(ROOT, "android", "app", "google-services.json"));
const outConfig = path.join(OUT, "config.js");
const config = fs.readFileSync(outConfig, "utf8");
if (!/NATIVE_PUSH: false,/.test(config)) throw new Error("build-web: NATIVE_PUSH not found in config.js");
fs.writeFileSync(outConfig, config.replace("NATIVE_PUSH: false,", `NATIVE_PUSH: ${firebase},`));
console.log(firebase ? "build-web: push notifications on (google-services.json found)"
  : "build-web: no android/app/google-services.json, so the APK is built without push notifications");

// Every <script src> in index.html must be bundled, or the app breaks only on Android.
const html = fs.readFileSync(path.join(ROOT, "index.html"), "utf8");
const missing = [...html.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]).filter((src) => !FILES.includes(src));
if (missing.length) throw new Error(`build-web: index.html loads files not in FILES: ${missing.join(", ")}`);

console.log(`build-web: copied ${FILES.length} files to www/`);
