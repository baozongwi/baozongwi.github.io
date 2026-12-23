/* Encrypted post lock screen — ported from the flavor theme.
   PBKDF2(password, salt, iterations, SHA-256) → AES-GCM-256; the plaintext is
   the rendered article HTML plus its processed images, both encrypted by the
   site's encrypt pipeline. On success the form is replaced by the article and
   an `astropaper:enhance` event lets the enhancement scripts (heading links,
   copy buttons, lightbox, toc-fade) rebind onto the injected content. */
(function () {
  var locked = document.querySelector(".encrypt-locked");
  if (!locked) return;

  var form = locked.querySelector(".encrypt-form");
  var input = locked.querySelector(".encrypt-input");
  var error = locked.querySelector(".encrypt-error");
  var btn = locked.querySelector(".encrypt-btn");
  if (!form || !input || !btn) return;

  var textEncoder = new TextEncoder();
  var textDecoder = new TextDecoder();

  function b64ToBytes(b64) {
    var bin = window.atob(b64.trim());
    var arr = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
    return arr;
  }

  // key = PBKDF2(password, salt, iterations, SHA-256) → AES-GCM-256
  async function deriveKey(password, salt, iterations) {
    var baseKey = await window.crypto.subtle.importKey(
      "raw", textEncoder.encode(password), "PBKDF2", false, ["deriveKey"]
    );
    return await window.crypto.subtle.deriveKey(
      { name: "PBKDF2", salt: salt, iterations: iterations, hash: "SHA-256" },
      baseKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"]
    );
  }

  // 从解密后的正文 headings 生成无序号的嵌套目录。
  // 加密文章的 stub 没有正文，模板渲染的目录是空的，
  // 所以 TOC 必须解密后从注入的正文里现建。
  function buildTOC(article) {
    var headings = article.querySelectorAll("h1[id], h2[id], h3[id], h4[id]");
    if (!headings.length) return null;
    var nav = document.createElement("nav");
    var root = document.createElement("ul");
    var stack = [{ level: 1, list: root }];
    headings.forEach(function (h) {
      var level = parseInt(h.tagName.charAt(1), 10);
      var li = document.createElement("li");
      var a = document.createElement("a");
      a.href = "#" + h.id;
      // The heading now carries a trailing anchor marker; keep it out of
      // the generated table of contents.
      var label = h.cloneNode(true);
      var marker = label.querySelector(".heading-link");
      if (marker) marker.remove();
      a.textContent = label.textContent.trim();
      li.appendChild(a);
      while (stack.length > 1 && stack[stack.length - 1].level >= level) stack.pop();
      stack[stack.length - 1].list.appendChild(li);
      var child = document.createElement("ul");
      li.appendChild(child);
      stack.push({ level: level, list: child });
    });
    nav.querySelectorAll("ul").forEach(function (ul) {
      if (ul.children.length === 0) ul.remove();
    });
    return root;
  }

  // 把生成的 TOC 填进标题下方的目录块；正文无标题则整块移除。
  function hydrateTOC(article) {
    var block = document.querySelector(".post-toc");
    var body = block && block.querySelector(".post-toc__body");
    if (!block || !body) return;
    var list = buildTOC(article);
    if (!list) { block.remove(); return; }
    var existing = body.querySelector("ul");
    if (existing) existing.replaceWith(list);
    else body.appendChild(list);
    block.hidden = false;
  }

  // Hugo degrades a fence whose language Chroma does not know (an unknown
  // label, or an invisible character such as a NBSP inside "java") to a bare
  // <pre><code class="language-x">: no .highlight wrapper, so the code styles,
  // the filename badge and the copy-button layout never apply. Ciphertext is a
  // frozen snapshot taken at encryption time, so posts encrypted before the
  // render hook learned to normalise the language keep that markup forever —
  // unless they are decrypted, repaired here, and (optionally) re-encrypted.
  var INVISIBLE = /[\u00a0\u200b\u200c\u200d\ufeff]/g;
  function normalizeCodeBlocks(root) {
    var codes = root.querySelectorAll("pre > code");
    Array.prototype.forEach.call(codes, function (code) {
      var pre = code.parentElement;
      if (!pre || pre.closest(".highlight")) return;
      var cls = (code.getAttribute("class") || "").replace(INVISIBLE, "");
      var lang = (code.getAttribute("data-lang") || "").replace(INVISIBLE, "");
      if (cls) code.setAttribute("class", cls);
      if (lang) code.setAttribute("data-lang", lang);
      var wrapper = document.createElement("div");
      wrapper.className = "highlight";
      pre.parentNode.insertBefore(wrapper, pre);
      wrapper.appendChild(pre);
      // Same class Chroma puts on a highlighted <pre>; keeps the base code
      // colour in both themes (the theme's .highlight pre wins on background).
      pre.classList.add("chroma");
    });
  }

  // Replace the processed-image URLs inside the decrypted HTML with Blob URLs
  // decrypted from static/encrypted/<slug>.images.json. The key is derived
  // once from the article password; every image has its own random IV.
  async function decryptImages(article, key, source) {
    if (!source) return;
    var payload;
    try {
      var res = await fetch(source, { credentials: "same-origin" });
      if (!res.ok) return;
      payload = await res.json();
    } catch (e) {
      return;
    }
    var images = payload && payload.images;
    if (!images) return;

    var resolved = {};
    async function resolve(url) {
      if (!url || !Object.prototype.hasOwnProperty.call(images, url)) return null;
      if (resolved[url]) return resolved[url];
      try {
        var entry = images[url];
        var plain = await window.crypto.subtle.decrypt(
          { name: "AES-GCM", iv: b64ToBytes(entry.iv) },
          key,
          b64ToBytes(entry.ct)
        );
        resolved[url] = URL.createObjectURL(
          new Blob([plain], { type: entry.mime || "application/octet-stream" })
        );
        return resolved[url];
      } catch (e) {
        console.warn("配图解密失败", url, e);
        return null;
      }
    }

    var imgs = article.querySelectorAll("img");
    for (var i = 0; i < imgs.length; i++) {
      var img = imgs[i];
      var src = img.getAttribute("src");
      if (src) {
        var replacement = await resolve(src);
        if (replacement) img.setAttribute("src", replacement);
      }
      var full = img.getAttribute("data-full");
      if (full) {
        var fullReplacement = await resolve(full);
        if (fullReplacement) img.setAttribute("data-full", fullReplacement);
      }
      var srcset = img.getAttribute("srcset");
      if (srcset) {
        var parts = srcset.split(",");
        var rebuilt = [];
        for (var j = 0; j < parts.length; j++) {
          var match = parts[j].trim().match(/^(\S+)(\s+.*)?$/);
          if (!match) continue;
          var candidate = await resolve(match[1]);
          rebuilt.push((candidate || match[1]) + (match[2] || ""));
        }
        if (rebuilt.length) img.setAttribute("srcset", rebuilt.join(", "));
      }
    }
  }

  form.addEventListener("submit", async function (e) {
    e.preventDefault();
    var password = input.value;
    if (!password) { error.removeAttribute("hidden"); return; }

    var salt = locked.dataset.salt;
    var iv = locked.dataset.iv;
    var ct = locked.dataset.ct;
    if (!salt || !iv || !ct) return;
    var iterations = parseInt(locked.dataset.iter, 10) || 100000;

    btn.disabled = true;
    error.setAttribute("hidden", "");

    try {
      var key = await deriveKey(password, b64ToBytes(salt), iterations);
      // Web Crypto expects the 16-byte GCM tag appended to the ciphertext —
      // which is exactly how the site's encrypt pipeline lays it out.
      var plaintext = await window.crypto.subtle.decrypt(
        { name: "AES-GCM", iv: b64ToBytes(iv) },
        key,
        b64ToBytes(ct)
      );

      var container = locked.closest(".encrypt-container");
      if (!container) return;

      // Parse inside an inert <template> so the original /c/post/... image
      // URLs never fire requests before decryptImages swaps them for Blob URLs.
      var template = document.createElement("template");
      template.innerHTML = textDecoder.decode(plaintext);
      await decryptImages(template.content, key, locked.dataset.images);

      var body = document.createElement("div");
      body.className = "article-content app-prose";
      body.id = "article";
      body.appendChild(template.content);
      container.replaceWith(body);

      normalizeCodeBlocks(body);
      hydrateTOC(body);
      document.dispatchEvent(
        new CustomEvent("astropaper:enhance", { detail: body })
      );
    } catch (err) {
      console.error("解密失败", err);
      error.removeAttribute("hidden");
    } finally {
      btn.disabled = false;
    }
  });
})();
