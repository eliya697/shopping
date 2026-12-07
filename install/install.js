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
  window.addEventListener("appinstalled", showDone);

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

  function showHowTo(scroll) {
    var box = $("howto");
    box.innerHTML = howToHtml();
    box.classList.remove("hidden");
    if (scroll) box.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }

  function showDone() {
    if (!$("doneBox")) return;
    $("installArea").classList.add("hidden");
    $("openWeb").classList.add("hidden");
    $("doneBox").classList.remove("hidden");
  }

  function install() {
    if (deferredPrompt) {
      var ev = deferredPrompt;
      deferredPrompt = null; // an event can prompt only once; Chrome sends a new one if it's dismissed
      try {
        ev.prompt();
        ev.userChoice.then(function (choice) {
          if (choice && choice.outcome === "accepted") showDone();
        }, function () {});
        return;
      } catch (e) { /* fall through to the menu steps */ }
    }
    showHowTo(true);
  }

  document.addEventListener("DOMContentLoaded", function () {
    $("installBtn").addEventListener("click", install);
    // No install dialog exists on iPhone or inside other apps' browsers: show the steps right away.
    if (ios || inAppBrowser) {
      $("installBtn").classList.add("hidden");
      showHowTo();
    }
  });
})();
