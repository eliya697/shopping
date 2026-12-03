/*
 * Runtime configuration.
 *
 * BACKEND_URL: the URL of the Node.js server (also listed in index.html's and admin.html's
 * Content-Security-Policy connect-src — change it there too) (Render / Railway / Fly.io), without a
 * trailing slash, e.g. "https://shopping-list-server.onrender.com".
 * Leave it empty to run the app in local-only mode (no accounts, no sharing).
 *
 * When the app is opened from localhost it talks to a local server on port 3000.
 *
 * GOOGLE_CLIENT_ID: optional. Leave empty to take it from the server (GOOGLE_CLIENT_ID
 * in Render's environment), so it only has to be set in one place.
 *
 * NATIVE_PUSH: Android app only, never edit by hand. scripts/build-web.js turns it on in
 * the bundled copy when android/app/google-services.json (Firebase) exists, because
 * the push plugin crashes an APK built without it.
 */
(function () {
  // The Android app (Capacitor) serves these files from https://localhost too, so it
  // must not be mistaken for local development.
  var isNativeApp = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());
  var isLocal = !isNativeApp && ["localhost", "127.0.0.1"].indexOf(location.hostname) !== -1;

  window.APP_CONFIG = {
    BACKEND_URL: isLocal ? "http://localhost:3000" : "https://shopping-list-server-rgxc.onrender.com",
    // The public web app; invite links created inside the Android app point here.
    PUBLIC_URL: "https://eliya697.github.io/shopping/",
    GOOGLE_CLIENT_ID: "",
    APP_VERSION: "3.1",
    NATIVE_PUSH: false,
  };
})();