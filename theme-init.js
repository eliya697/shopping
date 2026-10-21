/*
 * Runs in <head> before the first paint, so the page never flashes the wrong theme.
 * A file rather than an inline <script>: the Content-Security-Policy in index.html
 * allows no inline scripts.
 */
try {
  // Dark is the default; "light" is opt-in from the Profile tab.
  var savedTheme = localStorage.getItem("shoppingList.theme.v1");
  document.documentElement.setAttribute("data-theme", savedTheme === "light" ? "light" : "dark");
} catch (e) {
  document.documentElement.setAttribute("data-theme", "dark");
}
