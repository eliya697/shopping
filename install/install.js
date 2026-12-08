/*
 * The install page (…/install/): see the comment at the top of install/index.html.
 * Loaded in <head>, before the page renders, so Chrome's beforeinstallprompt is never missed.
 */
(function () {
  "use strict";

  var ua = navigator.userAgent;
  var appUrl = new URL("../", location.href).href;

  // Already running as the installed app (Android opens in-scope links in it): just open the app.
  var standalone = (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) || navigator.standalone === true;
  if (standalone) {
    location.replace(appUrl);
    return;
  }

  var ios = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  var android = /Android/i.test(ua);
  // Facebook, Instagram, TikTok… open links in their own browser, which can't install apps.
  // On Android "; wv)" marks a WebView; on iPhone, an in-app browser has no "Safari/" in its UA.
  var inAppBrowser = /FBAN|FBAV|FB_IAB|FBIOS|Instagram|Line\/|TikTok|musical_ly|Snapchat|Pinterest|; wv\)/i.test(ua)
    || (ios && !/Safari\//.test(ua));
  var samsung = /SamsungBrowser/i.test(ua);
  var firefox = /Firefox\/|FxiOS/i.test(ua);

  var deferredPrompt = null;
  window.addEventListener("beforeinstallprompt", function (e) {
    e.preventDefault(); // our button asks instead of Chrome's small bar
    deferredPrompt = e;
  });
  /*
   * On Android "appinstalled" proves nothing: Chrome fires it the moment the dialog is
   * accepted, before the app exists (Chrome builds it in the background, and that can fail).
   * Where the page can ask Chrome directly (isInstalled), that answer decides; elsewhere
   * (older browsers) the event is all there is.
   */
  window.addEventListener("appinstalled", function () {
    if (!canAskChrome) showDone(false);
  });

  // Chrome's own answer (Android Chrome 84+, desktop 140+): manifest.json lists the app itself
  // under related_applications, and this page is inside the app's scope.
  var canAskChrome = typeof navigator.getInstalledRelatedApps === "function";
  function isInstalled() {
    if (!canAskChrome) return Promise.resolve(false);
    return navigator.getInstalledRelatedApps().then(function (apps) {
      return apps.some(function (a) { return a.platform === "webapp"; });
    }, function () { return false; });
  }

  // The service worker caches the app, so it opens instantly (and offline) right after installing.
  if ("serviceWorker" in navigator) {
    window.addEventListener("load", function () {
      navigator.serviceWorker.register("../sw.js").catch(function () {});
    });
  }

  var SHARE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-label="שיתוף"><path d="M12 3v12"/><path d="M8 7l4-4 4 4"/><path d="M7 10H6a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-9a1 1 0 0 0-1-1h-1"/></svg>';
  var key = function (k) { return '<span class="key">' + k + "</span>"; };

  // Opens this page in Chrome (from an in-app browser or a Custom Tab, where installing isn't offered).
  function chromeIntent() {
    return "intent://" + location.host + location.pathname + location.search
      + "#Intent;scheme=" + location.protocol.replace(":", "") + ";package=com.android.chrome;S.browser_fallback_url=" + encodeURIComponent(location.href) + ";end";
  }

  function block(title, items, note, extra) {
    return "<h2>" + title + "</h2>"
      + (items ? "<ol><li>" + items.join("</li><li>") + "</li></ol>" : "")
      + (note ? '<p class="note">' + note + "</p>" : "")
      + (extra || "");
  }

  function howToHtml() {
    if (android && inAppBrowser) {
      return block("הקישור נפתח בתוך אפליקציה אחרת", null, "כדי להתקין, פתחו אותו ב-Chrome:",
        '<a class="btn primary" href="' + chromeIntent() + '">פתיחה ב-Chrome</a>');
    }
    if (ios && inAppBrowser) {
      return block("הקישור נפתח בתוך אפליקציה אחרת", [
        "לחצו על " + key("⋯") + " ובחרו <b>פתיחה ב-Safari</b>",
        "ב-Safari לחצו על " + key(SHARE_ICON) + " <b>שיתוף</b>",
        "בחרו <b>הוספה למסך הבית</b> ואז <b>הוספה</b>",
      ]);
    }
    if (ios) {
      return block("איך מתקינים ב-iPhone", [
        "לחצו על " + key(SHARE_ICON) + " <b>שיתוף</b> (בתחתית המסך או ליד שורת הכתובת)",
        "גללו ובחרו <b>הוספה למסך הבית</b>",
        "לחצו <b>הוספה</b>, והאפליקציה תופיע במסך הבית",
      ], "לא רואים את כפתור השיתוף? פתחו את הקישור ב-Safari.");
    }
    if (android && samsung) {
      return block("איך מתקינים", [
        "לחצו על " + key("☰") + " בתחתית המסך",
        "בחרו <b>הוספת דף אל</b> ואז <b>מסך הבית</b>",
        "אשרו <b>הוספה</b>",
      ], "אם בשורת הכתובת יש סמל התקנה, אפשר ללחוץ עליו ישר.");
    }
    if (android && firefox) {
      return block("איך מתקינים", [
        "לחצו על " + key("⋮"),
        "בחרו <b>התקנה</b> (או <b>הוספה למסך הבית</b>)",
        "אשרו <b>הוספה</b>",
      ]);
    }
    if (android) {
      return block("איך מתקינים", [
        "לחצו על " + key("⋮") + " בפינה העליונה של Chrome",
        "בחרו <b>התקנת האפליקציה</b> (או <b>הוספה למסך הבית</b>)",
        "אשרו <b>התקנה</b>, והאפליקציה תופיע במסך הבית",
      ], "כבר מותקנת? פתחו אותה ממסך הבית.",
        '<a class="btn secondary" href="' + chromeIntent() + '">לא מוצאים? פתיחה ב-Chrome</a>');
    }
    return block("איך מתקינים במחשב", [
      "ב-Chrome או ב-Edge: לחצו על סמל ההתקנה בקצה שורת הכתובת",
      "או פתחו את התפריט " + key("⋮") + " וחפשו <b>התקנה</b>",
    ], "בטלפון זה עוד יותר פשוט: פתחו את הקישור הזה בטלפון.");
  }

  var $ = function (id) { return document.getElementById(id); };

  function showHowTo(scroll, intro) {
    var box = $("howto");
    box.innerHTML = (intro ? '<p class="note">' + intro + "</p>" : "") + howToHtml();
    box.classList.remove("hidden");
    if (scroll) box.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  /* already: opened when the app was installed before (not just now). */
  function showDone(already) {
    if (!$("doneBox")) return;
    stopWaiting();
    if (already) {
      $("doneBox").querySelector("h2").textContent = "✓ האפליקציה כבר מותקנת";
      $("doneBox").querySelector("p").textContent = "פתחו אותה ממסך הבית או מרשימת כל האפליקציות. אפשר לסגור את הדף הזה.";
    }
    $("installArea").classList.add("hidden");
    $("openWeb").classList.add("hidden");
    $("doneBox").classList.remove("hidden");
  }

  /*
   * Accepting Chrome's dialog only starts the install: Chrome builds the app in the
   * background, usually in a few seconds, and that can fail. So the page says "installing"
   * and asks Chrome every 2 seconds whether the app is really there; only a yes shows
   * "installed". No yes after 45 s (a link opened inside WhatsApp, a failed build): the page
   * offers to open itself in Chrome and try again. It keeps asking for 3 minutes, so a slow
   * build still ends on "installed".
   */
  var POLL_MS = 2000;
  var STALLED_AFTER_MS = 45000;
  var GIVE_UP_MS = 180000;
  var pollTimer = null;
  var INSTALL_LABEL = "התקנת האפליקציה";

  function setButton(text, busy) {
    var btn = $("installBtn");
    btn.textContent = text;
    btn.disabled = !!busy;
  }

  function stopWaiting() {
    clearInterval(pollTimer);
    pollTimer = null;
  }

  function waitForInstall() {
    setButton("מתקינים… זה לוקח כמה שניות", true);
    $("howto").classList.add("hidden");
    var started = Date.now();
    var stalled = false;
    stopWaiting();
    pollTimer = setInterval(function () {
      isInstalled().then(function (yes) {
        if (!pollTimer) return;
        if (yes) return showDone(false);
        var waited = Date.now() - started;
        if (!stalled && waited >= STALLED_AFTER_MS) {
          stalled = true;
          setButton(INSTALL_LABEL, false);
          showStalled();
        }
        if (waited >= GIVE_UP_MS) stopWaiting();
      });
    }, POLL_MS);
  }

  function showStalled() {
    var box = $("howto");
    box.innerHTML = block("ההתקנה לא הושלמה", null,
      android
        ? "לפעמים זה קורה כשהקישור נפתח בתוך וואטסאפ. פתחו את הדף ישר ב-Chrome ולחצו שוב על התקנה:"
        : "נסו שוב, או התקינו מהתפריט של הדפדפן.",
      (android ? '<a class="btn primary" href="' + chromeIntent() + '">פתיחה ב-Chrome</a>' : "")
        + '<p class="note">אפשר גם מהתפריט: ' + key("⋮") + " ← <b>התקנת האפליקציה</b></p>");
    box.classList.remove("hidden");
    box.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  function install() {
    if (deferredPrompt) {
      var ev = deferredPrompt;
      deferredPrompt = null; // an event can prompt only once; Chrome sends a new one if it's dismissed
      try {
        ev.prompt();
        ev.userChoice.then(function (choice) {
          if (!choice || choice.outcome !== "accepted") return;
          if (canAskChrome) waitForInstall();
          else showDone(false);
        }, function () {});
        return;
      } catch (e) { /* fall through to the menu steps */ }
    }
    showHowTo(true);
  }

  document.addEventListener("DOMContentLoaded", function () {
    $("installBtn").addEventListener("click", install);
    // Installed already (e.g. the link opened in Chrome rather than in the app): say so.
    isInstalled().then(function (yes) { if (yes) showDone(true); });
    // No install dialog exists on iPhone or inside other apps' browsers: show the steps right away.
    if (ios || inAppBrowser) {
      $("installBtn").classList.add("hidden");
      showHowTo();
    }
  });
})();
