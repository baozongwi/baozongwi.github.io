#!/usr/bin/env node
// 文章级 AES-256-GCM 加密（仓库不存正文明文和配图明文）。
// 配合 themes/hugo-astro-paper/assets/js/encrypt.js 在浏览器端解密。
//
// 从 Hugo 站点根目录调用（脚本会自己往上找 hugo.yaml / hugo.toml）：
//   1. --prepare        content/private/ → content/post/<slug>/（明文 md + 图）
//   2. hugo             HUGO_ENCRYPT_PLAIN=1 渲染明文（默认 public/，
//                       可用 ENCRYPT_PLAIN_DIR 指到临时目录，推荐）
//   3. --list           列出需要（重新）加密的文章（slug\ttitle）
//   4. --slug <slug>    加密明文正文和配图 → data/encrypted/<slug>.json、
//                       static/encrypted/<slug>.images.json，content 恢复 stub
//   5. --stubify-all    兜底：content/post 中所有 encrypted 页面恢复 stub，
//                       并移除临时铺进去的配图（不依赖 content/private）
//   6. --verify-stubs   发版前检查：所有 encrypted 页面都是 stub 且没有残留配图
//   7. --check <slug>   只检查明文页是否可提取（不写任何文件），排障用
//
// 正文密文、配图密文都只保存在仓库里；明文源在 content/private/（应 gitignore）。
// 配图源文件经 Hugo 转成 WebP 后，以与正文相同的 PBKDF2 派生密钥（每张图独立
// 随机 IV）加密。旧密文没有 iterations 字段，客户端按 100000 次兼容。
//
// 依赖：仅 Node 内置模块。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

function findHugoRoot(start) {
  let dir = start;
  for (;;) {
    const isTheme = fs.existsSync(path.join(dir, 'theme.toml'));
    const hasContent = fs.existsSync(path.join(dir, 'content'));
    if (!isTheme && hasContent) {
      for (const f of ['hugo.toml', 'hugo.yaml', 'hugo.yml', 'config.toml', 'config.yaml', 'config.yml']) {
        if (fs.existsSync(path.join(dir, f))) return dir;
      }
    }
    const parent = path.dirname(dir);
    if (parent === dir) {
      console.error('找不到 Hugo 站点根目录（缺少 hugo.yaml / hugo.toml）');
      process.exit(1);
    }
    dir = parent;
  }
}

const ROOT = findHugoRoot(path.resolve(import.meta.dirname));
const PRIVATE_DIR = path.join(ROOT, 'content/private');
const CONTENT_POST = path.join(ROOT, 'content/post');
// Where the plaintext (HUGO_ENCRYPT_PLAIN=1) build lives. update.sh points this
// at a throwaway directory so a concurrent `hugo server` (which also writes
// public/) cannot swap the page for the encrypted-lock variant mid-run.
const PUBLIC_DIR = process.env.ENCRYPT_PLAIN_DIR
  ? path.resolve(process.env.ENCRYPT_PLAIN_DIR)
  : path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data/encrypted');
const IMAGES_DIR = path.join(ROOT, 'static/encrypted');

const PBKDF2_ITER = 600000;
const KEY_LEN = 32;
const SALT_LEN = 16;
const IV_LEN = 12;

const STUB_NOTE = '<!-- 本文正文已加密，密文见 data/encrypted/。源文件在 content/private/。 -->';

function splitFrontMatter(raw) {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!m) return null;
  return { fm: m[1], body: m[2] };
}

// Only the body counts for "needs re-encryption": editing frontmatter (a tag,
// the featured flag, the slug) must not force another password prompt.
function bodyHashOf(raw) {
  const parts = splitFrontMatter(raw);
  const body = parts ? parts.body : raw;
  return crypto.createHash('sha256').update(body, 'utf8').digest('hex');
}

function parseFrontMatter(raw) {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!m) return null;
  const fm = m[1];
  const get = (key) => {
    const r = fm.match(new RegExp('^' + key + ':\\s*["\']?(.+?)["\']?\\s*$', 'm'));
    return r ? r[1].trim() : null;
  };
  return {
    encrypted: get('encrypted') === 'true',
    slug: get('slug'),
    title: get('title') || '',
  };
}

// Hash every non-markdown asset in a private post directory so editing or
// replacing an image triggers re-encryption even when the body is unchanged.
function assetsHashOf(dir) {
  const files = [];
  const walk = (current) => {
    if (!fs.existsSync(current)) return;
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const p = path.join(current, entry.name);
      if (entry.isDirectory()) walk(p);
      else if (!entry.name.endsWith('.md')) files.push(p);
    }
  };
  walk(dir);
  files.sort((a, b) => a.localeCompare(b));
  const h = crypto.createHash('sha256');
  for (const file of files) {
    h.update(path.relative(dir, file));
    h.update('\0');
    h.update(fs.readFileSync(file));
    h.update('\0');
  }
  return h.digest('hex');
}

function scanPrivate() {
  if (!fs.existsSync(PRIVATE_DIR)) return [];
  const posts = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(p);
      } else if (entry.name.endsWith('.md')) {
        const raw = fs.readFileSync(p, 'utf8');
        const info = parseFrontMatter(raw);
        if (!info || !info.encrypted) continue;
        info.bodyHash = bodyHashOf(raw);
        info.assetsHash = assetsHashOf(path.dirname(p));
        if (!info.slug) { console.error(`[skip] ${entry.name}: 缺少 slug，加密文章必须在 front matter 设置 slug`); continue; }
        info.privatePath = p;
        info.mtimeMs = fs.statSync(p).mtimeMs;
        posts.push(info);
      }
    }
  };
  walk(PRIVATE_DIR);
  return posts;
}

// Scan the published tree, not content/private: even a post whose source was
// renamed or removed must be stubbed and cleaned before release.
function scanContentEncrypted() {
  if (!fs.existsSync(CONTENT_POST)) return [];
  const posts = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(p);
      } else if (entry.name.endsWith('.md')) {
        const raw = fs.readFileSync(p, 'utf8');
        const info = parseFrontMatter(raw);
        if (info && info.encrypted) posts.push({ path: p, info });
      }
    }
  };
  walk(CONTENT_POST);
  return posts;
}

const contentPathFor = (slug) => path.join(CONTENT_POST, slug, 'index.md');
const dataPathFor = (slug) => path.join(DATA_DIR, slug + '.json');
const imagesPathFor = (slug) => path.join(IMAGES_DIR, slug + '.images.json');

function copyAssetsSync(srcDir, dstDir) {
  if (!fs.existsSync(srcDir)) return;
  fs.mkdirSync(dstDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name.endsWith('.md')) continue;
    const s = path.join(srcDir, entry.name);
    const d = path.join(dstDir, entry.name);
    if (entry.isDirectory()) {
      copyAssetsSync(s, d);
    } else {
      fs.mkdirSync(path.dirname(d), { recursive: true });
      fs.copyFileSync(s, d);
    }
  }
}

function prepare() {
  for (const info of scanPrivate()) {
    const srcDir = path.dirname(info.privatePath);
    const contentDstDir = path.dirname(contentPathFor(info.slug));

    fs.mkdirSync(contentDstDir, { recursive: true });
    fs.copyFileSync(info.privatePath, contentPathFor(info.slug));
    // 图进 page bundle（content/post/<slug>/assets/），和普通文一样走 webp。
    copyAssetsSync(srcDir, contentDstDir);
  }
}

function listNeeded(all = false) {
  for (const info of scanPrivate()) {
    const dp = dataPathFor(info.slug);
    if (all || !fs.existsSync(dp)) {
      console.log(`${info.slug}\t${info.title}`);
      continue;
    }
    let stored = null;
    try {
      stored = JSON.parse(fs.readFileSync(dp, 'utf8'));
    } catch (e) {
      stored = null;
    }
    if (stored && stored.bodyHash && stored.assetsHash) {
      if (stored.bodyHash !== info.bodyHash || stored.assetsHash !== info.assetsHash) {
        console.log(`${info.slug}\t${info.title}`);
      }
      continue;
    }
    // Legacy ciphertext (no body/assets hash yet): keep the old mtime heuristic.
    if (info.mtimeMs > fs.statSync(dp).mtimeMs) console.log(`${info.slug}\t${info.title}`);
  }
}

function rewriteImageURLs(html, slug) {
  // 旧密文 / 旧 hook 可能写出 /post/:slug/。webp 地址是 /c/post/:slug/，不含 src="/post/"。
  return html.replaceAll(`src="/post/${slug}/`, `src="/p/${slug}/`);
}

function extractArticleHTML(slug) {
  const htmlPath = path.join(PUBLIC_DIR, 'p', slug, 'index.html');
  if (!fs.existsSync(htmlPath)) {
    throw new Error(`未找到 ${htmlPath}，请先 HUGO_ENCRYPT_PLAIN=1 hugo`);
  }
  const html = rewriteImageURLs(fs.readFileSync(htmlPath, 'utf8'), slug);
  const openRe = /<div class="[^"]*article-content[^"]*"[^>]*>/i;
  const open = openRe.exec(html);
  if (!open) {
    const locked = /class="[^"]*encrypt-locked[^"]*"/i.test(html);
    throw new Error(
      locked
        ? `${htmlPath} 是「加密锁定」态：说明这份 HTML 不是带 HUGO_ENCRYPT_PLAIN=1 渲染出来的（常见原因：hugo server 等其它进程把 public/ 覆盖了）。用 update.sh 的流程会把明文渲染到临时目录；或手动指定 ENCRYPT_PLAIN_DIR。`
        : `${htmlPath} 中未找到 <div class="article-content">（确认已 --prepare 且 hugo）`
    );
  }
  const contentStart = open.index + open[0].length;
  let depth = 1;
  const re = /<div\b|<\/div>/gi;
  re.lastIndex = contentStart;
  let m;
  while ((m = re.exec(html)) !== null) {
    if (m[0] === '</div>') {
      depth--;
      if (depth === 0) return html.slice(contentStart, m.index);
    } else {
      depth++;
    }
  }
  throw new Error(`${htmlPath} 中 article-content 未闭合`);
}

function mimeFor(file) {
  return {
    '.webp': 'image/webp',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.avif': 'image/avif',
  }[path.extname(file).toLowerCase()] || 'application/octet-stream';
}

// Extract the processed image URLs from the rendered article. Keys are the
// browser-visible attribute values (HTML entities decoded, percent-encoding
// preserved), which is exactly what img.getAttribute() returns in decrypt.js.
function collectImageURLs(html) {
  const urls = new Set();
  const add = (raw) => {
    const value = raw.replaceAll('&amp;', '&').replaceAll('&#34;', '"').replaceAll('&#39;', "'");
    if (!value.startsWith('/c/post/')) return;
    urls.add(value.split(/[?#]/)[0]);
  };
  for (const tag of html.match(/<img\b[^>]*>/gi) || []) {
    for (const attr of ['src', 'data-full']) {
      const re = new RegExp(`\\b${attr}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'gi');
      let m;
      while ((m = re.exec(tag))) add(m[1] ?? m[2] ?? m[3] ?? '');
    }
    const srcsetRe = /\bsrcset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
    let m;
    while ((m = srcsetRe.exec(tag))) {
      for (const part of (m[1] ?? m[2] ?? m[3] ?? '').split(',')) {
        const url = part.trim().split(/\s+/)[0];
        if (url) add(url);
      }
    }
  }
  return [...urls];
}

function imageFileFor(url) {
  let pathname;
  try {
    pathname = decodeURIComponent(url);
  } catch {
    pathname = url;
  }
  const full = path.resolve(PUBLIC_DIR, pathname.replace(/^\/+/, ''));
  if (full !== PUBLIC_DIR && !full.startsWith(PUBLIC_DIR + path.sep)) return null;
  return full;
}

function encryptBuffer(buf, key) {
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(buf), cipher.final(), cipher.getAuthTag()]);
  return { iv: iv.toString('base64'), ct: ct.toString('base64') };
}

function encryptOne(slug) {
  const password = process.env.ENCRYPT_PASSWORD;
  if (!password) { console.error('缺少密码：请通过 ENCRYPT_PASSWORD 环境变量提供'); process.exit(1); }
  const info = scanPrivate().find((p) => p.slug === slug);
  if (!info) {
    console.error(`[skip] content/private 里没有 slug=${slug} 的明文源，无法记录正文和配图哈希`);
    process.exit(1);
  }
  const html = extractArticleHTML(slug);
  const salt = crypto.randomBytes(SALT_LEN);
  const key = crypto.pbkdf2Sync(password, salt, PBKDF2_ITER, KEY_LEN, 'sha256');
  const body = encryptBuffer(Buffer.from(html, 'utf8'), key);

  const images = {};
  for (const url of collectImageURLs(html)) {
    const file = imageFileFor(url);
    if (!file || !fs.existsSync(file)) {
      console.warn(`[warn] ${slug}: 找不到配图 ${url}`);
      continue;
    }
    const enc = encryptBuffer(fs.readFileSync(file), key);
    images[url] = { iv: enc.iv, ct: enc.ct, mime: mimeFor(file) };
  }

  // Recorded so a later frontmatter-only edit does not ask for the password
  // again; assetsHash does the same for image changes.
  const data = {
    salt: salt.toString('base64'),
    iv: body.iv,
    ct: body.ct,
    iterations: PBKDF2_ITER,
    bodyHash: info.bodyHash,
    assetsHash: info.assetsHash,
  };
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(dataPathFor(slug), JSON.stringify(data, null, 2) + '\n');

  fs.mkdirSync(IMAGES_DIR, { recursive: true });
  if (Object.keys(images).length) {
    fs.writeFileSync(imagesPathFor(slug), JSON.stringify({
      salt: data.salt,
      iterations: PBKDF2_ITER,
      images,
    }, null, 2) + '\n');
  } else {
    fs.rmSync(imagesPathFor(slug), { force: true });
  }

  stubify(contentPathFor(slug));
  removeContentAssets(path.dirname(contentPathFor(slug)));
  console.log(`[ok] ${slug}（${html.length} bytes 明文、${Object.keys(images).length} 张配图 → 加密数据已写入）`);
}

function stubify(contentPath) {
  if (!fs.existsSync(contentPath)) return;
  const raw = fs.readFileSync(contentPath, 'utf8');
  const m = raw.match(/^(---\r?\n[\s\S]*?\r?\n---\r?\n)[\s\S]*$/);
  if (!m) return;
  fs.writeFileSync(contentPath, m[1] + '\n' + STUB_NOTE + '\n');
}

function removeContentAssets(postDir) {
  if (!postDir.startsWith(CONTENT_POST + path.sep)) return;
  fs.rmSync(path.join(postDir, 'assets'), { recursive: true, force: true });
}

function stubifyAll() {
  for (const post of scanContentEncrypted()) {
    stubify(post.path);
    removeContentAssets(path.dirname(post.path));
  }
}

function verifyStubs() {
  const problems = [];
  for (const post of scanContentEncrypted()) {
    const raw = fs.readFileSync(post.path, 'utf8');
    const parts = splitFrontMatter(raw);
    const bodyText = parts ? parts.body.trim() : '';
    if (bodyText !== STUB_NOTE) {
      problems.push(`${path.relative(ROOT, post.path)}: 仍是明文正文`);
    }
    const assetsDir = path.join(path.dirname(post.path), 'assets');
    if (fs.existsSync(assetsDir) && fs.readdirSync(assetsDir).length) {
      problems.push(`${path.relative(ROOT, assetsDir)}: 仍有未加密源配图`);
    }
  }
  if (problems.length) {
    for (const problem of problems) console.error(`[verify] ${problem}`);
    process.exit(1);
  }
  console.log('verify-stubs: ok');
}

function main() {
  const [cmd, arg] = process.argv.slice(2);
  switch (cmd) {
    case '--prepare': prepare(); break;
    case '--list': listNeeded(); break;
    case '--list-all': listNeeded(true); break;
    case '--slug':
      if (!arg) { console.error('用法: --slug <slug>'); process.exit(1); }
      encryptOne(arg); break;
    case '--stubify-all': stubifyAll(); break;
    case '--verify-stubs': verifyStubs(); break;
    case '--check': {
      if (!arg) { console.error('用法: --check <slug>'); process.exit(1); }
      const html = extractArticleHTML(arg);
      console.log(`[ok] ${arg}：可提取明文正文 ${html.length} bytes（源：${PUBLIC_DIR}）`);
      break;
    }
    default:
      console.error('用法: node scripts/encrypt.mjs --prepare | --list | --list-all | --slug <slug> | --stubify-all | --verify-stubs | --check <slug>');
      process.exit(1);
  }
}

main();
