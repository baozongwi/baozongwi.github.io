/* Giscus comments lifecycle — loaded only on articles with `comments: true`.
 *
 * The partial renders the Giscus client parameters inside an inert <template>.
 * We clone that script after setting data-theme to the site's active theme,
 * then keep every later theme change in sync through postMessage.
 *
 * The site uses cross-document View Transitions (@view-transition), so normal
 * article navigation gets a fresh document and a fresh widget. This script is
 * still idempotent and exposes mount()/destroy() for a future client-side
 * router or bfcache restore, with all listeners owned by the instance.
 */
(function () {
  "use strict";

  var GISCUS_ORIGIN = "https://giscus.app";
  var root = document.querySelector("[data-giscus]");
  if (!root) return;

  var template = root.querySelector("template[data-giscus-template]");
  var widget = root.querySelector(".giscus");
  if (!template || !widget) return;

  var mounted = false;
  var iframe = null;
  var frameLoadHandler = null;
  var themeObserver = null;
  var widgetObserver = null;
  var messageHandler = null;
  var lastKnownTheme = null;
  var lastSentTheme = null;
  var pendingTheme = false;

  function activeTheme() {
    var el = document.documentElement;
    var theme = el.getAttribute("data-theme");
    if (theme !== "dark" && theme !== "light") {
      var prefersDark =
        window.matchMedia &&
        window.matchMedia("(prefers-color-scheme: dark)").matches;
      theme = el.classList.contains("dark") || prefersDark ? "dark" : "light";
    }
    return theme;
  }

  function sendTheme(force) {
    var theme = activeTheme();
    if (!iframe || !iframe.contentWindow) {
      pendingTheme = true;
      lastKnownTheme = theme;
      return;
    }
    if (!force && lastSentTheme === theme) {
      pendingTheme = false;
      return;
    }
    iframe.contentWindow.postMessage(
      { giscus: { setConfig: { theme: theme } } },
      GISCUS_ORIGIN
    );
    lastSentTheme = theme;
    lastKnownTheme = theme;
    pendingTheme = false;
  }

  function onFrameLoad() {
    sendTheme(true);
  }

  function attachFrame(frame) {
    if (!frame || frame === iframe) return;
    if (iframe && frameLoadHandler) {
      iframe.removeEventListener("load", frameLoadHandler);
    }
    iframe = frame;
    frameLoadHandler = onFrameLoad;
    iframe.addEventListener("load", frameLoadHandler);
    lastSentTheme = null;
    sendTheme(true);
  }

  function onMessage(event) {
    if (event.origin !== GISCUS_ORIGIN) return;
    var data = event.data;
    if (!data || typeof data !== "object" || !data.giscus) return;
    // The widget is alive and listening. Re-assert the theme in case the user
    // toggled light/dark while the client script or iframe was still loading.
    if (pendingTheme || lastSentTheme !== activeTheme()) {
      sendTheme(true);
    }
  }

  function mount() {
    if (mounted) {
      sendTheme(true);
      return;
    }
    mounted = true;
    lastKnownTheme = activeTheme();
    lastSentTheme = null;
    pendingTheme = true;

    // Giscus replaces the contents of an existing .giscus element, clearing
    // the loading placeholder as soon as the iframe is appended.
    var script = document.importNode(
      template.content.querySelector("script[data-giscus-client]"),
      true
    );
    script.setAttribute("data-theme", activeTheme());
    root.appendChild(script);

    // theme.js flips data-theme/class on <html>; follow it without depending
    // on that script's internals or adding another click listener.
    themeObserver = new MutationObserver(function () {
      var theme = activeTheme();
      if (theme === lastKnownTheme) return;
      lastKnownTheme = theme;
      sendTheme(true);
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "class"],
    });

    // The Giscus client creates its iframe asynchronously after client.js
    // loads, so watch the container and bind the iframe's load event once.
    widgetObserver = new MutationObserver(function () {
      attachFrame(widget.querySelector("iframe.giscus-frame"));
    });
    widgetObserver.observe(widget, { childList: true, subtree: true });

    messageHandler = onMessage;
    window.addEventListener("message", messageHandler);

    // Cached client.js may have created the iframe synchronously.
    attachFrame(widget.querySelector("iframe.giscus-frame"));
  }

  function destroy() {
    if (!mounted) return;
    mounted = false;

    if (themeObserver) themeObserver.disconnect();
    if (widgetObserver) widgetObserver.disconnect();
    if (messageHandler) window.removeEventListener("message", messageHandler);
    if (iframe && frameLoadHandler) {
      iframe.removeEventListener("load", frameLoadHandler);
    }

    Array.prototype.forEach.call(
      root.querySelectorAll("script[data-giscus-client]"),
      function (node) {
        node.remove();
      }
    );
    while (widget.firstChild) widget.removeChild(widget.firstChild);

    iframe = null;
    frameLoadHandler = null;
    themeObserver = null;
    widgetObserver = null;
    messageHandler = null;
    lastKnownTheme = null;
    lastSentTheme = null;
    pendingTheme = false;
  }

  // Back/forward-cache restores keep the same document; re-assert the theme.
  window.addEventListener("pageshow", function () {
    if (mounted) sendTheme(true);
    else mount();
  });

  // Router hook for a possible no-refresh navigation layer. Cross-document
  // View Transitions do not need it, but calling it prevents duplicate widgets
  // and listeners if this site ever gains one.
  window.AstroPaperComments = { mount: mount, destroy: destroy };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mount, { once: true });
  } else {
    mount();
  }
})();
