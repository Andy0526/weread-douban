// ==UserScript==
// @name         微信读书·豆瓣评分
// @namespace    https://github.com/Andy0526/weread-douban
// @version      1.7.0
// @description  在微信读书网页版显示豆瓣读书评分：默认不展示，点右下角按钮后才查询；支持书籍详情页/阅读器/首页列表，可按豆瓣评分阈值高亮高分书
// @author       Andy0526
// @license      MIT
// @homepageURL  https://github.com/Andy0526/weread-douban
// @supportURL   https://github.com/Andy0526/weread-douban/issues
// @match        https://weread.qq.com/*
// @connect      book.douban.com
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addStyle
// @grant        GM_registerMenuCommand
// @run-at       document-idle
// @noframes
// ==/UserScript==
(() => {
'use strict';
// ============ lib/douban.js ============
/**
 * douban.js — dependency-free helpers to turn WeRead book metadata into a
 * Douban rating. No DOM APIs, no imports: safe in an MV3 service worker
 * (globalThis.fetch / JSON only) and in Node.
 *
 * Pipeline:  WeRead bookDetail -> {title, author, isbn}
 *   primary : GET https://book.douban.com/isbn/<isbn>/  (301 -> /subject/<id>/)
 *   fallback: GET https://book.douban.com/j/subject_suggest?q=<title>
 *             then pickBestMatch() -> GET /subject/<id>/
 * Finally parseSubjectHtml() on the subject page HTML.
 *
 * All network calls live in the caller; this module is pure parsing/matching
 * so it can be unit tested offline.
 */

// ---------------------------------------------------------------------------
// URL builders
// ---------------------------------------------------------------------------

/** Douban ISBN lookup URL. Douban answers 301 to /subject/<id>/ (or 404 if unknown). */
function isbnUrl(isbn) {
  return `https://book.douban.com/isbn/${encodeURIComponent(String(isbn).replace(/[-\s]/g, ''))}/`;
}

/** Canonical subject URL. */
function subjectUrl(subjectId) {
  return `https://book.douban.com/subject/${String(subjectId).replace(/[^\d]/g, '')}/`;
}

/** Title search fallback (returns JSON, includes id/url/title/author_name/year). */
function suggestUrl(title) {
  return `https://book.douban.com/j/subject_suggest?q=${encodeURIComponent(title)}`;
}

/** Pull the numeric subject id out of any douban book URL. */
function extractSubjectId(urlOrHtml) {
  const m = String(urlOrHtml || '').match(/book\.douban\.com\/subject\/(\d+)/);
  return m ? m[1] : '';
}

// ---------------------------------------------------------------------------
// Anti-bot / unrated detection
// ---------------------------------------------------------------------------

/**
 * Markers Douban serves instead of a subject page when it throttles/blocks:
 *  - HTTP 302/301 to https://sec.douban.com/... (captcha)
 *  - HTTP 403 page "禁止访问"
 *  - "有异常请求从你的 IP 发出" interstitial
 *  - "登录豆瓣" login wall returned to some clients
 * It is important NOT to confuse a normal subject page with these: every book
 * page contains ordinary "登录/注册" links, so only unambiguous markers count.
 */
const BLOCK_MARKERS = [
  /sec\.douban\.com/i,
  /<title>\s*禁止访问\s*<\/title>/i,
  /<title>\s*登录豆瓣\s*<\/title>/i,
  /有异常请求从你的\s*IP\s*发出/i,
  /检测到有异常请求/i,
  /id=["']captcha_image["']/i,
  /class=["']captcha["']/i,
  /访问豆瓣过于频繁/i,
];

/** True when the HTML is an anti-bot / login-wall page, not a book page. */
function detectBlocked(html) {
  if (!html) return true; // empty document = treat as unavailable, caller decides
  return BLOCK_MARKERS.some((re) => re.test(html));
}

/** True when we got a plausible subject page at all (before rating checks). */
function isSubjectPage(html) {
  return /property=["']v:itemreviewed["']/.test(html) || /<div id=["']info["']/.test(html);
}

// ---------------------------------------------------------------------------
// HTML parsing
// ---------------------------------------------------------------------------

const ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’', hellip: '…', middot: '·',
  mdash: '—', ndash: '–', times: '×', divide: '÷', deg: '°', copy: '©',
};

/** Decode the handful of entities Douban actually emits (no DOM available). */
function decodeEntities(s) {
  if (s == null) return '';
  return String(s)
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => safeChr(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => safeChr(parseInt(d, 10)))
    .replace(/&([a-z]+);/gi, (m, name) => {
      const key = name.toLowerCase();
      return Object.prototype.hasOwnProperty.call(ENTITIES, key) ? ENTITIES[key] : m;
    });
}
function safeChr(code) {
  try { return Number.isFinite(code) ? String.fromCodePoint(code) : ''; } catch { return ''; }
}

/** Strip tags + decode entities + collapse whitespace. */
function textOf(fragment) {
  return decodeEntities(String(fragment || '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function firstMatch(html, re) {
  const m = re.exec(html);
  return m ? m[1] : null;
}

/** Extract the <div id="info"> metadata block as labels -> array of strings. */
function parseInfoBlock(html) {
  const start = html.search(/<div id=["']info["']/i);
  if (start < 0) return {};
  const rest = html.slice(start);
  const end = rest.search(/<\/div>/i);
  const block = end > 0 ? rest.slice(0, end) : rest.slice(0, 4000);
  const out = {};
  // <span class="pl"> 作者</span>: <a ...>name</a><br/>
  const re = /<span class=["']pl["']>\s*([^<:：]+?)\s*[：:]?\s*<\/span>\s*[：:]?\s*([\s\S]*?)(?=<br\s*\/?>|<\/span>\s*<br|$)/g;
  let m;
  while ((m = re.exec(block))) {
    const label = m[1].replace(/\s+/g, '');
    const value = textOf(m[2]);
    if (!label) continue;
    if (!out[label]) out[label] = [];
    if (value) out[label].push(value);
  }
  return out;
}

/**
 * Parse a Douban /subject/<id>/ HTML page.
 *
 * @param {string} html  full page HTML
 * @returns {{
 *   ok: boolean, blocked: boolean, unrated: boolean,
 *   subjectId: string, title: string, authors: string[], translators: string[],
 *   rating: number|null, ratingText: string, votes: number|null,
 *   year: string, publisher: string, isbn: string, cover: string, url: string,
 *   error?: string
 * }}
 * `ok` means "a real subject page was parsed" (rating may be null if unrated).
 * `blocked` distinguishes anti-bot pages from unrated pages.
 */
function parseSubjectHtml(html) {
  const out = {
    ok: false,
    blocked: false,
    unrated: false,
    subjectId: '',
    title: '',
    authors: [],
    translators: [],
    rating: null,
    ratingText: '',
    votes: null,
    year: '',
    publisher: '',
    isbn: '',
    cover: '',
    url: '',
    error: '',
  };
  if (!html || typeof html !== 'string' || !html.trim()) {
    // Douban answers bot-like UAs with HTTP 418 and a zero-length body, so an
    // empty document is an anti-bot signal rather than an unrated book.
    out.blocked = true;
    out.error = 'empty-html';
    return out;
  }
  out.blocked = detectBlocked(html);
  if (out.blocked) {
    out.error = 'blocked';
    return out;
  }
  if (!isSubjectPage(html)) {
    out.error = 'not-a-subject-page';
    return out;
  }
  out.ok = true;

  out.subjectId =
    firstMatch(html, /<link[^>]+rel=["']canonical["'][^>]+href=["'][^"']*?\/subject\/(\d+)/i) ||
    firstMatch(html, /property=["']og:url["'][^>]+content=["'][^"']*?\/subject\/(\d+)/i) ||
    firstMatch(html, /\/subject\/(\d+)\/?["']/) ||
    '';

  out.title = decodeEntities(
    firstMatch(html, /<span[^>]+property=["']v:itemreviewed["'][^>]*>([\s\S]*?)<\/span>/i) || ''
  ).trim();

  // Rating: <strong class="ll rating_num" property="v:average"> 9.4 </strong>
  const ratingText = firstMatch(
    html,
    /property=["']v:average["'][^>]*>\s*([\d.]+)\s*</i
  );
  if (ratingText != null && ratingText !== '') {
    const n = parseFloat(ratingText);
    if (Number.isFinite(n) && n > 0) {
      out.rating = Math.round(n * 10) / 10;
      out.ratingText = String(ratingText).trim();
    }
  }

  // Votes: <span property="v:votes">3385</span>
  const votes = firstMatch(html, /property=["']v:votes["'][^>]*>\s*([\d,]+)\s*</i);
  if (votes != null) {
    const n = parseInt(String(votes).replace(/,/g, ''), 10);
    out.votes = Number.isFinite(n) ? n : null;
  }

  // Unrated detection: a valid subject page with no numeric v:average.
  // Douban keeps the element but empties it:
  //   <strong class="ll rating_num" property="v:average">  </strong>
  //   <div class="rating_right not_showed">
  //   <div class="ll bigstar00"></div>
  //   <a href="comments">评价人数不足</a>
  // IMPORTANT: "暂无评分"/"评价人数不足" also appear in sidebar recommendation
  // lists on normally-rated pages, so only inspect the #interest_sectl block.
  if (out.rating == null) {
    const secIdx = html.search(/id=["']interest_sectl["']/i);
    const secBlock = secIdx >= 0 ? html.slice(secIdx, secIdx + 4000) : '';
    const hasEmptyRatingEl = /property=["']v:average["'][^>]*>\s*<\/strong>/i.test(html);
    out.unrated =
      /not_showed/i.test(secBlock) ||
      /bigstar00/i.test(secBlock) ||
      /评价人数不足/.test(secBlock) ||
      hasEmptyRatingEl ||
      (out.votes == null && secIdx >= 0 ? true : false);
    if (!out.unrated) out.unrated = true; // numeric rating absent on a real subject page
  }

  const info = parseInfoBlock(html);
  const pick = (label) => (info[label] && info[label][0]) || '';
  out.publisher = pick('出版社');
  out.isbn = (pick('ISBN') || '').replace(/[^\dXx]/g, '');
  const yearRaw = pick('出版年') || pick('出版时间') || pick('出版日期') || '';
  const yearDigits = (yearRaw.match(/(\d{4})/) || [])[1];
  out.year = yearDigits || yearRaw.slice(0, 10);
  out.url = out.subjectId ? subjectUrl(out.subjectId) : '';

  // Authors / translators: prefer the labelled entries, splitting on " / ".
  const splitNames = (v) =>
    String(v || '')
      .split(/\s*[/／、]\s*|\s{2,}/)
      .map((s) => s.trim())
      .filter(Boolean);
  out.authors = splitNames(pick('作者'));
  out.translators = splitNames(pick('译者'));

  // Cover: <div id="mainpic"><a class="nbg" href=".../l/public/xxx.jpg"><img src="...">
  const mainpic = firstMatch(html, /id=["']mainpic["'][\s\S]{0,3000}?<\/div>/i) || '';
  out.cover = decodeEntities(
    firstMatch(mainpic, /href=["'](https?:\/\/[^"']+?\.(?:jpg|jpeg|png|webp))["']/i) ||
      firstMatch(mainpic, /(?:data-original|src)=["']([^"']+)["']/i) ||
      firstMatch(html, /<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i) ||
      firstMatch(html, /<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i) ||
      ''
  );

  if (!out.title && !out.subjectId) {
    out.ok = false;
    out.error = 'no-title-or-id';
  }
  return out;
}

/**
 * Parse https://book.douban.com/j/subject_suggest?q=... response text.
 * @returns {Array<{id:string,title:string,authors:string[],url:string,year:string,type:string,cover:string,raw:object}>}
 */
function parseSuggestJson(text) {
  let data;
  try {
    data = JSON.parse(String(text || '').trim() || '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  const out = [];
  for (const raw of data) {
    if (!raw || typeof raw !== 'object') continue;
    const url = String(raw.url || '');
    const id = String(raw.id || extractSubjectId(url) || '');
    if (!id) continue;
    const authorField =
      raw.author_name != null ? raw.author_name : raw.author != null ? raw.author : '';
    const authors = String(authorField)
      .split(/\s*[/／、]\s*/)
      .map((s) => s.trim())
      .filter(Boolean);
    out.push({
      id,
      title: decodeEntities(String(raw.title || '')).trim(),
      authors,
      url: url || subjectUrl(id),
      year: String(raw.year || ''),
      type: String(raw.type || ''),
      cover: String(raw.pic || ''),
      raw,
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// CJK normalisation + match scoring
// ---------------------------------------------------------------------------

/** Common trailing subtitle wrappers used by WeRead edition names. */
const EDITION_WORDS =
  /（(?:纪念版|珍藏纪念版|全新增订本|新增订版|修订版|新版|全集|全册|全三册|套装上下册|套装|同名电影原著|同名影视原著|影视原著|中英双语|插图版|精装版|典藏版|2026修订版|出版方特别版)）/g;

/**
 * Normalise a Chinese/English book title for comparison.
 * NFKC folds full-width punctuation -> ASCII, then we drop bracketed edition
 * notes / subtitles, punctuation and whitespace.
 */
function normalizeTitle(title) {
  let s = String(title || '');
  try { s = s.normalize('NFKC'); } catch { /* older engines */ }
  s = s.toLowerCase();
  s = s.replace(/^[\s《〈]+|[\s》〉]+$/g, '');
  // Strip up to 2 levels of bracketed groups: () [] 【】 {} 〈〉
  for (let i = 0; i < 2; i++) {
    s = s.replace(/[\(（\[【{〈][^\(（）\)\[\]【】{}〈〉]*[\)）\]】}〉]/g, ' ');
  }
  s = s.replace(EDITION_WORDS, ' ');
  s = s.replace(/[\s·・,，.。!！?？:：;；'"“”‘’\-—–_/\\|@#&*~`^+]+/g, '');
  return s.trim();
}

/** Variants of a title worth comparing: full, before first colon, before "副标题". */
function titleVariants(title) {
  const out = new Set();
  const add = (t) => {
    const n = normalizeTitle(t);
    if (n.length >= 2) out.add(n);
  };
  const raw = String(title || '');
  // Best-effort split before subtitle punctuation / 副标题 marker.
  const parts = raw.split(/[:：]|副标题|──|—|——/);
  add(raw);
  if (parts.length > 1) add(parts[0]);
  // Also strip trailing bracket groups that survived normalizeTitle.
  add(raw.replace(/[\(（\[【][^\)）\]】]*[\)）\]】]/g, ' '));
  return [...out];
}

/** Author names inside a WeRead/Douban author string. */
function authorNames(author) {
  let s = String(author || '');
  try { s = s.normalize('NFKC'); } catch { /* noop */ }
  // Drop realm/nationality markers and role suffixes.
  s = s
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/[\(（][^\)）]*[\)）]/g, ' ')
    .replace(/著|编著|主编|编|等|译|绘|口述|整理|校注/g, ' ');
  return s
    .split(/[\s,，、;；/／·・]+/)
    .map((x) => x.replace(/^[\-–—]+|[\-–—]+$/g, '').trim())
    .filter((x) => x.length >= 2);
}

/** Dice coefficient over character bigrams (works fine for CJK). */
function bigramSimilarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const grams = (s) => {
    const m = new Map();
    if (s.length === 1) { m.set(s, 1); return m; }
    for (let i = 0; i < s.length - 1; i++) {
      const g = s.slice(i, i + 2);
      m.set(g, (m.get(g) || 0) + 1);
    }
    return m;
  };
  const ga = grams(a), gb = grams(b);
  let inter = 0;
  for (const [g, c] of ga) inter += Math.min(c, gb.get(g) || 0);
  const total = (a.length - 1) + (b.length - 1);
  return total > 0 ? (2 * inter) / total : 0;
}

const COLLECTION_RE = /合集|全集|全册|全套|套装|全[一二三四五六七八九十\d]+[册卷]|共[一二三四五六七八九十\d]+[册卷]/;
const VOLUME_RE = /第[一二三四五六七八九十\d]+[卷册部]|[\u2160-\u217F]|卷[一二三四五六七八九十\d]+|[上下]册|[IVX]{1,4}(?![A-Za-z])/;

/**
 * Score one suggestion against the WeRead metadata.
 * @returns {{score:number, titleScore:number, authorMatch:boolean, exact:boolean}}
 */
function scoreSuggestion(suggestion, target) {
  const suggTitle = String(suggestion.title || '');
  const variants = titleVariants(target && target.title);
  const suggNorm = normalizeTitle(suggTitle);
  let titleScore = 0;
  let exact = false;
  for (const v of variants) {
    if (!v) continue;
    if (suggNorm === v) { titleScore = Math.max(titleScore, 1); exact = true; continue; }
    if (suggNorm.startsWith(v) || v.startsWith(suggNorm)) {
      // Prefix match: strong, but only if the shorter side is >= 4 chars when
      // it is a prefix of a much longer title (avoid 「三体」 matching everything).
      const shorter = Math.min(suggNorm.length, v.length);
      if (shorter >= 2) titleScore = Math.max(titleScore, 0.8);
      continue;
    }
    if (suggNorm.includes(v) || v.includes(suggNorm)) {
      titleScore = Math.max(titleScore, 0.62);
      continue;
    }
    titleScore = Math.max(titleScore, 0.5 * bigramSimilarity(suggNorm, v));
  }

  const targetNames = authorNames(target && target.author);
  const suggNames = authorNames(
    (suggestion.authors && suggestion.authors.join(' ')) || suggestion.author_name || ''
  );
  let authorMatch = false;
  for (const t of targetNames) {
    for (const s of suggNames) {
      if (t === s || t.includes(s) || s.includes(t)) { authorMatch = true; break; }
    }
    if (authorMatch) break;
  }

  // Multi-volume guard: if the WeRead title says 合集/全集/全册/套装 and the
  // candidate is a single volume (龙族Ⅰ/第三卷/上册...), the works differ in
  // scope even though the base title matches. Prefer a plain-title candidate
  // when one exists.
  const targetTitle = String((target && target.title) || '');
  const suggestionTitle = suggTitle;
  let collectionPenalty = 0;
  if (COLLECTION_RE.test(targetTitle) && VOLUME_RE.test(suggestionTitle)) {
    collectionPenalty = 0.12;
  }

  // Optional year tie-break: pass WeRead's publish year as target.year to pick
  // the edition closest to what WeRead is actually selling.
  let yearBonus = 0;
  const targetYear = toYear(target && target.year);
  const suggYear = toYear(suggestion && suggestion.year);
  if (targetYear && suggYear) {
    const diff = Math.abs(targetYear - suggYear);
    if (diff <= 1) yearBonus = 0.05;
    else if (diff <= 3) yearBonus = 0.02;
  }

  let score = titleScore - collectionPenalty + yearBonus;
  if (authorMatch) score += 0.3;
  // Tiny bonus for earlier hits so stable ordering wins ties.
  return {
    score: Math.round(score * 1000) / 1000,
    titleScore: Math.round(titleScore * 1000) / 1000,
    authorMatch,
    exact,
  };
}

/** First 4-digit year in a string/number, or 0. */
function toYear(v) {
  if (v == null) return 0;
  const m = String(v).match(/(\d{4})/);
  return m ? Number(m[1]) : 0;
}

/**
 * Pick the best suggest-API candidate for a WeRead book.
 *
 * @param {Array} suggestions results of parseSuggestJson()
 * @param {{title:string, author?:string}} target
 * @param {{minScore?:number, requireAuthor?:boolean}} [opts]
 * @returns {object|null} the suggestion (with .match metadata) or null
 */
function pickBestMatch(suggestions, target, opts = {}) {
  const minScore = opts.minScore != null ? opts.minScore : 0.62;
  if (!Array.isArray(suggestions) || !suggestions.length) return null;
  let best = null;
  let bestScore = -Infinity;
  for (const s of suggestions) {
    const scored = scoreSuggestion(s, target);
    let score = scored.score;
    if (opts.requireAuthor && !scored.authorMatch) score -= 0.5;
    if (score > bestScore) {
      bestScore = score;
      best = { ...s, match: scored };
    }
  }
  if (!best || bestScore < minScore) return null;
  // Reject weak title matches that only won via the author bonus.
  if (best.match.titleScore < 0.45) {
    // English/CJK titles that normalise very differently can still be valid if
    // the author matches exactly AND the year matches -- but with only title +
    // author available, do not risk a wrong badge.
    return null;
  }
  return best;
}

// ---------------------------------------------------------------------------
// ISBN normalisation (WeRead sometimes stores legacy 10-digit ISBNs)
// ---------------------------------------------------------------------------

/**
 * Normalise an ISBN for comparison: strips hyphens/spaces, uppercases the check
 * digit and converts a 10-digit ISBN to its 13-digit form.
 * Empirical case: WeRead 实践论 -> isbn "7010011648" while Douban's page shows
 * "9787010011646"; the /isbn/ lookup still resolves, so match checks must use
 * this normaliser.
 */
function normalizeIsbn(isbn) {
  let s = String(isbn || '').replace(/[^0-9Xx]/g, '').toUpperCase();
  if (s.length === 10 && /^[0-9]{9}[0-9X]$/.test(s)) {
    const core = '978' + s.slice(0, 9);
    let sum = 0;
    for (let i = 0; i < 12; i++) sum += Number(core[i]) * (i % 2 ? 3 : 1);
    return core + String((10 - (sum % 10)) % 10);
  }
  return s;
}

/** True when two ISBNs (10- or 13-digit, any punctuation) are the same book. */
function isbnMatches(a, b) {
  const na = normalizeIsbn(a);
  const nb = normalizeIsbn(b);
  return na.length >= 10 && na === nb;
}

// ---------------------------------------------------------------------------
// JSON / browser convenience
// ---------------------------------------------------------------------------

/**
 * Common request headers for Douban from an extension service worker.
 * NOTE: Referer is a forbidden header in fetch() and must NOT be set here.
 * The browsers UA is sent automatically; Accept is harmless.
 */
function doubanHeaders() {
  return {
    Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.6',
  };
}

/**
 * Classify a response status into a pipeline decision.
 * @returns {'ok'|'not-found'|'blocked'|'retry'|'error'}
 */
function classifyStatus(status) {
  if (status >= 200 && status < 300) return 'ok';
  if (status === 404) return 'not-found';
  if (status === 403 || status === 418) return 'blocked';
  if (status === 429) return 'retry';
  if (status >= 300 && status < 400) return 'blocked'; // sec.douban.com redirect
  return 'error';
}

/**
 * 从豆瓣搜索建议中取出“匹配率最高”的一组候选（同一书名/不同版本会并列）。
 * 返回按匹配分数从高到低的候选数组（含 match 元信息），用于“并列时取评分最高”的策略。
 */
function pickTopMatches(suggestions, target, opts = {}) {
  const minScore = opts.minScore != null ? opts.minScore : 0.62;
  const maxCandidates = opts.maxCandidates != null ? opts.maxCandidates : 3;
  const list = Array.isArray(suggestions) ? suggestions : [];
  if (!list.length) return [];
  const scored = [];
  for (const s of list) {
    const m = scoreSuggestion(s, target);
    if (m.score >= minScore && m.titleScore >= 0.45) {
      scored.push({ ...s, match: m, matchScore: m.score });
    }
  }
  if (!scored.length) return [];
  scored.sort((a, b) => b.matchScore - a.matchScore);
  const top = scored[0].matchScore;
  // 匹配率并列（同一本书的不同版本）的候选
  const tied = scored.filter((x) => x.matchScore >= top - 0.001).slice(0, maxCandidates);
  return tied.length ? tied : [scored[0]];
}

// ============ lib/weread.js ============
// lib/weread.js
// 微信读书：详情页 SSR 状态解析（无 DOM 依赖，可在 MV3 Service Worker 中运行）。

const STATE_MARKER = /window\.__INITIAL_STATE__\s*=\s*/;

function extractInitialState(html) {
  const text = String(html || '');
  const m = STATE_MARKER.exec(text);
  if (!m) return null;
  const start = m.index + m[0].length;
  // 用括号配对找到 JSON 的结尾（跳过字符串里的括号）
  let depth = 0;
  let inStr = false;
  let esc = false;
  let end = -1;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') inStr = true;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) {
        end = i + 1;
        break;
      }
    }
  }
  if (end < 0) return null;
  try {
    return JSON.parse(text.slice(start, end));
  } catch {
    return null;
  }
}

const FIELD_KEYS = ['title', 'author', 'isbn', 'publisher', 'publishTime', 'intro', 'category', 'bookId'];

function pickFields(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (!obj.title || !obj.author) return null;
  if (!Object.prototype.hasOwnProperty.call(obj, 'isbn') && !obj.intro) return null;
  const out = {};
  for (const k of FIELD_KEYS) if (obj[k] != null) out[k] = obj[k];
  return out;
}

// 从 INITIAL_STATE 中找出书籍信息对象
function findBookInfo(state) {
  if (!state || typeof state !== 'object') return null;
  const candidates = [
    state.reader && state.reader.bookInfo,
    state.bookReview && state.bookReview.bookInfo,
    state.book && state.book.bookInfo,
    state.bookInfo,
  ];
  for (const c of candidates) {
    const picked = pickFields(c);
    if (picked) return picked;
  }
  // 兜底：广度优先搜索
  const queue = [state];
  const seen = new Set();
  while (queue.length) {
    const cur = queue.shift();
    if (!cur || typeof cur !== 'object' || seen.has(cur)) continue;
    seen.add(cur);
    const picked = pickFields(cur);
    if (picked && (picked.isbn || picked.intro)) return picked;
    for (const key of Object.keys(cur)) {
      const v = cur[key];
      if (v && typeof v === 'object') queue.push(v);
    }
  }
  return null;
}

// 从任意 URL/href 中提取微信读书 bookId（形如 0ef32320543c290efcb91aa）
function parseBookIdFromHref(href) {
  if (!href) return '';
  const m = String(href).match(/\/(?:web\/)?(?:reader|bookDetail)\/([0-9a-zA-Z]{6,64})/);
  return m ? m[1] : '';
}

function bookDetailUrl(bookId) {
  return `https://weread.qq.com/web/bookDetail/${encodeURIComponent(String(bookId || ''))}`;
}

// 去掉微信读书书名里的推广后缀，便于与豆瓣比对（后台匹配兜底用）
function cleanWeReadTitle(title) {
  let t = String(title || '').trim();
  t = t.replace(/[（(](?:微信读书)?特别版[）)]/g, '');
  t = t.replace(/[（(][^（）()]{0,40}?(?:影视|影视原著|同名影视|主演|纪念版|新版|增订版|插图版|全[一二三四五六七八九十\d]+册)[^（）()]{0,40}?[）)]/g, '');
  return t.trim();
}

// 生成用于豆瓣搜索建议接口的干净书名：
// NFKC 归一化 -> 去括号内容 -> 截到冒号/顿号前 -> 去掉营销尾巴。经验证，脏书名会让 suggest 接口返回空数组。
function cleanSearchTitle(title) {
  let s = String(title || '').trim();
  if (!s) return '';
  try {
    s = s.normalize('NFKC');
  } catch {
    /* ignore */
  }
  // 去掉《》书名号
  s = s.replace(/^[《〈\s]+|[》〉\s]+$/g, '');
  // 去掉括号内容（最多两层）
  for (let i = 0; i < 2; i++) {
    s = s.replace(/[\(（\[【{〈][^\(（）\)\[\]【】{}〈〉]*[\)）\]】}〉]/g, ' ');
  }
  // 去掉“同名影视原著/纪念版/全集”等尾巴（括号去掉后可能残留）
  s = s.replace(/(同名影视原著|同名电影原著|影视原著|微信读书特别版|特别版|纪念版|珍藏版|全[一二三四五六七八九十\d]+[册卷]|套装|上下册|新增订版|修订版|新版|典藏版)$/g, ' ');
  // 副标题截断
  s = s.split(/[:：\/／]|——|—/)[0];
  s = s.replace(/\s+/g, ' ').trim();
  return s || String(title || '').trim();
}

// 从微信读书 HTML 中提取书籍信息：
//  1) 优先用页面里的 JSON-LD（<script type="application/ld+json">，@type=Book，含 isbn/name/author）
//  2) 退回 SSR 的 window.__INITIAL_STATE__
// 注意：页面上“活”的 window.__INITIAL_STATE__ 会被前端裁剪成 {user, reader}，所以务必直接抓服务端 HTML 再解析。
function extractBookInfoFromHtml(html) {
  const text = String(html || '');
  try {
    const scripts = text.matchAll(
      /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi,
    );
    for (const m of scripts) {
      let data;
      try {
        data = JSON.parse(m[1]);
      } catch {
        continue;
      }
      const items = Array.isArray(data) ? data : [data];
      for (const item of items) {
        if (!item || typeof item !== 'object') continue;
        if (item['@type'] !== 'Book') continue;
        let authors = [];
        if (Array.isArray(item.author)) {
          authors = item.author.map((a) => (a && a.name) || '').filter(Boolean);
        } else if (item.author && item.author.name) {
          authors = [item.author.name];
        }
        const info = {
          title: String(item.name || ''),
          author: authors.join(' / '),
          isbn: String(item.isbn || ''),
          bookId: String(item['@Id'] || ''),
          publisher: '',
          publishTime: '',
          intro: '',
        };
        if (info.title) return info;
      }
    }
  } catch {
    /* ignore */
  }
  const state = extractInitialState(text);
  return findBookInfo(state);
}

// 生成多组用于豆瓣搜索的书名（第一组为清洗后的书名；若搜不到再尝试去掉常见后缀的版本）
function searchTitleQueries(title) {
  const out = [];
  const add = (t) => {
    t = String(t || '').trim();
    if (t.length >= 2 && !out.includes(t)) out.push(t);
  };
  const base = cleanSearchTitle(title);
  add(base);
  const stripped = base
    .replace(
      /(全集|经典版|珍藏版|典藏版|精校版|完结版|修订版|新版|注释版|白话版|词话本|绣像本|原著|全[一二三四五六七八九十\d]+[册卷]|套装|上下册)+$/g,
      '',
    )
    .replace(/[·・]\s*$/,'')
    .trim();
  if (stripped !== base) add(stripped);
  return out.slice(0, 2);
}

// ============ bridge（GM 数据层） ============
// bridge.js —— 油猴脚本数据层：bookId -> 微信读书书籍信息 -> 豆瓣评分
// 依赖：上方已内联的 lib/douban.js 与 lib/weread.js 函数（isbnUrl/subjectUrl/suggestUrl/
// parseSubjectHtml/parseSuggestJson/pickBestMatch/normalizeIsbn/doubanHeaders/
// bookDetailUrl/extractBookInfoFromHtml/cleanSearchTitle）
const WRDB_CACHE_PREFIX = 'wr_douban:';
const WRDB_CACHE_VERSION = 6;
const WRDB_TTL_OK = 7 * 24 * 3600 * 1000;
const WRDB_TTL_MISS = 0; // 暂无评分/未收录不持久缓存，下次显示时重新查询
const WRDB_TTL_ERROR = 10 * 60 * 1000;

const wrDbMemCache = new Map();
const wrDbInflight = new Map();

const wrDbSleep = (ms) => new Promise((r) => setTimeout(r, ms));

function wrDbIsFresh(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.v !== WRDB_CACHE_VERSION) return false;
  // 只有成功拿到的评分才持久缓存（至少当天有效）；未收录/暂无评分每次都重新查
  const ttl =
    entry.status === 'ok'
      ? WRDB_TTL_OK
      : entry.status === 'error'
        ? WRDB_TTL_ERROR
        : WRDB_TTL_MISS;
  return ttl > 0 && Date.now() - (entry.ts || 0) < ttl;
}

function wrDbCacheGet(key) {
  try {
    const raw = typeof GM_getValue === 'function' ? GM_getValue(WRDB_CACHE_PREFIX + key, '') : '';
    return raw ? JSON.parse(raw) : undefined;
  } catch {
    return undefined;
  }
}

function wrDbCacheSet(key, value) {
  try {
    if (typeof GM_setValue === 'function') GM_setValue(WRDB_CACHE_PREFIX + key, JSON.stringify(value));
  } catch {
    /* ignore */
  }
}

function wrDbCacheClear() {
  try {
    if (typeof GM_listValues === 'function' && typeof GM_deleteValue === 'function') {
      for (const k of GM_listValues()) {
        if (String(k).startsWith(WRDB_CACHE_PREFIX)) GM_deleteValue(k);
      }
    }
  } catch {
    /* ignore */
  }
  wrDbMemCache.clear();
}

// GM_xmlhttpRequest 包装（跨域请求豆瓣）
function wrDbGmGet(url) {
  return new Promise((resolve) => {
    const finish = (r) => {
      let text = '';
      try {
        text = r && r.responseText ? r.responseText : '';
      } catch {
        text = '';
      }
      resolve({
        status: (r && r.status) || 0,
        ok: !!(r && r.status >= 200 && r.status < 300),
        url: (r && r.finalUrl) || url,
        text,
      });
    };
    try {
      GM_xmlhttpRequest({
        method: 'GET',
        url,
        anonymous: false,
        headers: doubanHeaders(),
        timeout: 15000,
        onload: finish,
        onerror: () => finish({ status: 0 }),
        ontimeout: () => finish({ status: 0 }),
      });
    } catch (e) {
      finish({ status: 0 });
    }
  });
}

// 微信读书同源页面直接用 fetch
async function wrDbFetchText(url, timeoutMs = 15000) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctl.signal, credentials: 'omit', cache: 'no-cache' });
    if (!res.ok) return '';
    return await res.text();
  } catch {
    return '';
  } finally {
    clearTimeout(timer);
  }
}

// 豆瓣请求并发控制：2 并发 + 约 1 秒间隔
function wrDbSemaphore(max) {
  let active = 0;
  const waiters = [];
  return {
    async acquire() {
      if (active < max) {
        active++;
        return;
      }
      await new Promise((resolve) => waiters.push(resolve));
      active++;
    },
    release() {
      active--;
      const next = waiters.shift();
      if (next) next();
    },
  };
}
const wrDbSem = wrDbSemaphore(1);
let wrDbLastDoubanAt = 0;
let wrDbBlockedUntil = 0;

async function wrDbDoubanGet(url) {
  if (wrDbBlockedUntil > Date.now()) {
    const wait = Math.min(wrDbBlockedUntil - Date.now(), 30000);
    if (wait > 0) await wrDbSleep(wait);
  }
  await wrDbSem.acquire();
  try {
    const gap = 1600 + Math.floor(Math.random() * 700) - (Date.now() - wrDbLastDoubanAt);
    if (gap > 0) await wrDbSleep(gap);
    wrDbLastDoubanAt = Date.now();
    const res = await wrDbGmGet(url);
    if (res.status === 403 || res.status === 418 || /sec\.douban\.com/.test(res.url || '') || /登录跳转页/.test(res.text || '')) {
      // 被豆瓣反爬拦截：暂停后续请求一段时间，避免越试越封
      wrDbBlockedUntil = Date.now() + 5 * 60 * 1000;
    }
    return res;
  } finally {
    wrDbSem.release();
  }
}

async function wrDbGetWeReadBookInfo(bookId, hint) {
  const key = 'wi:' + bookId;
  const cached = wrDbCacheGet(key);
  if (cached && cached.isbn && Date.now() - (cached.ts || 0) < 30 * 24 * 3600 * 1000) return cached;
  const info = {
    title: (hint && hint.title) || '',
    author: (hint && hint.author) || '',
    isbn: '',
    publishTime: '',
    ts: Date.now(),
  };
  const urls = [
    'https://weread.qq.com/web/bookDetail/' + encodeURIComponent(bookId),
    'https://weread.qq.com/web/reader/' + encodeURIComponent(bookId),
  ];
  for (const url of urls) {
    const html = await wrDbFetchText(url);
    if (!html) continue;
    const book = extractBookInfoFromHtml(html);
    if (!book) continue;
    info.title = book.title || info.title;
    info.author = book.author || info.author;
    info.isbn = book.isbn || '';
    info.publishTime = book.publishTime || '';
    if (info.isbn) break;
  }
  wrDbCacheSet(key, info);
  return info;
}

function wrDbMakeResult(parsed, extra) {
  const ok = parsed && parsed.ok === true;
  let status;
  if (!ok) status = parsed && parsed.blocked ? 'error' : 'notfound';
  else if (parsed.rating != null && parsed.rating > 0) status = 'ok';
  else if (parsed.unrated) status = 'unrated';
  else status = 'notfound';
  return {
    v: WRDB_CACHE_VERSION,
    status,
    rating: parsed && parsed.rating != null ? parsed.rating : null,
    votes: parsed && parsed.votes != null ? parsed.votes : null,
    url: (parsed && parsed.url) || '',
    subjectId: (parsed && parsed.subjectId) || '',
    doubanTitle: (parsed && parsed.title) || '',
    doubanAuthors: (parsed && parsed.authors) || [],
    isbn: (extra && extra.isbn) || '',
    matchedBy: (extra && extra.matchedBy) || '',
    query: (extra && extra.query) || '',
    error: (parsed && parsed.error) || '',
    ts: Date.now(),
  };
}

async function wrDbLookupOnDouban(info) {
  const title = info.title || '';
  const author = info.author || '';
  const year = (String(info.publishTime || '').match(/\d{4}/) || [])[0] || '';
  const isbn = normalizeIsbn(info.isbn);
  let isbnBlocked = false;

  if (isbn && isbn.length >= 10) {
    let res = await wrDbDoubanGet(isbnUrl(isbn));
    let parsed = parseSubjectHtml(res.text || '');
    if (parsed.blocked || res.status === 403 || res.status === 418) {
      isbnBlocked = true;
      await wrDbSleep(2000);
      res = await wrDbDoubanGet(isbnUrl(isbn));
      parsed = parseSubjectHtml(res.text || '');
    }
    if (parsed.ok && (parsed.rating != null || parsed.unrated)) {
      return wrDbMakeResult(parsed, { isbn, matchedBy: 'isbn' });
    }
  }

  // 搜索建议兜底：清洗后的书名 + 作者 + 出版年；搜不到时再尝试去掉“全集/经典版”等后缀
  const queries = searchTitleQueries(title);
  const candidates = [];
  for (const q of queries) {
    if (!q) continue;
    const sg = await wrDbDoubanGet(suggestUrl(q));
    if (sg.status === 403 || sg.status === 418) {
      return { v: WRDB_CACHE_VERSION, status: 'error', error: 'blocked', isbn, ts: Date.now() };
    }
    if (sg.status !== 200 || !sg.text) continue;
    const suggestions = parseSuggestJson(sg.text);
    // 取“匹配率最高”的候选组（同名不同版本会并列），后续在其中选评分最高的一版
    const tops = pickTopMatches(suggestions, { title, author, year });
    for (const cand of tops) {
      if (!candidates.some((c) => c.id === cand.id)) candidates.push(cand);
    }
    if (candidates.length) break;
  }
  let best = null;
  for (const cand of candidates.slice(0, 3)) {
    const res2 = await wrDbDoubanGet(subjectUrl(cand.id));
    const parsed2 = parseSubjectHtml(res2.text || '');
    if (parsed2.ok && (parsed2.rating != null || parsed2.unrated)) {
      if (!best || (parsed2.rating || 0) > (best.parsed.rating || 0)) best = { parsed: parsed2, cand };
    } else if (parsed2.blocked || res2.status === 0) {
      return { v: WRDB_CACHE_VERSION, status: 'error', error: 'blocked', isbn, ts: Date.now() };
    }
  }
  if (best) {
    return wrDbMakeResult(best.parsed, {
      isbn,
      matchedBy: candidates.length > 1 ? 'search-top' : 'search',
      query: queries[0],
    });
  }

  if (isbnBlocked) return { v: WRDB_CACHE_VERSION, status: 'error', error: 'blocked', isbn, ts: Date.now() };
  return { v: WRDB_CACHE_VERSION, status: 'notfound', isbn, ts: Date.now() };
}

async function wrDbLookupBook(bookId, hint) {
  if (!bookId) return { status: 'error', error: 'no-book-id' };
  const memKey = String(bookId);
  if (wrDbMemCache.has(memKey) && wrDbIsFresh(wrDbMemCache.get(memKey))) return wrDbMemCache.get(memKey);
  if (wrDbInflight.has(memKey)) return wrDbInflight.get(memKey);

  const job = (async () => {
    const cached = wrDbCacheGet(memKey);
    if (wrDbIsFresh(cached)) {
      wrDbMemCache.set(memKey, cached);
      return cached;
    }
    const info = await wrDbGetWeReadBookInfo(bookId, hint || {});
    const result = await wrDbLookupOnDouban(info);
    result.bookId = String(bookId);
    result.weReadTitle = info.title || '';
    result.weReadAuthor = info.author || '';
    result.isbn = result.isbn || info.isbn || '';
    wrDbMemCache.set(memKey, result);
    // 只缓存成功评分和短暂错误；未收录/暂无评分不落盘，下次重新查询
    if (result.status === 'ok' || result.status === 'error') {
      wrDbCacheSet(memKey, result);
    } else {
      try {
        if (typeof GM_deleteValue === 'function') GM_deleteValue(WRDB_CACHE_PREFIX + memKey);
      } catch {
        /* ignore */
      }
    }
    return result;
  })().finally(() => wrDbInflight.delete(memKey));

  wrDbInflight.set(memKey, job);
  return job;
}

// 提供给 content.js 的桥
function wrDbClearCacheFor(bookIds) {
  const ids = Array.isArray(bookIds) ? bookIds : [];
  for (const id of ids) {
    const key = String(id);
    try {
      if (typeof GM_deleteValue === 'function') GM_deleteValue(WRDB_CACHE_PREFIX + key);
    } catch {
      /* ignore */
    }
    wrDbMemCache.delete(key);
  }
}

window.__wrDoubanBridge = {
  lookup: (bookId, hint) => wrDbLookupBook(bookId, hint || {}),
  clearCache: (bookIds) => wrDbClearCacheFor(bookIds),
  clearAllCache: () => wrDbCacheClear(),
};

try {
  if (typeof GM_registerMenuCommand === 'function') {
    GM_registerMenuCommand('清除豆瓣评分缓存', () => {
      wrDbCacheClear();
      alert('已清除微信读书豆瓣评分缓存，刷新页面后重新查询。');
    });
  }
} catch {
  /* ignore */
}

// ============ content（注入 UI） ============
// content.js
// 微信读书网页版豆瓣评分（手动触发版）：
// 默认不抓取、不展示。页面右下角有「显示豆瓣评分」按钮，点击后才查询豆瓣并展示：
//   - 单本书页面（详情页 / 阅读器）：展示评分行、顶部栏小徽标、右下角悬浮评分
//   - 列表页（首页 / 榜单 / 分类 / 搜索 / 书架等）：右下角弹出评分面板（本页所有识别到的书），
//     同时尽量给书籍卡片加小徽标
(() => {
  if (window.__wrDoubanInjected) return;
  window.__wrDoubanInjected = true;

  const LOG = (...args) => console.debug('[豆瓣评分]', ...args);
  const DETAIL_ROW_ID = 'wr-douban-detail-row';
  const DIALOG_ID = 'wr-douban-dialog-row';
  const FLY_ROW_ID = 'wr-douban-flyleaf-row';
  const OUTLINE_ROW_ID = 'wr-douban-outline-row';
  const FLOATING_ID = 'wr-douban-floating';
  const TOGGLE_ID = 'wr-douban-toggle';
  // Bootstrap Icons (MIT)，统一 16×16：面板在右下角，列表向上展开
  // 展开时显示“收起”（chevron-bar-down：向下收回标题栏）；折叠时显示“展开”（chevron-bar-up：向上展开列表）
  const ICON_COLLAPSE =
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16" aria-hidden="true"><path fill-rule="evenodd" d="M3.646 4.146a.5.5 0 0 1 .708 0L8 7.793l3.646-3.647a.5.5 0 0 1 .708.708l-4 4a.5.5 0 0 1-.708 0l-4-4a.5.5 0 0 1 0-.708M1 11.5a.5.5 0 0 1 .5-.5h13a.5.5 0 0 1 0 1h-13a.5.5 0 0 1-.5-.5"/></svg>';
  const ICON_EXPAND =
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16" aria-hidden="true"><path fill-rule="evenodd" d="M3.646 11.854a.5.5 0 0 0 .708 0L8 8.207l3.646 3.647a.5.5 0 0 0 .708-.708l-4-4a.5.5 0 0 0-.708 0l-4 4a.5.5 0 0 0 0 .708M2.4 5.2c0 .22.18.4.4.4h10.4a.4.4 0 0 0 0-.8H2.8a.4.4 0 0 0-.4.4"/></svg>';
  const ICON_REFRESH =
    '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" fill="currentColor" viewBox="0 0 16 16" aria-hidden="true"><path fill-rule="evenodd" d="M8 3a5 5 0 1 0 4.546 2.914.5.5 0 0 1 .908-.417A6 6 0 1 1 8 2z"/><path d="M8 4.466V.534a.25.25 0 0 1 .41-.192l2.36 1.966c.12.1.12.284 0 .384L8.41 4.658A.25.25 0 0 1 8 4.466"/></svg>';
  const PANEL_ID = 'wr-douban-panel';

  const results = new Map(); // bookId -> result
  const requested = new Map(); // bookId -> 'pending' | 'done'
  const pageBooks = new Map(); // bookId -> { title, author }
  let enabled = false;
  let panelOpen = false;
  let panelCollapsed = false;
  let intervalId = 0;
  let scanTimer = 0;
  let scanQueued = false;

  // ---------------- 工具 ----------------

  function bookIdFromHref(href) {
    if (!href) return '';
    try {
      const u = new URL(href, location.origin);
      const m = u.pathname.match(/\/(?:web\/)?(?:reader|bookDetail)\/([0-9a-zA-Z]{6,64})/);
      return m ? m[1] : '';
    } catch {
      const m = String(href).match(/\/(?:web\/)?(?:reader|bookDetail)\/([0-9a-zA-Z]{6,64})/);
      return m ? m[1] : '';
    }
  }

  function currentBookIdFromPath() {
    const m = location.pathname.match(/\/(?:web\/)?(?:reader|bookDetail)\/([0-9a-zA-Z]{6,64})/);
    return m ? m[1] : '';
  }

  function isBookDetailPage() {
    return /^\/web\/bookDetail\//.test(location.pathname);
  }

  function isReaderPage() {
    return /^\/web\/reader\//.test(location.pathname);
  }

  function isSingleBookPage() {
    return isBookDetailPage() || isReaderPage();
  }

  function formatVotes(n) {
    if (!n || n <= 0) return '';
    if (n >= 10000) return `${(n / 10000).toFixed(1).replace(/\.0$/, '')}万人评价`;
    return `${n}人评价`;
  }

  function starString(rating) {
    const r = Math.max(0, Math.min(5, (Number(rating) || 0) / 2));
    const full = Math.floor(r);
    const half = r - full >= 0.25 && r - full < 0.75;
    return '★'.repeat(full) + (half ? '⯨' : '') + '☆'.repeat(Math.max(0, 5 - full - (half ? 1 : 0)));
  }

  function textOf(el) {
    return (el && el.textContent ? el.textContent : '').replace(/\s+/g, ' ').trim();
  }

  function firstText(sel, root) {
    const el = (root || document).querySelector(sel);
    return el ? textOf(el) : '';
  }

  function isDarkPage() {
    try {
      const bg = getComputedStyle(document.body).backgroundColor;
      const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (m) {
        const lum = (0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3])) / 255;
        return lum < 0.5;
      }
      const c = getComputedStyle(document.body).color;
      const cm = c.match(/rgba?\((\d+),\s*(\d+),(\d+)/);
      if (cm) {
        const lum = (0.299 * Number(cm[1]) + 0.587 * Number(cm[2]) + 0.114 * Number(cm[3])) / 255;
        return lum > 0.5;
      }
    } catch (e) {
      /* ignore */
    }
    return false;
  }

  // ---------------- 查询调度（只有开启后才发起请求） ----------------

  function collectBook(bookId, hint) {
    if (!bookId) return;
    const old = pageBooks.get(bookId) || {};
    const wr = hint && hint.weReadRating != null ? hint.weReadRating : old.weReadRating != null ? old.weReadRating : null;
    pageBooks.set(bookId, {
      title: (hint && hint.title) || old.title || '',
      author: (hint && hint.author) || old.author || '',
      weReadRating: wr,
    });
  }

  function hintFor(bookId) {
    if (isBookDetailPage()) {
      return {
        title: firstText('.bookInfo_right_header_title_text'),
        author: firstText('.bookInfo_author'),
        weReadRating: parseWeReadRating(firstText('.book_ratings_header')),
      };
    }
    if (isReaderPage()) {
      return {
        title: firstText('.wr_flyleaf_page_bookInfo_bookTitle') || firstText('.outline_book_detail_header_title'),
        author: firstText('.wr_flyleaf_page_bookInfo_author') || firstText('.outline_book_detail_header_author'),
        weReadRating: parseWeReadRating(
          firstText('.wr_flyleaf_module_rating_title') ||
            firstText('.reader_outline_header_meta_item_top') ||
            firstText('.outline_book_detail_header_meta_info_top'),
        ),
      };
    }
    return {};
  }

  function callLookup(bookId, hint) {
    return new Promise((resolve) => {
      const bridge = window.__wrDoubanBridge;
      if (bridge && typeof bridge.lookup === 'function') {
        Promise.resolve(bridge.lookup(bookId, hint || {})).then(
          (r) => resolve(r || null),
          () => resolve(null),
        );
        return;
      }
      try {
        chrome.runtime.sendMessage(
          { type: 'lookup', bookId, title: hint && hint.title, author: hint && hint.author },
          (resp) => {
            if (chrome.runtime.lastError) {
              LOG('lookup error', chrome.runtime.lastError.message);
              resolve(null);
              return;
            }
            resolve(resp && resp.ok ? resp.result : null);
          },
        );
      } catch (e) {
        LOG('sendMessage failed', e);
        resolve(null);
      }
    });
  }

  function lookup(bookId, hint) {
    if (!enabled || requested.has(bookId)) return;
    requested.set(bookId, 'pending');
    callLookup(bookId, hint)
      .then((result) => {
        requested.set(bookId, 'done');
        if (result) results.set(bookId, result);
        scheduleScan();
        renderPanel();
      })
      .catch(() => requested.set(bookId, 'done'));
  }

  // ===== 高亮/突出规则：按「豆瓣评分」判断，阈值可手动输入（0~10，保留一位小数） =====
  let highThreshold = 8.5; // 豆瓣评分 >= 该值视为高分

  function clampThreshold(v) {
    const n = Number(v);
    if (!Number.isFinite(n)) return highThreshold;
    return Math.round(Math.max(0, Math.min(10, n)) * 10) / 10;
  }

  function loadSettings() {
    try {
      const saved = parseFloat(localStorage.getItem('wr_douban_high_threshold'));
      if (Number.isFinite(saved)) highThreshold = clampThreshold(saved);
      panelCollapsed = localStorage.getItem('wr_douban_panel_collapsed') === '1';
    } catch (e) {
      /* ignore */
    }
  }

  function saveSettings() {
    try {
      localStorage.setItem('wr_douban_high_threshold', String(highThreshold));
      localStorage.setItem('wr_douban_panel_collapsed', panelCollapsed ? '1' : '0');
    } catch (e) {
      /* ignore */
    }
  }

  function parseWeReadRating(text) {
    const m = String(text || '')
      .replace(/\s+/g, '')
      .match(/推荐值?([\d.]+)%|([\d.]+)%/);
    if (!m) return null;
    const n = parseFloat(m[1] || m[2]);
    return Number.isFinite(n) ? Math.round(n * 10) / 10 : null;
  }

  function getBookInfo(bookId) {
    return pageBooks.get(bookId) || {};
  }

  function isHighlighted(result) {
    return !!result && result.status === 'ok' && Number(result.rating) >= highThreshold;
  }

  function highlightTag() {
    return '高分';
  }

  function refreshHighlights() {
    if (!enabled) return;
    document
      .querySelectorAll('.wr-douban-badge, .wr-douban-detail, #' + FLOATING_ID)
      .forEach((el) => el.remove());
    scan();
    renderPanel();
  }

  // ---------------- 徽标 / 评分行 ----------------  // ---------------- 徽标 / 评分行 ----------------  // ---------------- 徽标 / 评分行 ----------------

  function createCardBadge(result) {
    if (!result || result.status === 'error') return null;
    const a = document.createElement('a');
    a.className = 'wr-douban-badge';
    a.dataset.wrDoubanBookId = result.bookId || '';
    if (result.status === 'notfound') {
      a.classList.add('wr-douban-badge--none');
      a.title = '豆瓣读书未收录此书';
      a.innerHTML = '<span class="wr-db-label">豆瓣</span><span class="wr-db-score">未收录</span>';
      return a;
    }
    if (result.status === 'unrated') {
      a.classList.add('wr-douban-badge--none');
      a.title = '豆瓣读书：暂无评分';
      a.innerHTML = '<span class="wr-db-label">豆瓣</span><span class="wr-db-score">暂无评分</span>';
      return a;
    }
    a.href = result.url || '#';
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noopener noreferrer');
    const wr = getBookInfo(result.bookId).weReadRating;
    a.title = `豆瓣读书 ${result.rating} 分${wr != null ? ` · 微信推荐值 ${wr}%` : ''}${
      isHighlighted(result) ? ' · ' + highlightTag() : ''
    }${result.votes ? ' · ' + formatVotes(result.votes) : ''}${
      result.doubanTitle ? ' · 《' + result.doubanTitle + '》' : ''
    }`;
    if (isHighlighted(result)) a.classList.add('wr-douban-badge--high');
    a.innerHTML =
      `<span class="wr-db-star">★</span>` +
      `<span class="wr-db-score">${result.rating.toFixed(1)}</span>` +
      `<span class="wr-db-label">豆瓣</span>`;
    return a;
  }

  function createDetailRow(result, { compact = false } = {}) {
    if (!result || result.status === 'error') return null;
    const a = document.createElement('a');
    a.className = 'wr-douban-detail' + (compact ? ' wr-douban-detail--compact' : '');
    if (result.status === 'notfound') {
      a.classList.add('wr-douban-detail--none');
      a.title = '豆瓣读书未收录此书';
      a.innerHTML = `<span class="wr-db-detail-label">豆瓣评分</span><span class="wr-db-detail-none">豆瓣未收录</span>`;
      return a;
    }
    if (result.status === 'unrated') {
      a.classList.add('wr-douban-detail--none');
      a.title = '豆瓣读书：暂无评分';
      a.innerHTML = `<span class="wr-db-detail-label">豆瓣评分</span><span class="wr-db-detail-none">暂无评分</span>`;
      return a;
    }
    a.href = result.url || '#';
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noopener noreferrer');
    a.title = `在豆瓣读书查看《${result.doubanTitle || ''}》`;
    const high = isHighlighted(result);
    if (high) a.classList.add('wr-douban-detail--high');
    const votes = formatVotes(result.votes);
    a.innerHTML =
      `<span class="wr-db-detail-label">豆瓣评分</span>` +
      `<span class="wr-db-detail-score">${result.rating.toFixed(1)}</span>` +
      `<span class="wr-db-detail-stars">${starString(result.rating)}</span>` +
      (votes ? `<span class="wr-db-detail-votes">${votes}</span>` : '') +
      (high ? `<span class="wr-db-detail-high">${highlightTag()}</span>` : '') +
      `<span class="wr-db-detail-link">豆瓣主页 →</span>`;
    return a;
  }

  // ---------------- 单本书页面注入 ----------------

  function injectDetail(result) {
    const bookId = result.bookId;
    if (!bookId) return;
    const existing = document.getElementById(DETAIL_ROW_ID);
    if (existing && existing.dataset.wrDoubanBookId === bookId) return;
    const anchor =
      document.querySelector('.bookInfo_intro') ||
      document.querySelector('.bookInfo_right_header') ||
      document.querySelector('.bookInfo_right') ||
      document.querySelector('.bookInfo_cover');
    if (!anchor || !anchor.parentElement) return;
    if (existing) existing.remove();
    const row = createDetailRow(result);
    if (!row) return;
    if (isDarkPage()) row.classList.add('wr-douban-dark');
    row.id = DETAIL_ROW_ID;
    row.dataset.wrDoubanBookId = bookId;
    anchor.insertAdjacentElement('afterend', row);
  }

  function injectRatingHeaderBadge(result) {
    const header = document.querySelector('.book_ratings_header');
    if (!header || header.querySelector('.wr-douban-badge')) return;
    const badge = createCardBadge(result);
    if (!badge) return;
    badge.classList.add('wr-douban-badge--inline');
    header.appendChild(badge);
  }

  function injectDialog(result) {
    const introPara = document.querySelector('.introDialog_content_intro_para');
    if (!introPara || !introPara.parentElement || document.getElementById(DIALOG_ID)) return;
    const row = createDetailRow(result, { compact: true });
    if (!row) return;
    row.id = DIALOG_ID;
    introPara.parentElement.appendChild(row);
  }

  function injectFlyleaf(result) {
    const ratingTitle = document.querySelector('.wr_flyleaf_module_rating_title');
    if (ratingTitle && ratingTitle.parentElement) {
      const parent = ratingTitle.parentElement;
      let row = parent.querySelector('.wr-douban-detail');
      if (row && row.dataset.wrDoubanBookId === result.bookId) return;
      if (row) row.remove();
      row = createDetailRow(result, { compact: true });
      if (!row) return;
      if (isDarkPage()) row.classList.add('wr-douban-dark');
      row.id = FLY_ROW_ID;
      row.dataset.wrDoubanBookId = result.bookId;
      row.classList.add('wr-douban-detail--flyleaf');
      ratingTitle.insertAdjacentElement('afterend', row);
      return;
    }
    const alt = document.querySelector('.horizontalReaderCoverPage_content_details .book_ratings_container');
    if (alt) {
      if (alt.querySelector('.wr-douban-badge')) return;
      const badge = createCardBadge(result);
      if (!badge) return;
      badge.classList.add('wr-douban-badge--inline');
      alt.appendChild(badge);
      return;
    }
    const authorEl = document.querySelector('.wr_flyleaf_page_bookInfo_author');
    if (authorEl) {
      if (authorEl.parentElement && authorEl.parentElement.querySelector('.wr-douban-badge')) return;
      const badge = createCardBadge(result);
      if (!badge) return;
      badge.classList.add('wr-douban-badge--inline');
      authorEl.insertAdjacentElement('afterend', badge);
    }
  }

  function getVisibleOutlineRoot() {
    const el = document.querySelector('.wr_outline_book_detail_main');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width > 4 && r.height > 4) return el;
    return null;
  }

  function injectOutlineBookDetail(result) {
    if (!result.bookId) return;
    const metaWrapper = document.querySelector('.outline_book_detail_header_meta_info_wrapper');
    const metaTop =
      document.querySelector('.reader_outline_header_meta_item_top') ||
      document.querySelector('.outline_book_detail_header_meta_info_top');
    if (!metaWrapper && !metaTop) return;
    const dark = isDarkPage();
    if (metaTop && !metaTop.querySelector('.wr-douban-badge')) {
      const badge = createCardBadge(result);
      badge.classList.add('wr-douban-badge--inline');
      if (dark) badge.classList.add('wr-douban-dark');
      metaTop.appendChild(badge);
    }
    const existing = document.getElementById(OUTLINE_ROW_ID);
    if (existing && existing.dataset.wrDoubanBookId === result.bookId) return;
    if (existing) existing.remove();
    const row = createDetailRow(result, { compact: true });
    if (!row) return;
    row.id = OUTLINE_ROW_ID;
    row.dataset.wrDoubanBookId = result.bookId;
    row.classList.add('wr-douban-detail--outline');
    if (dark) row.classList.add('wr-douban-dark');
    if (metaWrapper) metaWrapper.insertAdjacentElement('afterend', row);
    else metaTop.insertAdjacentElement('afterend', row);
  }

  function injectReaderTopBar(result) {
    const bar = document.querySelector('.readerTopBar');
    if (!bar) return;
    const title = bar.querySelector('.readerTopBar_title_link') || bar.querySelector('.readerTopBar_title');
    if (!title || title.querySelector('.wr-douban-badge')) return;
    const badge = createCardBadge(result);
    if (!badge) return;
    badge.classList.add('wr-douban-badge--inline', 'wr-douban-badge--topbar');
    if (isDarkPage()) badge.classList.add('wr-douban-dark');
    title.appendChild(badge);
  }

  function injectFloatingChip(result) {
    if (!isReaderPage()) return;
    let chip = document.getElementById(FLOATING_ID);
    const text =
      result.status === 'notfound'
        ? '豆瓣 · 未收录'
        : result.status === 'unrated'
          ? '豆瓣 · 暂无评分'
          : `豆瓣 · ${result.rating.toFixed(1)} 分${isHighlighted(result) ? ' · ' + highlightTag() : ''}`;
    if (chip) {
      if (chip.dataset.wrDoubanBookId !== result.bookId) {
        chip.dataset.wrDoubanBookId = result.bookId;
        chip.querySelector('.wr-douban-floating-text').textContent = text;
        if (result.status !== 'unrated' && result.url) chip.href = result.url;
      }
      return;
    }
    chip = document.createElement('a');
    chip.id = FLOATING_ID;
    chip.className = 'wr-douban-floating';
    chip.dataset.wrDoubanBookId = result.bookId || '';
    if (result.status === 'unrated' || result.status === 'notfound') chip.classList.add('wr-douban-floating--none');
    else if (isHighlighted(result)) chip.classList.add('wr-douban-floating--high');
    else chip.href = result.url || '#';
    chip.setAttribute('target', '_blank');
    chip.setAttribute('rel', 'noopener noreferrer');
    chip.title = `豆瓣读书《${result.doubanTitle || ''}》${result.votes ? ' · ' + formatVotes(result.votes) : ''}`;
    chip.innerHTML =
      '<span class="wr-douban-floating-star">★</span>' +
      '<span class="wr-douban-floating-text">' + text + '</span>' +
      '<span class="wr-douban-floating-arrow">↗</span>';
    document.body.appendChild(chip);
  }

  // ---------------- 列表卡片注入 ----------------

  function appendAfter(target, badge) {
    if (!target || !target.parentElement) return false;
    const parent = target.parentElement;
    if (parent.querySelector(':scope > .wr-douban-badge')) return true;
    target.insertAdjacentElement('afterend', badge);
    return true;
  }

  function injectMiniCard(anchor, result) {
    if (anchor.dataset.wrDoubanCard === result.bookId) return;
    const badge = createCardBadge(result);
    if (!badge) return;
    badge.classList.add('wr-douban-badge--card');
    const ratingEl =
      anchor.querySelector('.wr_index_page_mini_bookInfo_content_recommend_lang') ||
      anchor.querySelector('[class*="recommend"]') ||
      anchor.querySelector('.wr_index_page_mini_bookInfo_content_author') ||
      anchor.querySelector('[class*="content_info"]');
    if (appendAfter(ratingEl, badge)) anchor.dataset.wrDoubanCard = result.bookId;
  }

  function injectBookListItem(li, result) {
    if (li.dataset.wrDoubanCard === result.bookId) return;
    const badge = createCardBadge(result);
    if (!badge) return;
    badge.classList.add('wr-douban-badge--card');
    const target =
      li.querySelector('.wr_bookList_item_reading_percent') ||
      li.querySelector('.wr_bookList_item_reading') ||
      li.querySelector('.wr_bookList_item_info') ||
      li;
    if (target === li) {
      if (li.querySelector('.wr-douban-badge')) return;
      li.appendChild(badge);
      li.dataset.wrDoubanCard = result.bookId;
      return;
    }
    if (appendAfter(target, badge)) li.dataset.wrDoubanCard = result.bookId;
  }

  function injectSuggestionCard(anchor, result) {
    if (anchor.dataset.wrDoubanCard === result.bookId) return;
    if (anchor.querySelector('.wr-douban-badge')) return;
    const badge = createCardBadge(result);
    if (!badge) return;
    badge.classList.add('wr-douban-badge--card');
    const target =
      anchor.querySelector('.wr_suggestion_card_content_reason') ||
      anchor.querySelector('[class*="content_reason"]') ||
      anchor;
    if (target === anchor) anchor.appendChild(badge);
    else appendAfter(target, badge);
    anchor.dataset.wrDoubanCard = result.bookId;
  }

  function findTitleElement(card) {
    if (!card) return null;
    const direct = card.querySelector(
      '.wr_index_mini_shelf_card_content_title, .wr_index_page_mini_bookInfo_content_title_name, .wr_bookList_item_title, .wr_suggestion_card_content_title',
    );
    if (direct) return direct;
    const byClass = [...card.querySelectorAll('[class*="title" i]')].find((el) => {
      const t = (el.textContent || '').trim();
      return t.length >= 2 && t.length <= 80 && el.children.length === 0;
    });
    if (byClass) return byClass;
    return (
      [...card.querySelectorAll('p, h3, h4, span, div')].find((el) => {
        if (el.children.length !== 0) return false;
        const t = (el.textContent || '').trim();
        return t.length >= 2 && t.length <= 60 && /[\u4e00-\u9fa5A-Za-z]/.test(t);
      }) || null
    );
  }

  function findGenericContainer(anchor) {
    let el = anchor;
    for (let i = 0; i < 6 && el && el !== document.body; i++) {
      if (
        el.querySelector &&
        el.querySelector('[class*="bookInfo"], [class*="book_item"], [class*="bookList"], [class*="shelf"]')
      ) {
        return el;
      }
      el = el.parentElement;
    }
    return anchor.parentElement || anchor;
  }

  function injectGenericCard(anchor, result) {
    const card = findGenericContainer(anchor);
    if (!card || card.dataset.wrDoubanCard === result.bookId) return;
    if (card.querySelector('.wr-douban-badge')) {
      card.dataset.wrDoubanCard = result.bookId;
      return;
    }
    const badge = createCardBadge(result);
    if (!badge) return;
    badge.classList.add('wr-douban-badge--card');
    const titleEl = findTitleElement(card);
    if (titleEl && titleEl.parentElement) titleEl.insertAdjacentElement('afterend', badge);
    else card.appendChild(badge);
    card.dataset.wrDoubanCard = result.bookId;
  }

  function injectMiniShelfCard(card, result) {
    if (!card || card.dataset.wrDoubanCard === result.bookId) return;
    if (card.querySelector('.wr-douban-badge')) {
      card.dataset.wrDoubanCard = result.bookId;
      return;
    }
    const titleEl =
      card.querySelector('.wr_index_mini_shelf_card_content_title') || card.querySelector('[class*="title"]');
    const badge = createCardBadge(result);
    if (!badge) return;
    badge.classList.add('wr-douban-badge--card');
    if (titleEl && titleEl.parentElement) titleEl.insertAdjacentElement('afterend', badge);
    else card.appendChild(badge);
    card.dataset.wrDoubanCard = result.bookId;
  }

  // ---------------- 扫描 ----------------

  function hintsFromCard(anchor) {
    const card = anchor.closest('[class*="bookInfo"]') || anchor;
    const lines = (card.innerText || '')
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
    let title = '';
    let author = '';
    for (const line of lines) {
      if (/^推荐值|^\d+(\.\d+)?%$|人点评|微信读书|人在读|推荐$/.test(line)) continue;
      if (!title) title = line.replace(/^\d+\s*[.、]?\s*/, '');
      else if (!author && /[\u4e00-\u9fa5A-Za-z]/.test(line)) {
        author = line;
        break;
      }
    }
    return { title, author, weReadRating: parseWeReadRating(card.innerText) };
  }

  function hintsFromListItem(li) {
    return {
      title: firstText('.wr_bookList_item_title', li),
      author: firstText('.wr_bookList_item_author', li) || firstText('[class*="author"]', li),
      weReadRating: parseWeReadRating(firstText('.wr_bookList_item_reading', li)),
    };
  }

  function requestIfNeeded(bookId, hint) {
    if (!bookId) return null;
    collectBook(bookId, hint);
    const result = results.get(bookId);
    if (result) return result.status === 'error' ? null : result;
    if (!requested.has(bookId)) lookup(bookId, hint);
    return null;
  }

  function scan() {
    if (!enabled) return;
    try {
      if (isBookDetailPage()) {
        const id = currentBookIdFromPath();
        const result = requestIfNeeded(id, hintFor(id));
        if (result) {
          injectDetail(result);
          injectRatingHeaderBadge(result);
          injectDialog(result);
        }
      } else if (isReaderPage()) {
        const id = currentBookIdFromPath();
        const result = requestIfNeeded(id, hintFor(id));
        if (result) {
          if (getVisibleOutlineRoot()) injectOutlineBookDetail(result);
          else if (document.querySelector('.wr_flyleaf_page_bookInfo')) injectFlyleaf(result);
          injectReaderTopBar(result);
          injectFloatingChip(result);
        }
      }

      document.querySelectorAll('a.wr_index_page_mini_bookInfo').forEach((a) => {
        const id = bookIdFromHref(a.getAttribute('href'));
        if (!id) return;
        const result = requestIfNeeded(id, hintsFromCard(a));
        if (result) injectMiniCard(a, result);
      });

      document.querySelectorAll('li.wr_bookList_item').forEach((li) => {
        const link =
          li.querySelector('a.wr_bookList_item_link') ||
          li.querySelector('a[href*="/web/reader/"], a[href*="/web/bookDetail/"]');
        const id = link ? bookIdFromHref(link.getAttribute('href')) : '';
        if (!id) return;
        const result = requestIfNeeded(id, hintsFromListItem(li));
        if (result) injectBookListItem(li, result);
      });

      document.querySelectorAll('a.wr_suggestion_card_wrapper').forEach((a) => {
        const id = bookIdFromHref(a.getAttribute('href'));
        if (!id) return;
        const result = requestIfNeeded(id, hintsFromCard(a));
        if (result) injectSuggestionCard(a, result);
      });

      document.querySelectorAll('.wr_index_mini_shelf_card').forEach((card) => {
        const link = card.querySelector('a[href]') || card;
        const href = link.getAttribute('href') || '';
        if (/mpReader|mpreader|mp_reader/i.test(href)) return; // 公众号文章，没有豆瓣条目
        const id = bookIdFromHref(href);
        if (!id) return;
        const result = requestIfNeeded(id, {
          title: firstText('.wr_index_mini_shelf_card_content_title', card),
          author: firstText('.wr_index_mini_shelf_card_content_author', card),
        });
        if (result) injectMiniShelfCard(card, result);
      });

      document.querySelectorAll('a[href*="/web/reader/"], a[href*="/web/bookDetail/"]').forEach((a) => {
        if (
          a.matches(
            '.wr_index_page_mini_bookInfo, .wr_suggestion_card_wrapper, .wr_book_list_item_link, .wr_index_mini_shelf_card',
          ) ||
          a.closest('li.wr_bookList_item') ||
          a.closest('.wr_index_page_mini_bookInfo') ||
          a.closest('.wr_suggestion_card_wrapper') ||
          a.closest('.wr_index_mini_shelf_card')
        ) {
          return;
        }
        const id = bookIdFromHref(a.getAttribute('href'));
        if (!id) return;
        const result = requestIfNeeded(id, hintsFromCard(a));
        if (result) injectGenericCard(a, result);
      });

      renderPanel();
    } catch (e) {
      LOG('scan failed', e);
    }
  }

  function scheduleScan() {
    if (!enabled) return;
    if (scanQueued) return;
    scanQueued = true;
    clearTimeout(scanTimer);
    scanTimer = setTimeout(() => {
      scanQueued = false;
      scan();
    }, 200);
  }

  // ---------------- 面板 / 按钮 / 开关 ----------------

  function escapeHtml(s) {
    return String(s || '').replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
  }

  function ensurePanel() {
    let panel = document.getElementById(PANEL_ID);
    if (panel) return panel;
    panel = document.createElement('div');
    panel.id = PANEL_ID;
    panel.className = 'wr-douban-panel';
    panel.innerHTML =
      '<div class="wr-douban-panel-header">' +
      '<span class="wr-douban-panel-title">豆瓣评分</span>' +
      '<span class="wr-douban-panel-count"></span>' +
      '<button type="button" class="wr-douban-panel-refresh wr-douban-icon-btn" title="忽略缓存，重新获取本页所有评分" aria-label="重新获取评分">' + ICON_REFRESH + '</button>' +
      '<button type="button" class="wr-douban-panel-collapse wr-douban-icon-btn" title="折叠评分列表" aria-label="折叠评分列表">' + ICON_COLLAPSE + '</button>' +
      '</div>' +
      '<div class="wr-douban-panel-settings">' +
      '<span class="wr-douban-settings-label">高亮阈值</span>' +
      '<span class="wr-douban-settings-text">豆瓣评分 ≥</span>' +
      '<input class="wr-douban-settings-threshold" type="number" step="0.1" min="0" max="10" inputmode="decimal" title="豆瓣评分范围 0~10，保留一位小数" />' +
      '<span class="wr-douban-settings-unit">分</span>' +
      '<span class="wr-douban-settings-hint">豆瓣评分 0~10 分</span>' +
      '</div>' +
      '<div class="wr-douban-panel-body"></div>' +
      '<div class="wr-douban-panel-tip"></div>';
    document.body.appendChild(panel);
    panel.querySelector('.wr-douban-panel-collapse').addEventListener('click', (e) => {
      e.stopPropagation();
      togglePanelCollapsed();
    });
    panel.querySelector('.wr-douban-panel-header').addEventListener('click', () => togglePanelCollapsed());
    panel.querySelector('.wr-douban-panel-refresh').addEventListener('click', (e) => {
      e.stopPropagation();
      refreshAllRatings();
    });

    const thresholdEl = panel.querySelector('.wr-douban-settings-threshold');
    const syncControls = () => {
      thresholdEl.value = highThreshold.toFixed(1);
    };
    syncControls();
    const apply = () => {
      highThreshold = clampThreshold(thresholdEl.value);
      saveSettings();
      syncControls();
      refreshHighlights();
      renderPanel();
    };
    thresholdEl.addEventListener('change', apply);
    thresholdEl.addEventListener('blur', apply);
    thresholdEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        thresholdEl.blur();
      }
    });
    panel._wrSyncControls = syncControls;
    return panel;
  }

  function syncPanelCollapsed() {
    const panel = document.getElementById(PANEL_ID);
    if (!panel) return;
    panel.classList.toggle('wr-douban-panel--collapsed', panelCollapsed);
    const btn = panel.querySelector('.wr-douban-panel-collapse');
    if (btn) {
      btn.innerHTML = panelCollapsed ? ICON_EXPAND : ICON_COLLAPSE;
      btn.title = panelCollapsed ? '展开评分列表' : '折叠评分列表';
      btn.setAttribute('aria-label', btn.title);
    }
  }

  function togglePanelCollapsed() {
    if (!panelOpen) return;
    panelCollapsed = !panelCollapsed;
    saveSettings();
    syncPanelCollapsed();
    renderPanel();
  }

  // 强制重新获取本页所有书的评分（忽略缓存）
  function refreshAllRatings() {
    const ids = [...pageBooks.keys()];
    const bridge = window.__wrDoubanBridge;
    if (bridge && typeof bridge.clearCache === 'function') {
      bridge.clearCache(ids);
    } else if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.sendMessage) {
      try {
        chrome.runtime.sendMessage({ type: 'clearCache', bookIds: ids }, () => {
          if (chrome.runtime.lastError) {
            /* ignore */
          }
        });
      } catch (e) {
        /* ignore */
      }
    }
    for (const id of ids) {
      results.delete(id);
      requested.delete(id);
    }
    scan();
    renderPanel();
  }

  function renderPanel() {
    if (!panelOpen) return;
    const panel = document.getElementById(PANEL_ID);
    if (!panel) return;
    const body = panel.querySelector('.wr-douban-panel-body');
    const count = panel.querySelector('.wr-douban-panel-count');
    const tip = panel.querySelector('.wr-douban-panel-tip');
    const items = [...pageBooks.entries()];
    if (tip) {
      tip.textContent = `金底行 = 豆瓣评分 ≥ ${highThreshold.toFixed(1)} 分 · 评分当天内复用缓存，点 ↻ 强制重新获取`;
    }
    let rated = 0;
    const rows = items
      .map(([bookId, info]) => {
        const r = results.get(bookId);
        const wr = info.weReadRating;
        const highlighted = r ? isHighlighted(r) : false;
        const wrHtml = wr != null ? `<span class="wr-douban-panel-row-wr">微信 ${wr}%</span>` : '';
        let statusHtml = '<span class="wr-douban-panel-row-muted">查询中…</span>';
        let cls = highlighted ? ' wr-douban-panel-row--high' : '';
        if (r) {
          if (r.status === 'ok') {
            rated++;
            if (highlighted) {
              statusHtml =
                `<span class="wr-douban-panel-row-score">★ ${r.rating.toFixed(1)}</span>` +
                `<span class="wr-douban-panel-row-high">${highlightTag()}</span>`;
            } else {
              statusHtml = `<span class="wr-douban-panel-row-score">★ ${r.rating.toFixed(1)}</span>`;
            }
          } else if (r.status === 'unrated') {
            statusHtml = '<span class="wr-douban-panel-row-muted">暂无评分</span>';
            cls += ' wr-douban-panel-row--muted';
          } else if (r.status === 'notfound') {
            statusHtml = '<span class="wr-douban-panel-row-muted">豆瓣未收录</span>';
            cls += ' wr-douban-panel-row--muted';
          } else {
            statusHtml = '<span class="wr-douban-panel-row-muted">获取失败</span>';
            cls += ' wr-douban-panel-row--muted';
          }
        }
        const title = escapeHtml(info.title || '（未识别书名）');
        const href = r && r.url ? r.url : '#';
        return (
          `<a class="wr-douban-panel-row${cls}" href="${href}" target="_blank" rel="noopener noreferrer" data-book-id="${bookId}">` +
          `<span class="wr-douban-panel-row-title" title="${title}">${title}</span>` +
          wrHtml +
          statusHtml +
          '</a>'
        );
      })
      .join('');
    if (!panelCollapsed) {
      body.innerHTML = rows || '<div class="wr-douban-panel-empty">本页未识别到书籍</div>';
    }
    count.textContent = items.length ? `${rated}/${items.length}` : '';
  }

  function ensureToggle() {
    let btn = document.getElementById(TOGGLE_ID);
    if (btn) return btn;
    btn = document.createElement('button');
    btn.id = TOGGLE_ID;
    btn.className = 'wr-douban-toggle';
    btn.type = 'button';
    btn.innerHTML =
      '<span class="wr-douban-toggle-star">★</span><span class="wr-douban-toggle-text">显示豆瓣评分</span>';
    btn.addEventListener('click', () => {
      if (!enabled) enable();
      else disable();
    });
    document.body.appendChild(btn);
    return btn;
  }

  function updateToggle() {
    const btn = ensureToggle();
    const textEl = btn.querySelector('.wr-douban-toggle-text');
    btn.classList.toggle('wr-douban-toggle--on', enabled);
    textEl.textContent = enabled ? '隐藏豆瓣评分' : '显示豆瓣评分';
  }

  function enable() {
    if (enabled) return;
    enabled = true;
    updateToggle();
    if (!isSingleBookPage()) {
      const panel = ensurePanel();
      panelOpen = true;
      panel.classList.add('wr-douban-panel--open');
      syncPanelCollapsed();
      renderPanel();
    }
    scan();
    scheduleScan();
    if (!intervalId) {
      intervalId = setInterval(() => {
        if (!enabled) return;
        scan();
        renderPanel();
      }, 1500);
    }
  }

  function disable() {
    enabled = false;
    panelOpen = false;
    if (intervalId) {
      clearInterval(intervalId);
      intervalId = 0;
    }
    const panel = document.getElementById(PANEL_ID);
    if (panel) panel.remove();
    document
      .querySelectorAll('.wr-douban-badge, .wr-douban-detail, #' + FLOATING_ID)
      .forEach((el) => el.remove());
    // 清除卡片上的“已注入”标记，否则再次开启时会被误判为已处理
    document.querySelectorAll('[data-wr-douban-card]').forEach((el) => {
      try {
        delete el.dataset.wrDoubanCard;
      } catch (e) {
        el.removeAttribute('data-wr-douban-card');
      }
    });
    document.querySelectorAll('[data-wr-douban-book-id]').forEach((el) => {
      try {
        delete el.dataset.wrDoubanBookId;
      } catch (e) {
        el.removeAttribute('data-wr-douban-book-id');
      }
    });
    updateToggle();
  }

  // ---------------- 启动 ----------------

  const observer = new MutationObserver(() => {
    if (enabled) scheduleScan();
  });

  function start() {
    loadSettings();
    ensureToggle();
    observer.observe(document.documentElement || document.body, { childList: true, subtree: true });
    LOG('已加载（默认不展示；点右下角「显示豆瓣评分」后查询）');
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start, { once: true });
  } else {
    start();
  }
})();

// ============ 样式 ============

try {
  if (typeof GM_addStyle === 'function') {
    GM_addStyle("/* content.css —— 微信读书豆瓣评分徽标样式 */\n\n.wr-douban-badge {\n  display: inline-flex;\n  align-items: center;\n  gap: 3px;\n  margin-left: 8px;\n  padding: 1px 6px;\n  border-radius: 4px;\n  border: 1px solid rgba(0, 181, 29, 0.28);\n  background: rgba(0, 181, 29, 0.07);\n  color: #009b27;\n  font-size: 12px;\n  line-height: 18px;\n  font-weight: 500;\n  text-decoration: none !important;\n  vertical-align: middle;\n  cursor: pointer;\n  transition: background 0.15s ease, border-color 0.15s ease;\n  white-space: nowrap;\n  flex: none;\n}\n\n.wr-douban-badge:hover {\n  background: rgba(0, 181, 29, 0.14);\n  border-color: rgba(0, 181, 29, 0.45);\n}\n\n.wr-douban-badge .wr-db-star {\n  color: #00b51d;\n  font-size: 11px;\n  line-height: 1;\n}\n\n.wr-douban-badge .wr-db-score {\n  font-weight: 600;\n  font-variant-numeric: tabular-nums;\n}\n\n.wr-douban-badge .wr-db-label {\n  color: #59a06b;\n  font-weight: 400;\n  font-size: 11px;\n}\n\n.wr-douban-badge--none {\n  border-color: rgba(120, 120, 120, 0.25);\n  background: rgba(120, 120, 120, 0.06);\n  color: #8a8a8a;\n}\n.wr-douban-badge--none .wr-db-score {\n  color: #8a8a8a;\n  font-weight: 400;\n  font-size: 11px;\n}\n\n.wr-douban-badge--inline {\n  margin-left: 10px;\n}\n\n.wr-douban-badge--card {\n  margin-left: 6px;\n}\n\n/* 详情页整行评分（放在“简介”区块后面） */\n.wr-douban-detail {\n  display: flex;\n  align-items: center;\n  flex-wrap: wrap;\n  gap: 8px;\n  margin: 12px 0 4px;\n  padding: 8px 12px;\n  border-radius: 6px;\n  background: linear-gradient(90deg, rgba(0, 181, 29, 0.06), rgba(0, 181, 29, 0.015));\n  border-left: 3px solid #00b51d;\n  color: #666;\n  font-size: 13px;\n  line-height: 20px;\n  text-decoration: none !important;\n  cursor: pointer;\n  transition: background 0.15s ease;\n}\n\n.wr-douban-detail:hover {\n  background: linear-gradient(90deg, rgba(0, 181, 29, 0.1), rgba(0, 181, 29, 0.03));\n}\n\n.wr-douban-detail .wr-db-detail-label {\n  color: #59a06b;\n  font-size: 12px;\n}\n\n.wr-douban-detail .wr-db-detail-score {\n  color: #00b51d;\n  font-size: 20px;\n  font-weight: 700;\n  line-height: 1;\n  font-variant-numeric: tabular-nums;\n}\n\n.wr-douban-detail .wr-db-detail-stars {\n  color: #f5a623;\n  font-size: 13px;\n  letter-spacing: 1px;\n}\n\n.wr-douban-detail .wr-db-detail-votes {\n  color: #999;\n  font-size: 12px;\n}\n\n.wr-douban-detail .wr-db-detail-link {\n  color: #8fb8a0;\n  font-size: 12px;\n  margin-left: 2px;\n}\n\n.wr-douban-detail--none {\n  color: #999;\n}\n.wr-douban-detail--none .wr-db-detail-none {\n  color: #888;\n  font-size: 13px;\n}\n\n.wr-douban-detail--dialog {\n  margin: 10px 0 4px;\n}\n\n/* 窄屏（移动版页面）稍微收一点 */\n@media (max-width: 600px) {\n  .wr-douban-badge {\n    margin-left: 4px;\n    padding: 0 4px;\n    font-size: 11px;\n  }\n  .wr-douban-detail {\n    padding: 6px 8px;\n  }\n}\n\n/* 阅读器「目录/书籍详情」页（#outline）里的整行评分 */\n.wr-douban-detail--outline {\n  margin: 14px 0 6px;\n  padding: 8px 12px;\n}\n\n/* 深色阅读器主题适配 */\n.wr-douban-detail.wr-douban-dark {\n  color: #e6e8ea;\n  background: linear-gradient(90deg, rgba(0, 181, 29, 0.18), rgba(0, 181, 29, 0.04));\n  border-left-color: #2ecc71;\n}\n.wr-douban-detail.wr-douban-dark .wr-db-detail-label {\n  color: #86d99a;\n}\n.wr-douban-detail.wr-douban-dark .wr-db-detail-score {\n  color: #4ade80;\n}\n.wr-douban-detail.wr-douban-dark .wr-db-detail-stars {\n  color: #f5c04a;\n}\n.wr-douban-detail.wr-douban-dark .wr-db-detail-votes {\n  color: #a8adb4;\n}\n.wr-douban-detail.wr-douban-dark .wr-db-detail-link {\n  color: #7fd295;\n}\n\n.wr-douban-badge.wr-douban-dark {\n  background: rgba(0, 181, 29, 0.2);\n  border-color: rgba(74, 222, 128, 0.45);\n  color: #4ade80;\n}\n.wr-douban-badge.wr-douban-dark .wr-db-star {\n  color: #4ade80;\n}\n.wr-douban-badge.wr-douban-dark .wr-db-label {\n  color: #9ad7a8;\n}\n\n/* 阅读器正文视图右下角悬浮评分（任何阅读页面都能看到） */\n.wr-douban-floating {\n  position: fixed;\n  right: 18px;\n  bottom: 20px;\n  z-index: 2147483000;\n  display: flex;\n  align-items: center;\n  gap: 5px;\n  padding: 7px 12px;\n  border-radius: 20px;\n  background: rgba(0, 181, 29, 0.92);\n  color: #fff !important;\n  font-size: 13px;\n  line-height: 1;\n  font-weight: 500;\n  text-decoration: none !important;\n  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.22);\n  cursor: pointer;\n  opacity: 0.94;\n  transition: opacity 0.15s ease, transform 0.15s ease;\n}\n\n.wr-douban-floating:hover {\n  opacity: 1;\n  transform: translateY(-1px);\n}\n\n.wr-douban-floating .wr-douban-floating-star {\n  font-size: 12px;\n  color: #ffe680;\n}\n\n.wr-douban-floating .wr-douban-floating-text {\n  font-variant-numeric: tabular-nums;\n}\n\n.wr-douban-floating .wr-douban-floating-arrow {\n  font-size: 11px;\n  opacity: 0.8;\n}\n\n.wr-douban-floating--none {\n  background: rgba(90, 90, 90, 0.85);\n}\n\n.wr-douban-badge--topbar {\n  margin-left: 6px;\n  font-size: 11px;\n  padding: 0 5px;\n  line-height: 16px;\n}\n\n/* ============ 手动触发按钮 ============ */\n.wr-douban-toggle {\n  position: fixed;\n  right: 24px;\n  bottom: 44px;\n  z-index: 2147483000;\n  display: inline-flex;\n  align-items: center;\n  gap: 5px;\n  padding: 8px 14px;\n  border: none;\n  border-radius: 20px;\n  background: #00b51d;\n  color: #fff;\n  font-size: 13px;\n  line-height: 1;\n  font-family: inherit;\n  cursor: pointer;\n  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.22);\n  opacity: 0.95;\n  transition: opacity 0.15s ease, transform 0.15s ease, background 0.15s ease;\n}\n\n.wr-douban-toggle:hover {\n  opacity: 1;\n  transform: translateY(-1px);\n}\n\n.wr-douban-toggle--on {\n  background: #0a8f2e;\n}\n\n.wr-douban-toggle .wr-douban-toggle-star {\n  color: #ffe680;\n  font-size: 12px;\n}\n\n/* ============ 列表页评分面板 ============ */\n.wr-douban-panel {\n  position: fixed;\n  right: 24px;\n  bottom: 96px;\n  z-index: 2147483000;\n  width: 320px;\n  max-height: 52vh;\n  display: none;\n  flex-direction: column;\n  background: #fff;\n  color: #333;\n  border-radius: 10px;\n  box-shadow: 0 8px 30px rgba(0, 0, 0, 0.25);\n  font-size: 12px;\n  overflow: hidden;\n  font-family: -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei', sans-serif;\n}\n\n.wr-douban-panel--open {\n  display: flex;\n}\n\n.wr-douban-panel-header {\n  display: flex;\n  align-items: center;\n  gap: 6px;\n  padding: 8px 10px;\n  background: #f4fbf6;\n  border-bottom: 1px solid #e3f0e7;\n}\n\n.wr-douban-panel-title {\n  font-weight: 600;\n  color: #008f22;\n  font-size: 13px;\n}\n\n.wr-douban-panel-count {\n  color: #6ba87c;\n  font-size: 11px;\n}\n\n.wr-douban-panel-close {\n  margin-left: auto;\n  width: 20px;\n  height: 20px;\n  line-height: 18px;\n  text-align: center;\n  border-radius: 50%;\n  color: #8a8a8a;\n  cursor: pointer;\n  font-size: 14px;\n}\n\n.wr-douban-panel-close:hover {\n  background: #e2efe6;\n  color: #333;\n}\n\n.wr-douban-panel-body {\n  flex: 1;\n  overflow-y: auto;\n  padding: 4px 0;\n}\n\n.wr-douban-panel-row {\n  display: flex;\n  align-items: center;\n  gap: 8px;\n  padding: 6px 10px;\n  text-decoration: none !important;\n  color: #333;\n  border-bottom: 1px solid #f3f6f4;\n}\n\n.wr-douban-panel-row:hover {\n  background: #f4fbf6;\n}\n\n.wr-douban-panel-row-title {\n  flex: 1;\n  overflow: hidden;\n  text-overflow: ellipsis;\n  white-space: nowrap;\n  color: #444;\n}\n\n.wr-douban-panel-row-score {\n  flex: none;\n  color: #00962a;\n  font-weight: 600;\n  font-variant-numeric: tabular-nums;\n}\n\n.wr-douban-panel-row-muted {\n  flex: none;\n  color: #b3b3b3;\n  font-size: 11px;\n}\n\n.wr-douban-panel-row--muted .wr-douban-panel-row-title {\n  color: #a0a0a0;\n}\n\n.wr-douban-panel-empty {\n  padding: 14px 10px;\n  color: #999;\n  text-align: center;\n}\n\n.wr-douban-panel-tip {\n  padding: 5px 10px;\n  color: #b0b0b0;\n  font-size: 10px;\n  border-top: 1px solid #f0f3f1;\n  background: #fcfdfc;\n}\n\n/* 深色主题下的按钮/面板 */\nbody[class*='wr_darkTheme'] .wr-douban-panel,\n.wr_darkTheme .wr-douban-panel {\n  background: #2b2b2d;\n  color: #ddd;\n}\n\n.wr_darkTheme .wr-douban-panel-header {\n  background: #24352a;\n  border-bottom-color: #35463b;\n}\n\n.wr_darkTheme .wr-douban-panel-row {\n  color: #ddd;\n  border-bottom-color: #333;\n}\n\n.wr_darkTheme .wr-douban-panel-row:hover {\n  background: #263a2c;\n}\n\n.wr_darkTheme .wr-douban-panel-row-title {\n  color: #d6d6d6;\n}\n\n.wr_darkTheme .wr-douban-panel-tip {\n  background: #262626;\n  border-top-color: #333;\n}\n\n/* ============ 高分（豆瓣 >= 8.5）突出展示 ============ */\n.wr-douban-badge--high {\n  background: linear-gradient(135deg, #ffb300, #ff8f00);\n  border-color: #f59e0b;\n  color: #fff;\n  box-shadow: 0 1px 6px rgba(245, 158, 11, 0.35);\n}\n.wr-douban-badge--high .wr-db-star {\n  color: #fff8e1;\n}\n.wr-douban-badge--high .wr-db-label {\n  color: rgba(255, 255, 255, 0.88);\n}\n\n.wr-douban-detail--high {\n  background: linear-gradient(90deg, rgba(245, 158, 11, 0.16), rgba(245, 158, 11, 0.04));\n  border-left-color: #f59e0b;\n}\n.wr-douban-detail--high .wr-db-detail-label {\n  color: #b97a00;\n}\n.wr-douban-detail--high .wr-db-detail-score {\n  color: #e08e00;\n}\n.wr-douban-detail--high.wr-douban-dark {\n  background: linear-gradient(90deg, rgba(245, 158, 11, 0.26), rgba(245, 158, 11, 0.06));\n  border-left-color: #fbbf24;\n}\n.wr-douban-detail--high.wr-douban-dark .wr-db-detail-label {\n  color: #f3c76a;\n}\n.wr-douban-detail--high.wr-douban-dark .wr-db-detail-score {\n  color: #fbbf24;\n}\n.wr-db-detail-high {\n  display: inline-flex;\n  align-items: center;\n  padding: 0 6px;\n  border-radius: 4px;\n  background: #f59e0b;\n  color: #fff;\n  font-size: 11px;\n  line-height: 17px;\n  font-weight: 600;\n}\n\n.wr-douban-floating--high {\n  background: linear-gradient(135deg, #ffb300, #ff8f00);\n  box-shadow: 0 4px 14px rgba(245, 158, 11, 0.45);\n}\n.wr-douban-floating--high .wr-douban-floating-star {\n  color: #fff8e1;\n}\n\n.wr-douban-panel-row--high {\n  background: #fff8e6;\n}\n.wr-douban-panel-row--high .wr-douban-panel-row-title {\n  color: #8a5a00;\n  font-weight: 500;\n}\n.wr-douban-panel-row--high .wr-douban-panel-row-score {\n  color: #d97f00;\n}\n.wr-douban-panel-row-high {\n  flex: none;\n  padding: 0 4px;\n  border-radius: 3px;\n  background: #f59e0b;\n  color: #fff;\n  font-size: 10px;\n  line-height: 15px;\n  font-weight: 600;\n}\n.wr-dark .wr-douban-panel-row--high,\nbody[class*='wr_darkTheme'] .wr-douban-panel-row--high,\n.wr_darkTheme .wr-douban-panel-row--high {\n  background: #3a3020;\n}\n.wr_darkTheme .wr-douban-panel-row--high .wr-douban-panel-row-title {\n  color: #f3c76a;\n}\n\n/* 面板行：微信读书推荐值展示 + 高推荐金色高亮 */\n.wr-douban-panel-row-wr {\n  flex: none;\n  color: #8aa892;\n  font-size: 11px;\n  font-variant-numeric: tabular-nums;\n}\n.wr-douban-panel-row-wr--high {\n  color: #c07b00;\n  font-weight: 600;\n}\n.wr_darkTheme .wr-douban-panel-row-wr--high {\n  color: #f3c76a;\n}\n\n/* 面板高亮规则设置行 */\n.wr-douban-panel-settings {\n  display: flex;\n  align-items: center;\n  gap: 6px;\n  padding: 6px 10px;\n  background: #fbfdfb;\n  border-bottom: 1px solid #eef3ef;\n  font-size: 11px;\n  color: #666;\n}\n.wr_darkTheme .wr-douban-panel-settings {\n  background: #262626;\n  border-bottom-color: #333;\n  color: #aaa;\n}\n.wr-douban-settings-label {\n  flex: none;\n  color: #8a8a8a;\n}\n.wr-douban-settings-basis {\n  flex: none;\n  max-width: 128px;\n  font-size: 11px;\n  border: 1px solid #dfe7e1;\n  border-radius: 4px;\n  padding: 1px 2px;\n  background: #fff;\n  color: #444;\n  outline: none;\n}\n.wr-douban-settings-threshold {\n  width: 52px;\n  flex: none;\n  font-size: 11px;\n  border: 1px solid #dfe7e1;\n  border-radius: 4px;\n  padding: 1px 4px;\n  background: #fff;\n  color: #00962a;\n  font-weight: 600;\n  text-align: center;\n  outline: none;\n}\n.wr-douban-settings-unit {\n  flex: none;\n  color: #8a8a8a;\n}\n.wr_darkTheme .wr-douban-settings-basis,\n.wr_darkTheme .wr-douban-settings-threshold {\n  background: #333;\n  color: #ddd;\n  border-color: #4a4a4a;\n}\n\n.wr-douban-panel-refresh {\n  width: 20px;\n  height: 20px;\n  line-height: 18px;\n  text-align: center;\n  border-radius: 50%;\n  color: #7aa889;\n  cursor: pointer;\n  font-size: 13px;\n}\n.wr-douban-panel-refresh:hover {\n  background: #e2efe6;\n  color: #0a8f2e;\n}\n.wr_darkTheme .wr-douban-panel-refresh:hover {\n  background: #2f4a37;\n}\n\n.wr-douban-settings-text {\n  flex: none;\n  color: #8a8a8a;\n}\n\n/* 面板折叠状态：只保留标题栏，评分与徽标照常显示 */\n.wr-douban-panel--collapsed {\n  max-height: none;\n}\n.wr-douban-panel--collapsed .wr-douban-panel-body,\n.wr-douban-panel--collapsed .wr-douban-panel-settings,\n.wr-douban-panel--collapsed .wr-douban-panel-tip {\n  display: none;\n}\n.wr-douban-panel--collapsed .wr-douban-panel-header {\n  border-bottom: none;\n  border-radius: 10px;\n}\n.wr-douban-panel-collapse {\n  width: 20px;\n  height: 20px;\n  line-height: 18px;\n  text-align: center;\n  border-radius: 50%;\n  color: #7aa889;\n  cursor: pointer;\n  font-size: 13px;\n  flex: none;\n}\n.wr-douban-panel-collapse:hover {\n  background: #e2efe6;\n  color: #0a8f2e;\n}\n.wr_darkTheme .wr-douban-panel-collapse:hover {\n  background: #2f4a37;\n}\n\n/* 折叠/展开按钮：Bootstrap Icons（chevron-bar-up / chevron-bar-down），\n   图标 18px + 32×28 的按钮点击区域 */\n.wr-douban-panel-collapse {\n  width: 32px;\n  height: 28px;\n  min-width: 32px;\n  padding: 0;\n  margin-left: 6px;\n  display: inline-flex;\n  align-items: center;\n  justify-content: center;\n  border: 1px solid #cfe3d5;\n  border-radius: 5px;\n  background: #f4fbf6;\n  color: #0a8f2e;\n  cursor: pointer;\n  flex: none;\n}\n.wr-douban-panel-collapse svg {\n  width: 18px;\n  height: 18px;\n  display: block;\n}\n.wr-douban-panel-collapse:hover {\n  background: #e5f6ea;\n  border-color: #9fd0ae;\n}\n.wr_darkTheme .wr-douban-panel-collapse {\n  background: #263a2c;\n  border-color: #3d5544;\n  color: #8fe0a4;\n}\n.wr_darkTheme .wr-douban-panel-collapse:hover {\n  background: #2f4a37;\n}\n\n/* 面板图标按钮统一尺寸：16px 图标 + 28×28 点击区域（刷新、折叠/展开保持一致） */\n.wr-douban-icon-btn {\n  width: 28px;\n  height: 28px;\n  min-width: 28px;\n  padding: 0;\n  margin-left: 6px;\n  display: inline-flex;\n  align-items: center;\n  justify-content: center;\n  border: 1px solid #cfe3d5;\n  border-radius: 5px;\n  background: #f4fbf6;\n  color: #0a8f2e;\n  cursor: pointer;\n  flex: none;\n  font-size: 0;\n  line-height: 0;\n}\n.wr-douban-icon-btn svg {\n  width: 16px;\n  height: 16px;\n  display: block;\n}\n.wr-douban-icon-btn:hover {\n  background: #e5f6ea;\n  border-color: #9fd0ae;\n}\n.wr_darkTheme .wr-douban-icon-btn {\n  background: #263a2c;\n  border-color: #3d5544;\n  color: #8fe0a4;\n}\n.wr_darkTheme .wr-douban-icon-btn:hover {\n  background: #2f4a37;\n}\n\n/* 阈值说明：豆瓣评分范围 0~10 分 */\n.wr-douban-settings-hint {\n  margin-left: 6px;\n  font-size: 11px;\n  color: #9a9a9a;\n  white-space: nowrap;\n}\n.wr_darkTheme .wr-douban-settings-hint {\n  color: #8d8d8d;\n}\n");
  } else {
    const s = document.createElement('style');
    s.textContent = "/* content.css —— 微信读书豆瓣评分徽标样式 */\n\n.wr-douban-badge {\n  display: inline-flex;\n  align-items: center;\n  gap: 3px;\n  margin-left: 8px;\n  padding: 1px 6px;\n  border-radius: 4px;\n  border: 1px solid rgba(0, 181, 29, 0.28);\n  background: rgba(0, 181, 29, 0.07);\n  color: #009b27;\n  font-size: 12px;\n  line-height: 18px;\n  font-weight: 500;\n  text-decoration: none !important;\n  vertical-align: middle;\n  cursor: pointer;\n  transition: background 0.15s ease, border-color 0.15s ease;\n  white-space: nowrap;\n  flex: none;\n}\n\n.wr-douban-badge:hover {\n  background: rgba(0, 181, 29, 0.14);\n  border-color: rgba(0, 181, 29, 0.45);\n}\n\n.wr-douban-badge .wr-db-star {\n  color: #00b51d;\n  font-size: 11px;\n  line-height: 1;\n}\n\n.wr-douban-badge .wr-db-score {\n  font-weight: 600;\n  font-variant-numeric: tabular-nums;\n}\n\n.wr-douban-badge .wr-db-label {\n  color: #59a06b;\n  font-weight: 400;\n  font-size: 11px;\n}\n\n.wr-douban-badge--none {\n  border-color: rgba(120, 120, 120, 0.25);\n  background: rgba(120, 120, 120, 0.06);\n  color: #8a8a8a;\n}\n.wr-douban-badge--none .wr-db-score {\n  color: #8a8a8a;\n  font-weight: 400;\n  font-size: 11px;\n}\n\n.wr-douban-badge--inline {\n  margin-left: 10px;\n}\n\n.wr-douban-badge--card {\n  margin-left: 6px;\n}\n\n/* 详情页整行评分（放在“简介”区块后面） */\n.wr-douban-detail {\n  display: flex;\n  align-items: center;\n  flex-wrap: wrap;\n  gap: 8px;\n  margin: 12px 0 4px;\n  padding: 8px 12px;\n  border-radius: 6px;\n  background: linear-gradient(90deg, rgba(0, 181, 29, 0.06), rgba(0, 181, 29, 0.015));\n  border-left: 3px solid #00b51d;\n  color: #666;\n  font-size: 13px;\n  line-height: 20px;\n  text-decoration: none !important;\n  cursor: pointer;\n  transition: background 0.15s ease;\n}\n\n.wr-douban-detail:hover {\n  background: linear-gradient(90deg, rgba(0, 181, 29, 0.1), rgba(0, 181, 29, 0.03));\n}\n\n.wr-douban-detail .wr-db-detail-label {\n  color: #59a06b;\n  font-size: 12px;\n}\n\n.wr-douban-detail .wr-db-detail-score {\n  color: #00b51d;\n  font-size: 20px;\n  font-weight: 700;\n  line-height: 1;\n  font-variant-numeric: tabular-nums;\n}\n\n.wr-douban-detail .wr-db-detail-stars {\n  color: #f5a623;\n  font-size: 13px;\n  letter-spacing: 1px;\n}\n\n.wr-douban-detail .wr-db-detail-votes {\n  color: #999;\n  font-size: 12px;\n}\n\n.wr-douban-detail .wr-db-detail-link {\n  color: #8fb8a0;\n  font-size: 12px;\n  margin-left: 2px;\n}\n\n.wr-douban-detail--none {\n  color: #999;\n}\n.wr-douban-detail--none .wr-db-detail-none {\n  color: #888;\n  font-size: 13px;\n}\n\n.wr-douban-detail--dialog {\n  margin: 10px 0 4px;\n}\n\n/* 窄屏（移动版页面）稍微收一点 */\n@media (max-width: 600px) {\n  .wr-douban-badge {\n    margin-left: 4px;\n    padding: 0 4px;\n    font-size: 11px;\n  }\n  .wr-douban-detail {\n    padding: 6px 8px;\n  }\n}\n\n/* 阅读器「目录/书籍详情」页（#outline）里的整行评分 */\n.wr-douban-detail--outline {\n  margin: 14px 0 6px;\n  padding: 8px 12px;\n}\n\n/* 深色阅读器主题适配 */\n.wr-douban-detail.wr-douban-dark {\n  color: #e6e8ea;\n  background: linear-gradient(90deg, rgba(0, 181, 29, 0.18), rgba(0, 181, 29, 0.04));\n  border-left-color: #2ecc71;\n}\n.wr-douban-detail.wr-douban-dark .wr-db-detail-label {\n  color: #86d99a;\n}\n.wr-douban-detail.wr-douban-dark .wr-db-detail-score {\n  color: #4ade80;\n}\n.wr-douban-detail.wr-douban-dark .wr-db-detail-stars {\n  color: #f5c04a;\n}\n.wr-douban-detail.wr-douban-dark .wr-db-detail-votes {\n  color: #a8adb4;\n}\n.wr-douban-detail.wr-douban-dark .wr-db-detail-link {\n  color: #7fd295;\n}\n\n.wr-douban-badge.wr-douban-dark {\n  background: rgba(0, 181, 29, 0.2);\n  border-color: rgba(74, 222, 128, 0.45);\n  color: #4ade80;\n}\n.wr-douban-badge.wr-douban-dark .wr-db-star {\n  color: #4ade80;\n}\n.wr-douban-badge.wr-douban-dark .wr-db-label {\n  color: #9ad7a8;\n}\n\n/* 阅读器正文视图右下角悬浮评分（任何阅读页面都能看到） */\n.wr-douban-floating {\n  position: fixed;\n  right: 18px;\n  bottom: 20px;\n  z-index: 2147483000;\n  display: flex;\n  align-items: center;\n  gap: 5px;\n  padding: 7px 12px;\n  border-radius: 20px;\n  background: rgba(0, 181, 29, 0.92);\n  color: #fff !important;\n  font-size: 13px;\n  line-height: 1;\n  font-weight: 500;\n  text-decoration: none !important;\n  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.22);\n  cursor: pointer;\n  opacity: 0.94;\n  transition: opacity 0.15s ease, transform 0.15s ease;\n}\n\n.wr-douban-floating:hover {\n  opacity: 1;\n  transform: translateY(-1px);\n}\n\n.wr-douban-floating .wr-douban-floating-star {\n  font-size: 12px;\n  color: #ffe680;\n}\n\n.wr-douban-floating .wr-douban-floating-text {\n  font-variant-numeric: tabular-nums;\n}\n\n.wr-douban-floating .wr-douban-floating-arrow {\n  font-size: 11px;\n  opacity: 0.8;\n}\n\n.wr-douban-floating--none {\n  background: rgba(90, 90, 90, 0.85);\n}\n\n.wr-douban-badge--topbar {\n  margin-left: 6px;\n  font-size: 11px;\n  padding: 0 5px;\n  line-height: 16px;\n}\n\n/* ============ 手动触发按钮 ============ */\n.wr-douban-toggle {\n  position: fixed;\n  right: 24px;\n  bottom: 44px;\n  z-index: 2147483000;\n  display: inline-flex;\n  align-items: center;\n  gap: 5px;\n  padding: 8px 14px;\n  border: none;\n  border-radius: 20px;\n  background: #00b51d;\n  color: #fff;\n  font-size: 13px;\n  line-height: 1;\n  font-family: inherit;\n  cursor: pointer;\n  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.22);\n  opacity: 0.95;\n  transition: opacity 0.15s ease, transform 0.15s ease, background 0.15s ease;\n}\n\n.wr-douban-toggle:hover {\n  opacity: 1;\n  transform: translateY(-1px);\n}\n\n.wr-douban-toggle--on {\n  background: #0a8f2e;\n}\n\n.wr-douban-toggle .wr-douban-toggle-star {\n  color: #ffe680;\n  font-size: 12px;\n}\n\n/* ============ 列表页评分面板 ============ */\n.wr-douban-panel {\n  position: fixed;\n  right: 24px;\n  bottom: 96px;\n  z-index: 2147483000;\n  width: 320px;\n  max-height: 52vh;\n  display: none;\n  flex-direction: column;\n  background: #fff;\n  color: #333;\n  border-radius: 10px;\n  box-shadow: 0 8px 30px rgba(0, 0, 0, 0.25);\n  font-size: 12px;\n  overflow: hidden;\n  font-family: -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei', sans-serif;\n}\n\n.wr-douban-panel--open {\n  display: flex;\n}\n\n.wr-douban-panel-header {\n  display: flex;\n  align-items: center;\n  gap: 6px;\n  padding: 8px 10px;\n  background: #f4fbf6;\n  border-bottom: 1px solid #e3f0e7;\n}\n\n.wr-douban-panel-title {\n  font-weight: 600;\n  color: #008f22;\n  font-size: 13px;\n}\n\n.wr-douban-panel-count {\n  color: #6ba87c;\n  font-size: 11px;\n}\n\n.wr-douban-panel-close {\n  margin-left: auto;\n  width: 20px;\n  height: 20px;\n  line-height: 18px;\n  text-align: center;\n  border-radius: 50%;\n  color: #8a8a8a;\n  cursor: pointer;\n  font-size: 14px;\n}\n\n.wr-douban-panel-close:hover {\n  background: #e2efe6;\n  color: #333;\n}\n\n.wr-douban-panel-body {\n  flex: 1;\n  overflow-y: auto;\n  padding: 4px 0;\n}\n\n.wr-douban-panel-row {\n  display: flex;\n  align-items: center;\n  gap: 8px;\n  padding: 6px 10px;\n  text-decoration: none !important;\n  color: #333;\n  border-bottom: 1px solid #f3f6f4;\n}\n\n.wr-douban-panel-row:hover {\n  background: #f4fbf6;\n}\n\n.wr-douban-panel-row-title {\n  flex: 1;\n  overflow: hidden;\n  text-overflow: ellipsis;\n  white-space: nowrap;\n  color: #444;\n}\n\n.wr-douban-panel-row-score {\n  flex: none;\n  color: #00962a;\n  font-weight: 600;\n  font-variant-numeric: tabular-nums;\n}\n\n.wr-douban-panel-row-muted {\n  flex: none;\n  color: #b3b3b3;\n  font-size: 11px;\n}\n\n.wr-douban-panel-row--muted .wr-douban-panel-row-title {\n  color: #a0a0a0;\n}\n\n.wr-douban-panel-empty {\n  padding: 14px 10px;\n  color: #999;\n  text-align: center;\n}\n\n.wr-douban-panel-tip {\n  padding: 5px 10px;\n  color: #b0b0b0;\n  font-size: 10px;\n  border-top: 1px solid #f0f3f1;\n  background: #fcfdfc;\n}\n\n/* 深色主题下的按钮/面板 */\nbody[class*='wr_darkTheme'] .wr-douban-panel,\n.wr_darkTheme .wr-douban-panel {\n  background: #2b2b2d;\n  color: #ddd;\n}\n\n.wr_darkTheme .wr-douban-panel-header {\n  background: #24352a;\n  border-bottom-color: #35463b;\n}\n\n.wr_darkTheme .wr-douban-panel-row {\n  color: #ddd;\n  border-bottom-color: #333;\n}\n\n.wr_darkTheme .wr-douban-panel-row:hover {\n  background: #263a2c;\n}\n\n.wr_darkTheme .wr-douban-panel-row-title {\n  color: #d6d6d6;\n}\n\n.wr_darkTheme .wr-douban-panel-tip {\n  background: #262626;\n  border-top-color: #333;\n}\n\n/* ============ 高分（豆瓣 >= 8.5）突出展示 ============ */\n.wr-douban-badge--high {\n  background: linear-gradient(135deg, #ffb300, #ff8f00);\n  border-color: #f59e0b;\n  color: #fff;\n  box-shadow: 0 1px 6px rgba(245, 158, 11, 0.35);\n}\n.wr-douban-badge--high .wr-db-star {\n  color: #fff8e1;\n}\n.wr-douban-badge--high .wr-db-label {\n  color: rgba(255, 255, 255, 0.88);\n}\n\n.wr-douban-detail--high {\n  background: linear-gradient(90deg, rgba(245, 158, 11, 0.16), rgba(245, 158, 11, 0.04));\n  border-left-color: #f59e0b;\n}\n.wr-douban-detail--high .wr-db-detail-label {\n  color: #b97a00;\n}\n.wr-douban-detail--high .wr-db-detail-score {\n  color: #e08e00;\n}\n.wr-douban-detail--high.wr-douban-dark {\n  background: linear-gradient(90deg, rgba(245, 158, 11, 0.26), rgba(245, 158, 11, 0.06));\n  border-left-color: #fbbf24;\n}\n.wr-douban-detail--high.wr-douban-dark .wr-db-detail-label {\n  color: #f3c76a;\n}\n.wr-douban-detail--high.wr-douban-dark .wr-db-detail-score {\n  color: #fbbf24;\n}\n.wr-db-detail-high {\n  display: inline-flex;\n  align-items: center;\n  padding: 0 6px;\n  border-radius: 4px;\n  background: #f59e0b;\n  color: #fff;\n  font-size: 11px;\n  line-height: 17px;\n  font-weight: 600;\n}\n\n.wr-douban-floating--high {\n  background: linear-gradient(135deg, #ffb300, #ff8f00);\n  box-shadow: 0 4px 14px rgba(245, 158, 11, 0.45);\n}\n.wr-douban-floating--high .wr-douban-floating-star {\n  color: #fff8e1;\n}\n\n.wr-douban-panel-row--high {\n  background: #fff8e6;\n}\n.wr-douban-panel-row--high .wr-douban-panel-row-title {\n  color: #8a5a00;\n  font-weight: 500;\n}\n.wr-douban-panel-row--high .wr-douban-panel-row-score {\n  color: #d97f00;\n}\n.wr-douban-panel-row-high {\n  flex: none;\n  padding: 0 4px;\n  border-radius: 3px;\n  background: #f59e0b;\n  color: #fff;\n  font-size: 10px;\n  line-height: 15px;\n  font-weight: 600;\n}\n.wr-dark .wr-douban-panel-row--high,\nbody[class*='wr_darkTheme'] .wr-douban-panel-row--high,\n.wr_darkTheme .wr-douban-panel-row--high {\n  background: #3a3020;\n}\n.wr_darkTheme .wr-douban-panel-row--high .wr-douban-panel-row-title {\n  color: #f3c76a;\n}\n\n/* 面板行：微信读书推荐值展示 + 高推荐金色高亮 */\n.wr-douban-panel-row-wr {\n  flex: none;\n  color: #8aa892;\n  font-size: 11px;\n  font-variant-numeric: tabular-nums;\n}\n.wr-douban-panel-row-wr--high {\n  color: #c07b00;\n  font-weight: 600;\n}\n.wr_darkTheme .wr-douban-panel-row-wr--high {\n  color: #f3c76a;\n}\n\n/* 面板高亮规则设置行 */\n.wr-douban-panel-settings {\n  display: flex;\n  align-items: center;\n  gap: 6px;\n  padding: 6px 10px;\n  background: #fbfdfb;\n  border-bottom: 1px solid #eef3ef;\n  font-size: 11px;\n  color: #666;\n}\n.wr_darkTheme .wr-douban-panel-settings {\n  background: #262626;\n  border-bottom-color: #333;\n  color: #aaa;\n}\n.wr-douban-settings-label {\n  flex: none;\n  color: #8a8a8a;\n}\n.wr-douban-settings-basis {\n  flex: none;\n  max-width: 128px;\n  font-size: 11px;\n  border: 1px solid #dfe7e1;\n  border-radius: 4px;\n  padding: 1px 2px;\n  background: #fff;\n  color: #444;\n  outline: none;\n}\n.wr-douban-settings-threshold {\n  width: 52px;\n  flex: none;\n  font-size: 11px;\n  border: 1px solid #dfe7e1;\n  border-radius: 4px;\n  padding: 1px 4px;\n  background: #fff;\n  color: #00962a;\n  font-weight: 600;\n  text-align: center;\n  outline: none;\n}\n.wr-douban-settings-unit {\n  flex: none;\n  color: #8a8a8a;\n}\n.wr_darkTheme .wr-douban-settings-basis,\n.wr_darkTheme .wr-douban-settings-threshold {\n  background: #333;\n  color: #ddd;\n  border-color: #4a4a4a;\n}\n\n.wr-douban-panel-refresh {\n  width: 20px;\n  height: 20px;\n  line-height: 18px;\n  text-align: center;\n  border-radius: 50%;\n  color: #7aa889;\n  cursor: pointer;\n  font-size: 13px;\n}\n.wr-douban-panel-refresh:hover {\n  background: #e2efe6;\n  color: #0a8f2e;\n}\n.wr_darkTheme .wr-douban-panel-refresh:hover {\n  background: #2f4a37;\n}\n\n.wr-douban-settings-text {\n  flex: none;\n  color: #8a8a8a;\n}\n\n/* 面板折叠状态：只保留标题栏，评分与徽标照常显示 */\n.wr-douban-panel--collapsed {\n  max-height: none;\n}\n.wr-douban-panel--collapsed .wr-douban-panel-body,\n.wr-douban-panel--collapsed .wr-douban-panel-settings,\n.wr-douban-panel--collapsed .wr-douban-panel-tip {\n  display: none;\n}\n.wr-douban-panel--collapsed .wr-douban-panel-header {\n  border-bottom: none;\n  border-radius: 10px;\n}\n.wr-douban-panel-collapse {\n  width: 20px;\n  height: 20px;\n  line-height: 18px;\n  text-align: center;\n  border-radius: 50%;\n  color: #7aa889;\n  cursor: pointer;\n  font-size: 13px;\n  flex: none;\n}\n.wr-douban-panel-collapse:hover {\n  background: #e2efe6;\n  color: #0a8f2e;\n}\n.wr_darkTheme .wr-douban-panel-collapse:hover {\n  background: #2f4a37;\n}\n\n/* 折叠/展开按钮：Bootstrap Icons（chevron-bar-up / chevron-bar-down），\n   图标 18px + 32×28 的按钮点击区域 */\n.wr-douban-panel-collapse {\n  width: 32px;\n  height: 28px;\n  min-width: 32px;\n  padding: 0;\n  margin-left: 6px;\n  display: inline-flex;\n  align-items: center;\n  justify-content: center;\n  border: 1px solid #cfe3d5;\n  border-radius: 5px;\n  background: #f4fbf6;\n  color: #0a8f2e;\n  cursor: pointer;\n  flex: none;\n}\n.wr-douban-panel-collapse svg {\n  width: 18px;\n  height: 18px;\n  display: block;\n}\n.wr-douban-panel-collapse:hover {\n  background: #e5f6ea;\n  border-color: #9fd0ae;\n}\n.wr_darkTheme .wr-douban-panel-collapse {\n  background: #263a2c;\n  border-color: #3d5544;\n  color: #8fe0a4;\n}\n.wr_darkTheme .wr-douban-panel-collapse:hover {\n  background: #2f4a37;\n}\n\n/* 面板图标按钮统一尺寸：16px 图标 + 28×28 点击区域（刷新、折叠/展开保持一致） */\n.wr-douban-icon-btn {\n  width: 28px;\n  height: 28px;\n  min-width: 28px;\n  padding: 0;\n  margin-left: 6px;\n  display: inline-flex;\n  align-items: center;\n  justify-content: center;\n  border: 1px solid #cfe3d5;\n  border-radius: 5px;\n  background: #f4fbf6;\n  color: #0a8f2e;\n  cursor: pointer;\n  flex: none;\n  font-size: 0;\n  line-height: 0;\n}\n.wr-douban-icon-btn svg {\n  width: 16px;\n  height: 16px;\n  display: block;\n}\n.wr-douban-icon-btn:hover {\n  background: #e5f6ea;\n  border-color: #9fd0ae;\n}\n.wr_darkTheme .wr-douban-icon-btn {\n  background: #263a2c;\n  border-color: #3d5544;\n  color: #8fe0a4;\n}\n.wr_darkTheme .wr-douban-icon-btn:hover {\n  background: #2f4a37;\n}\n\n/* 阈值说明：豆瓣评分范围 0~10 分 */\n.wr-douban-settings-hint {\n  margin-left: 6px;\n  font-size: 11px;\n  color: #9a9a9a;\n  white-space: nowrap;\n}\n.wr_darkTheme .wr-douban-settings-hint {\n  color: #8d8d8d;\n}\n";
    (document.head || document.documentElement).appendChild(s);
  }
} catch (e) {
  console.warn('[豆瓣评分] 样式注入失败', e);
}

})();
