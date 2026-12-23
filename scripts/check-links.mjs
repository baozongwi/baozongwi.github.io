#!/usr/bin/env node
// Check same-site href/src targets in the built site. No dependencies.
//
//   node scripts/check-links.mjs [public]
//
// Catches broken taxonomy links and missing generated assets before deploy.
// External URLs, anchors, data: and mailto: links are ignored.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';

const siteDir = resolve(process.argv[2] || 'public');
if (!existsSync(siteDir)) {
  console.error(`check-links: ${siteDir} does not exist; run hugo first`);
  process.exit(2);
}

const IGNORED = /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i;
const WANTED_TAGS = new Set(['a', 'img', 'script', 'link', 'source']);
const ATTR = /(?<![-\w])(href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
const SRCSET = /(?<![-\w])srcset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;

function findTagEnd(html, start) {
  let quote = '';
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  return -1;
}

// A tiny tag scanner that honours quoted attribute values. It prevents an
// `<a>` inside a meta description (code samples are unescaped in summaries)
// from being mistaken for a real anchor.
function extractTags(html) {
  const tags = [];
  const lower = html.toLowerCase();
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt === -1) break;
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end === -1 ? html.length : end + 3;
      continue;
    }
    const next = html[lt + 1] || '';
    if (next === '!' || next === '?' || next === '/') {
      const end = findTagEnd(html, lt + 1);
      i = end === -1 ? html.length : end + 1;
      continue;
    }
    const nameMatch = /^[a-zA-Z][a-zA-Z0-9:-]*/.exec(html.slice(lt + 1, lt + 64));
    if (!nameMatch) {
      i = lt + 1;
      continue;
    }
    const name = nameMatch[0].toLowerCase();
    const end = findTagEnd(html, lt + 1 + nameMatch[0].length);
    if (end === -1) break;
    if (WANTED_TAGS.has(name)) tags.push(html.slice(lt, end + 1));
    i = end + 1;
    if (name === 'script' || name === 'style') {
      const close = lower.indexOf(`</${name}`, i);
      if (close === -1) break;
      const closeEnd = findTagEnd(html, close + 1);
      i = closeEnd === -1 ? html.length : closeEnd + 1;
    }
  }
  return tags;
}

function decodeEntities(value) {
  return value
    .replaceAll('&amp;', '&')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>');
}

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else if (entry.name.endsWith('.html')) out.push(full);
  }
  return out;
}

function pageUrl(file) {
  let rel = relative(siteDir, file).split(sep).join('/');
  if (rel.endsWith('/index.html')) rel = rel.slice(0, -'index.html'.length);
  else if (rel === 'index.html') rel = '';
  return '/' + rel;
}

function targetFor(raw, page) {
  const value = decodeEntities(raw).trim();
  if (!value || IGNORED.test(value)) return null;
  let url;
  try {
    url = new URL(value, 'https://site.invalid' + page);
  } catch {
    return null;
  }
  if (url.origin !== 'https://site.invalid') return null;
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    pathname = url.pathname;
  }
  return pathname;
}

function exists(pathname) {
  const clean = pathname.replace(/^\/+/, '');
  const base = resolve(siteDir, clean);
  if (base !== siteDir && !base.startsWith(siteDir + sep)) return false;
  const candidates = [];
  if (pathname.endsWith('/')) candidates.push(join(base, 'index.html'));
  else candidates.push(base, join(base, 'index.html'));
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return true;
    } catch {
      /* try next candidate */
    }
  }
  return false;
}

let pages = 0;
let checked = 0;
const missing = new Map();

for (const file of walk(siteDir)) {
  pages++;
  const html = readFileSync(file, 'utf8');
  const page = pageUrl(file);
  const urls = [];
  for (const tag of extractTags(html)) {
    ATTR.lastIndex = 0;
    let match;
    while ((match = ATTR.exec(tag))) urls.push(match[2] ?? match[3] ?? match[4] ?? '');
    SRCSET.lastIndex = 0;
    while ((match = SRCSET.exec(tag))) {
      const srcset = match[1] ?? match[2] ?? match[3] ?? '';
      for (const part of srcset.split(',')) {
        const url = part.trim().split(/\s+/)[0];
        if (url) urls.push(url);
      }
    }
  }
  for (const raw of urls) {
    const pathname = targetFor(raw, page);
    if (pathname === null) continue;
    checked++;
    if (!exists(pathname)) {
      const list = missing.get(pathname) || [];
      list.push(relative(siteDir, file));
      missing.set(pathname, list);
    }
  }
}

if (missing.size) {
  console.error(`check-links: ${missing.size} broken target(s) across ${pages} pages:`);
  for (const [target, sources] of [...missing].sort((a, b) => b[1].length - a[1].length)) {
    console.error(`  ${target} (${sources.length} occurrence(s), e.g. ${sources[0]})`);
  }
  process.exit(1);
}
console.log(`check-links: ok (${pages} pages, ${checked} internal targets)`);
