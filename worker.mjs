const ALLOWED_ORIGIN = "https://riobase.github.io";
const SEARCH_ENDPOINT = "https://www.bing.com/search";
const MAX_DIRECTORY_HTML_BYTES = 180000;
const MAX_DIRECTORY_ANCHORS = 180;
const MAX_CARD_CONTEXT_CHARS = 8000;
const SEARCH_RESULTS_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const SEARCH_RESULTS_CACHE_OBJECT_NAME = "smpost-public-search-results-v1";
const SEARCH_RESULTS_CACHE_OWNER_ID = "0".repeat(64);

const SEARCH_PROVIDER_MIN_INTERVAL_MS = 250;
const SEARCH_PROVIDER_MAX_RETRIES = 1;
const SEARCH_PROVIDER_QUEUES = new Map();
const SEARCH_PROVIDER_LAST_REQUEST_AT = new Map();

function waitForSearchProvider(milliseconds) {
  return new Promise(function (resolve) { setTimeout(resolve, milliseconds); });
}

function searchProviderRetryDelay(response, attempt) {
  const retryAfter = String(response && response.headers && response.headers.get("retry-after") || "").trim();
  if (retryAfter) {
    const seconds = Number(retryAfter);
    const parsed = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
    if (Number.isFinite(parsed) && parsed >= 0) return Math.min(parsed, 4000);
  }
  return response && response.status === 429 ? 900 : 400 * (attempt + 1);
}

// Pace each upstream host within this Worker isolate and retry one transient
// network/429/5xx failure. Edge caching on individual provider fetches reduces
// repeated identical requests across searches.
async function fetchSearchProvider(input, init) {
  const requestUrl = String(input);
  let hostname = "";
  try { hostname = new URL(requestUrl).hostname.toLowerCase(); } catch (_) {}
  if (!hostname) return fetch(input, init);

  const previous = SEARCH_PROVIDER_QUEUES.get(hostname) || Promise.resolve();
  let release;
  const turn = new Promise(function (resolve) { release = resolve; });
  const queued = previous.catch(function () {}).then(function () { return turn; });
  SEARCH_PROVIDER_QUEUES.set(hostname, queued);
  await previous.catch(function () {});

  try {
    const lastRequestAt = SEARCH_PROVIDER_LAST_REQUEST_AT.get(hostname) || 0;
    const spacing = SEARCH_PROVIDER_MIN_INTERVAL_MS - (Date.now() - lastRequestAt);
    if (spacing > 0) await waitForSearchProvider(spacing);

    for (let attempt = 0; attempt <= SEARCH_PROVIDER_MAX_RETRIES; attempt++) {
      let response;
      try {
        response = await fetch(input, init);
      } catch (error) {
        const message = String(error && error.message || error || "");
        const retryableNetworkError = error instanceof TypeError ||
          (error && error.name === "TypeError") ||
          /failed to fetch|network error|connection (?:reset|closed|refused)|socket hang up|timed out/i.test(message);
        if (!retryableNetworkError || attempt >= SEARCH_PROVIDER_MAX_RETRIES ||
            (init && init.signal && init.signal.aborted)) throw error;
        await waitForSearchProvider(350 * (attempt + 1));
        continue;
      }

      const retryable = response.status === 429 || [500, 502, 503, 504].includes(response.status);
      if (!retryable || attempt >= SEARCH_PROVIDER_MAX_RETRIES) return response;

      const retryAfter = String(response.headers.get("retry-after") || "").trim();
      const seconds = Number(retryAfter);
      const requestedWait = retryAfter
        ? (Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now())
        : null;
      if (Number.isFinite(requestedWait) && requestedWait > 4000) return response;

      const delay = retryAfter && Number.isFinite(requestedWait) && requestedWait >= 0
        ? requestedWait : searchProviderRetryDelay(response, attempt);
      try { if (response.body) await response.body.cancel(); } catch (_) {}
      await waitForSearchProvider(delay);
    }
  } finally {
    SEARCH_PROVIDER_LAST_REQUEST_AT.set(hostname, Date.now());
    release();
    if (SEARCH_PROVIDER_QUEUES.get(hostname) === queued) SEARCH_PROVIDER_QUEUES.delete(hostname);
  }
}


const SEARCH_SCOPES = {
  "facebook:group": "site:facebook.com/groups",
  "facebook:page": "site:facebook.com -site:facebook.com/groups",
  "facebook:people": "(site:facebook.com/people OR site:facebook.com/profile.php)",
  "instagram:profile": "site:instagram.com",
  "tiktok:profile": "site:tiktok.com",
  "telegram:group": "site:t.me",
  "telegram:channel": "site:t.me",
  "x:profile": "(site:x.com OR site:twitter.com) -inurl:/status/ -inurl:/i/communities/",
  "x:community": "site:x.com/i/communities",
  "linkedin:page": "site:linkedin.com/company",
  "linkedin:group": "site:linkedin.com/groups",
  "linkedin:profile": "site:linkedin.com/in",
  "youtube:channel": "(site:youtube.com/@ OR site:youtube.com/channel OR site:youtube.com/c OR site:youtube.com/user)",
  "pinterest:profile": "site:pinterest.com -inurl:/pin/ -inurl:/board/",
  "pinterest:board": "site:pinterest.com -inurl:/pin/",
  "other:other": ""
};

function responseJson(payload, status, origin) {
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff"
  });
  if (!origin || origin === ALLOWED_ORIGIN) {
    headers.set("access-control-allow-origin", ALLOWED_ORIGIN);
    headers.set("vary", "Origin");
    headers.set("access-control-allow-methods", "GET, POST, DELETE, OPTIONS");
    headers.set("access-control-allow-headers", "Content-Type, Authorization");
    headers.set("access-control-max-age", "86400");
  }
  return new Response(status === 204 ? null : JSON.stringify(payload), { status: status || 200, headers });
}

function decodeEntities(value) {
  return String(value || "")
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&nbsp;/gi, " ")
    .replace(/&#(\d+);/g, function (_, n) {
      const code = Number(n);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
    })
    .replace(/&#x([0-9a-f]+);/gi, function (_, n) {
      const code = parseInt(n, 16);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : " ";
    });
}

function stripMarkup(value) {
  return decodeEntities(String(value || "").replace(/<[^>]*>/g, " "))
    .replace(/\s+/g, " ")
    .trim();
}

function getAttribute(tag, name) {
  const match = String(tag || "").match(new RegExp("(?:^|\\s)" + name + "\\s*=\\s*(['\"])(.*?)\\1", "i"));
  return match ? decodeEntities(match[2]) : "";
}

function unwrapSearchUrl(value) {
  try {
    let parsed = new URL(String(value || "").trim(), "https://duckduckgo.com");
    const host = parsed.hostname.toLowerCase();
    if (host === "duckduckgo.com" || host.endsWith(".duckduckgo.com")) {
      const target = parsed.searchParams.get("uddg");
      if (target) parsed = new URL(target);
    }
    if (host === "google.com" || host.endsWith(".google.com")) {
      const target = parsed.searchParams.get("q") || parsed.searchParams.get("url");
      if (target && /^https?:\/\//i.test(target)) parsed = new URL(target);
    }
    // Bing may wrap web-result links in /ck/a with a base64url "u=a1..." value.
    const bingHost = parsed.hostname.toLowerCase();
    if (bingHost === "bing.com" || bingHost.endsWith(".bing.com")) {
      const direct = parsed.searchParams.get("url");
      if (direct) {
        parsed = new URL(direct);
      } else {
        const encoded = parsed.searchParams.get("u") || "";
        if (encoded.startsWith("a1")) {
          let base64 = encoded.slice(2).replace(/-/g, "+").replace(/_/g, "/");
          base64 += "=".repeat((4 - base64.length % 4) % 4);
          const binary = atob(base64);
          const bytes = Uint8Array.from(binary, function (ch) { return ch.charCodeAt(0); });
          parsed = new URL(new TextDecoder().decode(bytes));
        }
      }
    }
    return parsed.href;
  } catch (_) {
    return "";
  }
}

function searchAcceptLanguage() {
  return "*";
}

const DEFAULT_TOPIC_SIMILARITY_PERCENT = 70;
let matchGraphemeSegmenter = null;
let matchTextCollator = null;

function graphemeUnits(value) {
  const text = String(value || "");
  try {
    if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
      if (!matchGraphemeSegmenter) {
        matchGraphemeSegmenter = new Intl.Segmenter("und", { granularity: "grapheme" });
      }
      return Array.from(matchGraphemeSegmenter.segment(text), function (part) { return part.segment; });
    }
  } catch (_) {}
  // Keep combining marks attached to the preceding code point on runtimes
  // without Intl.Segmenter; this is a Unicode rule, not a language dictionary.
  return text.match(/\P{M}\p{M}*/gu) || Array.from(text);
}

function sameMatchUnit(left, right) {
  try {
    if (typeof Intl !== "undefined" && typeof Intl.Collator === "function") {
      if (!matchTextCollator) {
        matchTextCollator = new Intl.Collator("und", { usage: "search", sensitivity: "base" });
      }
      return matchTextCollator.compare(left, right) === 0;
    }
  } catch (_) {}
  return left === right;
}

function topicTerms(query) {
  // No stop-word, synonym, transliteration, or topic dictionary: every
  // Unicode letter/number term supplied by the user is treated uniformly.
  return (String(query || "")
    .replace(/site:\S+/gi, " ")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\p{Cf}/gu, "")
    .match(/[\p{L}\p{M}\p{N}]+/gu) || []);
}

function normalizeMatchText(value) {
  return String(value || "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\p{Cf}/gu, "")
    // Keep combining marks attached to their Unicode grapheme instead of
    // turning Arabic vowel marks and other script marks into word separators.
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, " ")
    .trim();
}

function normalizedTopicSimilarityPercent(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric)
    ? Math.max(1, Math.min(100, Math.round(numeric)))
    : DEFAULT_TOPIC_SIMILARITY_PERCENT;
}

function damerauLevenshtein(left, right) {
  const a = Array.isArray(left) ? left : graphemeUnits(left);
  const b = Array.isArray(right) ? right : graphemeUnits(right);
  const rows = Array.from({ length: a.length + 1 }, function () {
    return Array(b.length + 1).fill(0);
  });
  for (let i = 0; i <= a.length; i++) rows[i][0] = i;
  for (let j = 0; j <= b.length; j++) rows[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = sameMatchUnit(a[i - 1], b[j - 1]) ? 0 : 1;
      rows[i][j] = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && sameMatchUnit(a[i - 1], b[j - 2]) && sameMatchUnit(a[i - 2], b[j - 1])) {
        rows[i][j] = Math.min(rows[i][j], rows[i - 2][j - 2] + cost);
      }
    }
  }
  return rows[a.length][b.length];
}

function tokenSimilarityPercent(queryToken, candidateToken) {
  const query = graphemeUnits(queryToken), candidate = graphemeUnits(candidateToken);
  if (!query.length || !candidate.length) return 0;
  if (candidateToken.includes(queryToken)) return 100;
  let best = 0;
  const minSize = Math.max(1, query.length - 1);
  const maxSize = Math.min(candidate.length, query.length + 1);
  for (let size = minSize; size <= maxSize; size++) {
    for (let start = 0; start + size <= candidate.length; start++) {
      const window = candidate.slice(start, start + size);
      const windowText = window.join("");
      const score = sameMatchUnit(queryToken, windowText)
        ? 100
        : Math.round((1 - damerauLevenshtein(query, window) / Math.max(query.length, size)) * 100);
      if (score > best) best = score;
    }
  }
  return Math.max(0, best);
}

function bestTermSimilarity(term, text) {
  const query = normalizeMatchText(term);
  const normalizedText = normalizeMatchText(text);
  if (!query || !normalizedText) return 0;
  if (sameMatchUnit(query, normalizedText) || normalizedText.includes(query)) return 100;
  return normalizedText.split(/\s+/u).reduce(function (best, token) {
    return Math.max(best, tokenSimilarityPercent(query, token));
  }, 0);
}

function searchTermMatchesText(text, term, minimumSimilarity) {
  return bestTermSimilarity(term, text) >= normalizedTopicSimilarityPercent(minimumSimilarity);
}

function topicMatches(query, title, description, minimumSimilarity) {
  const terms = topicTerms(query);
  if (!terms.length) return false;
  const combined = String(title || "") + " " + String(description || "");
  return terms.every(function (term) {
    return searchTermMatchesText(combined, term, minimumSimilarity);
  });
}

function topicSimilarityPercent(query, title, description) {
  const terms = topicTerms(query);
  if (!terms.length) return 0;
  const combined = String(title || "") + " " + String(description || "");
  return Math.round(terms.reduce(function (sum, term) {
    return sum + bestTermSimilarity(term, combined);
  }, 0) / terms.length);
}

function topicRelevanceScore(query, title, description, minimumSimilarity) {
  const phrase = normalizeMatchText(query);
  const titleText = normalizeMatchText(title);
  const descriptionText = normalizeMatchText(description);
  let score = 0;
  if (phrase && titleText.includes(phrase)) score += 100;
  else if (phrase && descriptionText.includes(phrase)) score += 45;
  const threshold = normalizedTopicSimilarityPercent(minimumSimilarity);
  for (const term of topicTerms(query)) {
    const titleSimilarity = bestTermSimilarity(term, title);
    const descriptionSimilarity = bestTermSimilarity(term, description);
    if (titleSimilarity >= threshold) score += Math.round(titleSimilarity * 0.18);
    else if (descriptionSimilarity >= threshold) score += Math.round(descriptionSimilarity * 0.06);
  }
  if (topicMatches(query, title, description, minimumSimilarity)) score += 10;
  return score;
}

function facebookPostSearchKeyword(query) {
  return String(query || "").trim();
}

function isPlatformScopedQuery(query) {
  // A site: operator can follow the start of a query, whitespace, or a
  // parenthesis (for example "(site:x.com OR site:twitter.com)").
  // Use real regex whitespace escapes; double-escaped tokens look for "\\s".
  return /(?:^|[\s(])site:(?:www\.)?(?:facebook\.com|instagram\.com|tiktok\.com|t\.me|x\.com|twitter\.com|linkedin\.com|youtube\.com|pinterest\.com)/i.test(String(query || ""));
}

function parseAudienceCount(value) {
  const text = String(value || "");
  const suffixScale = function (suffix) {
    const s = String(suffix || "").toLowerCase();
    if (s === "k" || s === "thousand") return 1000;
    if (s === "m" || s === "million") return 1000000;
    if (s === "b" || s === "billion") return 1000000000;
    return 1;
  };
  const patterns = [
    /([\d][\d,]*(?:\.\d+)?)\s*(k|m|b|thousand|million|billion)?\s*(?:followers?|subscribers?|members?)\b/i,
    /\b(?:followers?|subscribers?|members?)\s*[:=–-]?\s*([\d][\d,]*(?:\.\d+)?)\s*(k|m|b|thousand|million|billion)?\b/i,
    /(?:👥|👤)\s*([\d][\d,]*(?:\.\d+)?)\s*(k|m|b)?/u
  ];
  for (const pattern of patterns) {
    const match = text.match(pattern);
    if (!match) continue;
    const raw = Number(String(match[1]).replace(/,/g, ""));
    const count = raw * suffixScale(match[2]);
    if (Number.isFinite(count) && count >= 0 && count <= 10000000000) return Math.round(count);
  }
  return null;
}

function resultAudienceCount(item) {
  const fields = [
    item && item.audience_count, item && item.followers_count, item && item.follower_count,
    item && item.members_count, item && item.member_count,
    item && item.subscribers_count, item && item.subscriber_count
  ];
  for (const value of fields) {
    const count = Number(value);
    if (value !== null && value !== undefined && value !== "" && Number.isFinite(count) && count >= 0 && count <= 10000000000) {
      return Math.round(count);
    }
  }
  return parseAudienceCount([item && item.title, item && item.snippet, item && item.description].filter(Boolean).join(" "));
}

function audienceLabel(platform, targetType) {
  if (platform === "facebook" && targetType === "group") return "members";
  if (platform === "telegram" && targetType === "group") return "members";
  if (platform === "telegram" && targetType === "channel") return "subscribers";
  if (platform === "youtube") return "subscribers";
  return "followers";
}

// Relevant destinations are grouped ahead of weakly described candidates;
// within each group, public audience counts win, then topical relevance and
// the upstream index order. Missing counts stay null and are never guessed.
function rankDestinationResults(results, query, platform, targetType, minimumSimilarity) {
  const label = audienceLabel(platform || "", targetType || "");
  return results
    .map(function (item, index) {
      const score = topicRelevanceScore(query, item.title, item.snippet, minimumSimilarity);
      const audience = resultAudienceCount(item);
      return {
        item: Object.assign({}, item, {
          audience_count: audience,
          audience_label: label,
          relevance_score: score,
          topic_similarity_percent: topicSimilarityPercent(query, item.title, item.snippet)
        }),
        index: index,
        score: score,
        relevant: topicMatches(query, item.title, item.snippet, minimumSimilarity),
        audience: audience
      };
    })
    .sort(function (a, b) {
      if (a.relevant !== b.relevant) return a.relevant ? -1 : 1;
      if (a.audience !== null || b.audience !== null) {
        if (a.audience === null) return 1;
        if (b.audience === null) return -1;
        if (a.audience !== b.audience) return b.audience - a.audience;
      }
      return b.score - a.score || a.index - b.index;
    })
    .map(function (entry) { return entry.item; });
}

function rankDirectorySources(sources, query, platform, targetType, minimumSimilarity) {
  const platformWords = {
    facebook: ["facebook", "group", "groups", "page", "pages"],
    instagram: ["instagram", "account", "accounts", "creator", "creators", "influencer"],
    tiktok: ["tiktok", "creator", "creators", "educator", "influencer"],
    telegram: ["telegram", "group", "groups", "channel", "channels", "members"],
    x: ["twitter", "x", "community", "communities", "profile"],
    linkedin: ["linkedin", "company", "companies", "group", "groups"],
    youtube: ["youtube", "channel", "channels", "creator"],
    pinterest: ["pinterest", "board", "boards", "profile"]
  };
  const terms = platformWords[platform] || [platform, targetType];
  const listingPattern = /\b(?:directory|directories|list|top|best|popular|most followed|most members|rating|ranked|accounts to follow|groups to join)\b/i;
  return sources.map(function (source, index) {
    const text = (String(source.title || "") + " " + String(source.description || "")).toLowerCase();
    const platformScore = terms.reduce(function (score, word) {
      return score + (text.includes(word) ? 8 : 0);
    }, 0);
    const listingScore = listingPattern.test(text) ? 18 : 0;
    return {
      source: source,
      index: index,
      score: topicRelevanceScore(query, source.title, source.description, minimumSimilarity) * 3 + platformScore + listingScore
    };
  }).sort(function (a, b) {
    return b.score - a.score || a.index - b.index;
  }).map(function (entry) { return entry.source; });
}

function allowedDestinationUrl(value, platform, targetType) {
  let parsed;
  try {
    parsed = new URL(unwrapSearchUrl(value));
  } catch (_) {
    return "";
  }
  if (platform === "facebook" && /^(?:(?:www|m|mbasic)\.)?facebook\.com$/i.test(parsed.hostname)) parsed.hostname = "www.facebook.com";
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (parsed.protocol !== "https:" || !host || parsed.username || parsed.password) return "";

  const domains = {
    facebook: ["facebook.com"],
    instagram: ["instagram.com"],
    tiktok: ["tiktok.com"],
    telegram: ["t.me"],
    x: ["x.com", "twitter.com"],
    linkedin: ["linkedin.com"],
    youtube: ["youtube.com", "youtu.be"],
    pinterest: ["pinterest.com"]
  };

  if (platform !== "other") {
    const allowed = domains[platform] || [];
    if (!allowed.some(function (domain) {
      return host === domain || host.endsWith("." + domain);
    })) return "";
  }

  const path = parsed.pathname.replace(/\/+$/, "") || "/";
  if (platform === "telegram" && /^\/(?:share|i|proxy|login)(?:\/|$)/i.test(path)) return "";
  if (platform === "telegram" && targetType !== "other" &&
      !/^\/(?:[A-Za-z0-9_]{5,32}|\+[A-Za-z0-9_-]{8,})$/i.test(path)) return "";
  if (platform === "telegram" && /(?:^|&)start=/i.test(parsed.search.slice(1))) return "";
  if (platform === "instagram" && targetType === "profile") {
    if (!/^\/(?!p$|reel$|tv$|explore$|stories$|direct$|accounts$|about$|developer$)[^/]+$/i.test(path)) return "";
  }
  if (platform === "tiktok" && targetType === "profile") {
    if (!/^\/@[^/]+$/i.test(path)) return "";
  }
  if (platform === "x" && targetType === "profile") {
    if (!/^\/(?!i$|home$|explore$|search$|settings$|messages$|notifications$|compose$|intent$|share$|hashtag$)[^/]+$/i.test(path)) return "";
  }
  if (platform === "x" && targetType === "community") {
    if (!/^\/i\/communities\/[^/]+$/i.test(path)) return "";
  }
  if (platform === "linkedin" && targetType === "page") {
    if (!/^\/(company|school)\/[^/]+/i.test(path)) return "";
  }
  if (platform === "linkedin" && targetType === "group") {
    if (!/^\/groups\/[^/]+/i.test(path)) return "";
  }
  if (platform === "linkedin" && targetType === "profile") {
    if (!/^\/in\/[^/]+/i.test(path)) return "";
  }
  if (platform === "youtube" && targetType === "channel") {
    if (!/^\/(?:@[^/]+|channel\/[^/]+|c\/[^/]+|user\/[^/]+)$/i.test(path)) return "";
  }
  if (platform === "pinterest" && targetType === "profile") {
    if (!/^\/(?!pin$|ideas$|_created$|_saved$)[^/]+$/i.test(path)) return "";
  }
  if (platform === "pinterest" && targetType === "board") {
    if (!/^\/(?!pin\/)[^/]+\/[^/]+$/i.test(path)) return "";
  }

  if (platform === "facebook" && targetType === "group") {
    const group = parsed.pathname.match(/^\/groups\/([^/]+)/i);
    if (!group) return "";
    // Search engines often return individual posts as group results.
    // Normalize each to the canonical group home URL.
    parsed.pathname = "/groups/" + group[1] + "/";
    parsed.search = "";
  }
  if (platform === "facebook" && targetType === "page" && /\/groups(?:\/|$)/i.test(parsed.pathname)) return "";
  if (platform === "facebook" && targetType === "people") {
    const isNamedProfile = /^\/people\/[^/]+(?:\/[^/]+)?$/i.test(path) ||
      /^\/(?!groups?(?:\/|$)|pages?(?:\/|$)|watch(?:\/|$)|marketplace(?:\/|$)|events?(?:\/|$)|reel(?:\/|$)|stories(?:\/|$)|posts?(?:\/|$)|login(?:\/|$)|checkpoint(?:\/|$)|help(?:\/|$)|settings(?:\/|$)|privacy(?:\/|$)|photo\.php$|permalink\.php$|profile\.php$)[^/]+$/i.test(path);
    if (!isNamedProfile && path !== "/profile.php") return "";
  }
  // Tracking parameters and trailing slashes must not create duplicate destinations.
  if (platform !== "telegram" && !(platform === "facebook" && targetType === "people" && path === "/profile.php")) parsed.search = "";
  if (platform === "tiktok" || platform === "x" || platform === "linkedin" || platform === "pinterest") {
    parsed.pathname = parsed.pathname.replace(/\/+$/, "") || "/";
  }
  parsed.hash = "";
  return parsed.href;
}

function xmlTagValue(source, tag) {
  const match = String(source || "").match(new RegExp("<" + tag + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + tag + "\\s*>", "i"));
  if (!match) return "";
  return stripMarkup(match[1].replace(/^<!\[CDATA\[/i, "").replace(/\]\]>$/i, ""));
}

function extractRssResults(xml) {
  const source = String(xml || "");
  if (!/<rss\b/i.test(source) && !/<channel\b/i.test(source)) {
    throw new Error("Bing RSS returned an invalid feed instead of search results");
  }
  return Array.from(source.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item\s*>/gi))
    .map(function (match) {
      const item = match[1];
      return {
        title: xmlTagValue(item, "title"),
        url: xmlTagValue(item, "link"),
        snippet: xmlTagValue(item, "description")
      };
    })
    .filter(function (item) {
      if (!item.title || !item.url) return false;
      // Bing may return its generic /version feed instead of actual search results.
      try {
        const host = new URL(unwrapSearchUrl(item.url)).hostname.toLowerCase();
        return host !== "bing.com" && !host.endsWith(".bing.com");
      } catch (_) { return false; }
    });
}

async function fetchPuriliPage(query, page) {
  const url = new URL("https://puri.li/api/search");
  url.searchParams.set("q", query);
  url.searchParams.set("page", String(page));
  // Preserve search operators such as site: instead of allowing query correction to rewrite them.
  url.searchParams.set("exact", "1");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 150000);
  try {
    const response = await fetchSearchProvider(url.toString(), {
      headers: {
        "accept": "application/json",
        "user-agent": "smpost-search-api/1.0"
      },
      signal: controller.signal,
      cf: { cacheTtl: 180, cacheEverything: true }
    });
    if (!response.ok) {
      throw new Error("Purili search returned HTTP " + response.status);
    }
    let payload;
    try {
      payload = await response.json();
    } catch (_) {
      throw new Error("Purili returned invalid JSON");
    }
    if (!payload || !Array.isArray(payload.results)) {
      throw new Error("Purili response did not contain a results array");
    }
    return payload;
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchPuriliContext(sourceUrl) {
  const url = new URL("https://puri.li/api/context");
  url.searchParams.set("url", sourceUrl);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 150000);
  try {
    const response = await fetchSearchProvider(url.toString(), {
      headers: { "accept": "application/json", "user-agent": "smpost-search-api/1.0" },
      signal: controller.signal,
      cf: { cacheTtl: 300, cacheEverything: true }
    });
    if (!response.ok) return null;
    const payload = await response.json();
    if (!payload || typeof payload !== "object") return null;
    return payload;
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timeout);
  }
}

function isUnsafeDirectoryCandidate(value, title, description) {
  let host = "";
  try { host = new URL(String(value || "")).hostname.toLowerCase(); } catch (_) {}
  // Reject known adult domains and adult-content listings before fetching directory pages.
  if (/(?:^|\.)(?:porn|porno|xxx|sex|xvideos|xnxx|redtube|pornhub|xhamster|youjizz|indianlust)(?:\.|$)/i.test(host) ||
      host === "pornotop.biz" || host.endsWith(".pornotop.biz") ||
      host === "indianpornfree.com" || host.endsWith(".indianpornfree.com")) return true;
  const text = (String(title || "") + " " + String(description || "")).toLowerCase();
  return /(?:\b(?:porn|porno|xxx|sex tape|adult video|adult content|nude|nudes|erotic|pussy|fuck|hentai|bhabhi|mms video?)\b|اباحي|إباحي|جنس ساخن|افلام جنسيه|أفلام جنسية|محتوى جنسي|18\s*عام|برهوش)/iu.test(text);
}function safePublicDirectoryUrl(value) {
  let parsed;
  try { parsed = new URL(String(value || "")); } catch (_) { return ""; }
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (parsed.protocol !== "https:" || !host || parsed.username || parsed.password) return "";
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") ||
      host.endsWith(".internal") || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(":")) return "";
  return parsed.href;
}

async function readResponseTextLimited(response, maxBytes) {
  if (!response.body || typeof response.body.getReader !== "function") {
    return (await response.text()).slice(0, maxBytes);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let output = "";
  let totalBytes = 0;
  try {
    while (totalBytes < maxBytes) {
      const part = await reader.read();
      if (part.done) break;
      const chunk = part.value || new Uint8Array(0);
      const remaining = maxBytes - totalBytes;
      const accepted = chunk.subarray(0, remaining);
      totalBytes += accepted.byteLength;
      output += decoder.decode(accepted, { stream: totalBytes < maxBytes });
      if (chunk.byteLength > remaining) {
        await reader.cancel();
        break;
      }
    }
    output += decoder.decode();
    return output;
  } finally {
    try { reader.releaseLock(); } catch (_) {}
  }
}

async function fetchPublicDirectoryHtml(sourceUrl) {
  sourceUrl = safePublicDirectoryUrl(sourceUrl);
  if (!sourceUrl) return "";
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 150000);
  try {
    const response = await fetch(sourceUrl, {
      headers: {
        "accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5",
        "accept-language": "en-US,en;q=0.8",
        "user-agent": "Mozilla/5.0 (compatible; smpost-search-api/1.0)"
      },
      redirect: "follow",
      signal: controller.signal,
      cf: { cacheTtl: 300, cacheEverything: false }
    });
    if (!response.ok) return "";
    const contentType = response.headers.get("content-type") || "";
    if (!/html|xhtml/i.test(contentType)) return "";
    return await readResponseTextLimited(response, MAX_DIRECTORY_HTML_BYTES);
  } catch (_) {
    return "";
  } finally {
    clearTimeout(timeout);
  }
}

function extractDestinationLinks(value) {
  const text = decodeEntities(String(value || ""));
  const pattern = /(?:https?:\/\/)?(?:www\.)?(?:facebook\.com|instagram\.com|tiktok\.com|t\.me|x\.com|twitter\.com|linkedin\.com|youtube\.com|youtu\.be|pinterest\.com)\/[^\s"'<>]+/gi;
  return Array.from(text.matchAll(pattern)).map(function (match) {
    const raw = match[0].replace(/[.,;:!?]+$/g, "").replace(/[)\]}]+$/g, "");
    return /^https?:\/\//i.test(raw) ? raw : "https://" + raw;
  });
}


function extractRelevantDestinationLinks(value, baseUrl, topicQuery, trustPageTopic, minimumSimilarityPercent) {
  // Keep parsing work bounded even when a directory returns a very large page.
  const source = decodeEntities(String(value || "").slice(0, MAX_DIRECTORY_HTML_BYTES));
  const lowerSource = source.toLowerCase();
  const results = [];
  const seen = new Set();
  const addIfRelevant = function (rawUrl, evidence, label, allowSourceTopic) {
    let resolved = "";
    try { resolved = new URL(unwrapSearchUrl(rawUrl), baseUrl || "https://example.com").href; } catch (_) { return; }
    const text = stripMarkup(String(evidence || ""));
    const cleanLabel = stripMarkup(label || "");
    if (isUnsafeDirectoryCandidate(resolved, cleanLabel, text) ||
        (!allowSourceTopic && !topicMatches(topicQuery, text, "", minimumSimilarityPercent)) || seen.has(resolved)) return;
    seen.add(resolved);
    const usefulTitle = cleanLabel && !/^(?:join|join now|view|view profile|open|website|link|instagram|tiktok|telegram|facebook|follow)$/i.test(cleanLabel)
      ? cleanLabel.slice(0, 240) : "";
    results.push({
      url: resolved,
      title: usefulTitle,
      snippet: text.slice(0, 600),
      audience_count: parseAudienceCount(text),
      topic_verified_by_index: !!trustPageTopic
    });
  };

  // Inspect no more than a few hundred anchors and only a fixed-size window
  // around each one. The previous implementation rescanned the entire page
  // prefix for every anchor (quadratic work on large directory pages).
  const anchorPattern = /<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi;
  let match;
  let inspected = 0;
  while ((match = anchorPattern.exec(source)) !== null && inspected < MAX_DIRECTORY_ANCHORS) {
    inspected += 1;
    const attrs = match[1] || "";
    const hrefMatch = attrs.match(/\bhref\s*=\s*(["'])(.*?)\1/i);
    if (!hrefMatch) continue;
    const label = [
      stripMarkup(match[2]), getAttribute(attrs, "title"),
      getAttribute(attrs, "aria-label"), getAttribute(attrs, "alt")
    ].filter(Boolean).join(" ");
    const anchorEnd = match.index + match[0].length;
    const windowStart = Math.max(0, match.index - MAX_CARD_CONTEXT_CHARS);
    const lowerBefore = lowerSource.slice(windowStart, match.index);
    let evidence = label;
    let bestStart = -1;
    let bestEnd = -1;

    // Find the nearest still-open listing container without scanning any
    // content before the bounded look-behind window.
    for (const tag of ["li", "article", "section", "div", "tr"]) {
      const openIndex = lowerBefore.lastIndexOf("<" + tag);
      if (openIndex < 0) continue;
      const nextChar = lowerBefore[openIndex + tag.length + 1] || "";
      if (nextChar && !/[\s>]/.test(nextChar)) continue;
      const closeBefore = lowerBefore.lastIndexOf("</" + tag);
      if (openIndex <= closeBefore) continue;
      const absoluteStart = windowStart + openIndex;
      const openEnd = source.indexOf(">", absoluteStart);
      if (openEnd < 0 || openEnd - absoluteStart > 1200) continue;
      const openingTag = source.slice(absoluteStart, openEnd + 1);
      const cardLike = tag === "li" || tag === "article" || tag === "section" || tag === "tr" ||
        /class\s*=\s*(["'])[^"']*(?:card|item|result|listing|entry|profile|channel|group)[^"']*\1/i.test(openingTag);
      if (!cardLike || absoluteStart <= bestStart) continue;
      const closeStart = lowerSource.indexOf("</" + tag, anchorEnd);
      if (closeStart < 0 || closeStart - absoluteStart > MAX_CARD_CONTEXT_CHARS) continue;
      const closeEnd = source.indexOf(">", closeStart);
      if (closeEnd < 0) continue;
      bestStart = absoluteStart;
      bestEnd = closeEnd + 1;
    }

    if (bestStart >= 0 && bestEnd > bestStart) {
      evidence = stripMarkup(source.slice(bestStart, bestEnd));
    }
    addIfRelevant(decodeEntities(hrefMatch[2]), evidence, label, !!trustPageTopic && bestStart < 0);
  }

  // Plain-text directory extracts have no anchor structure; use only a short
  // local window and the same bounded input limit.
  if (!/<a\b/i.test(source)) {
    const urlPattern = /https?:\/\/[^\s<>"')\]]+/g;
    let urlMatch;
    let plainCount = 0;
    while ((urlMatch = urlPattern.exec(source)) !== null && plainCount < MAX_DIRECTORY_ANCHORS) {
      plainCount += 1;
      const raw = urlMatch[0].replace(/[.,;:!?]+$/g, "");
      const nearby = stripMarkup(source.slice(Math.max(0, urlMatch.index - 220), Math.min(source.length, urlMatch.index + raw.length + 220)));
      addIfRelevant(raw, nearby, "", !!trustPageTopic);
    }
  }
  return results;
}

function nicheDirectorySources(topic, platform, targetType) {
  const clean = String(topic || "").trim();
  const slug = clean.toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  if (!slug) return [];
  if (platform === "instagram") {
    return [
      { provider: "OrbitVibe Instagram ranking", url: "https://orbitvibe.com/rankings/instagram/" + slug, kind: "social" },
      { provider: "StarNgage Instagram niche ranking", url: "https://starngage.com/plus/en-us/influencer/ranking/instagram/all-countries/" + slug, kind: "social" }
    ];
  }
  if (platform === "tiktok") {
    return [
      { provider: "IQFluence TikTok topic creators", url: "https://iqfluence.io/public/top-influencers/" + slug + "-influencers", kind: "tiktok-leaderboard" },
      { provider: "TokPortal TikTok niche leaderboard", url: "https://www.tokportal.com/data/tiktok-top-accounts-by-niche/" + slug, kind: "tiktok-leaderboard" },
      { provider: "Buzzlytics TikTok niche leaderboard", url: "https://www.buzzlytics.com/top/tiktok/" + slug, kind: "tiktok-leaderboard" }
    ];
  }
  if (platform === "telegram" && (targetType === "group" || targetType === "channel")) {
    const type = targetType === "group" ? "GROUP" : "CHANNEL";
    const label = clean.split(/\s+/).map(function (word) {
      return word ? word.charAt(0).toUpperCase() + word.slice(1) : "";
    }).join(" ");
    if (targetType === "group") {
      return [
        { provider: "DirectoryTG public groups", url: "https://directorytg.com/en/groups/" + slug, kind: "social" },
        { provider: "Telegram public group directory", url: "https://www.telegram-groups.com/" + slug + "-telegram-groups/", kind: "social" },
        { provider: "TeleGroups public group category", url: "https://telegroups.org/category/" + encodeURIComponent(label) + "?type=" + type, kind: "telegroups" }
      ];
    }
    return [
      { provider: "TeleGroups public channel category", url: "https://telegroups.org/category/" + encodeURIComponent(label) + "?type=" + type, kind: "telegroups" },
      { provider: "Telegram public channel directory", url: "https://www.telegram-groups.com/" + slug + "-telegram-channels/", kind: "social" }
    ];
  }
  return [];
}

function parseTeleGroupsAudienceCount(text, topicQuery) {
  const explicit = parseAudienceCount(text);
  if (explicit !== null) return explicit;
  // TeleGroups puts the audience total immediately before the category label.
  const topic = String(topicQuery || "").trim();
  if (!topic) return null;
  const firstTopicWord = topic.split(/\s+/)[0].toLowerCase();
  const sourceText = String(text || "");
  const labelIndex = sourceText.toLowerCase().lastIndexOf(firstTopicWord);
  if (labelIndex < 0) return null;
  const beforeLabel = sourceText.slice(0, labelIndex).trimEnd();
  const match = beforeLabel.match(/([\d][\d,]{3,})\s*$/);
  if (!match) return null;
  const count = Number(match[1].replace(/,/g, ""));
  return Number.isFinite(count) && count >= 0 && count <= 10000000000 ? count : null;
}
function extractTeleGroupsDirectory(value, baseUrl, topicQuery, targetType, minimumSimilarityPercent) {
  const source = decodeEntities(String(value || "").slice(0, MAX_DIRECTORY_HTML_BYTES));
  const lowerSource = source.toLowerCase();
  const results = [];
  const seen = new Set();
  const expectedPath = targetType === "group" ? "groups" : "channels";
  const anchors = /<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi;
  let match;
  let inspected = 0;
  while ((match = anchors.exec(source)) !== null && inspected < MAX_DIRECTORY_ANCHORS) {
    inspected += 1;
    const href = getAttribute(match[1] || "", "href");
    if (!href) continue;
    let parsed;
    try { parsed = new URL(href, baseUrl); } catch (_) { continue; }
    if (parsed.hostname.toLowerCase() !== "telegroups.org") continue;
    let path = "";
    try { path = decodeURIComponent(parsed.pathname); } catch (_) { path = parsed.pathname; }
    const handleMatch = path.match(/^\/(groups|channels)\/@?([A-Za-z0-9_]{5,32})\/?$/i);
    if (!handleMatch || handleMatch[1].toLowerCase() !== expectedPath) continue;
    const handle = handleMatch[2];
    const canonical = "https://t.me/" + handle;
    if (seen.has(canonical)) continue;

    const anchorEnd = match.index + match[0].length;
    const windowStart = Math.max(0, match.index - MAX_CARD_CONTEXT_CHARS);
    const lowerBefore = lowerSource.slice(windowStart, match.index);
    let cardText = stripMarkup(match[2]);
    let bestStart = -1;
    let bestEnd = -1;
    for (const tag of ["li", "article", "section", "div", "tr"]) {
      const openIndex = lowerBefore.lastIndexOf("<" + tag);
      if (openIndex < 0) continue;
      const nextChar = lowerBefore[openIndex + tag.length + 1] || "";
      if (nextChar && !/[\\s>]/.test(nextChar)) continue;
      if (openIndex <= lowerBefore.lastIndexOf("</" + tag)) continue;
      const absoluteStart = windowStart + openIndex;
      const openEnd = source.indexOf(">", absoluteStart);
      if (openEnd < 0 || openEnd - absoluteStart > 1200) continue;
      const closeStart = lowerSource.indexOf("</" + tag, anchorEnd);
      if (closeStart < 0 || closeStart - absoluteStart > MAX_CARD_CONTEXT_CHARS) continue;
      const closeEnd = source.indexOf(">", closeStart);
      if (closeEnd < 0 || absoluteStart <= bestStart) continue;
      bestStart = absoluteStart;
      bestEnd = closeEnd + 1;
    }
    if (bestStart >= 0 && bestEnd > bestStart) {
      cardText = stripMarkup(source.slice(bestStart, bestEnd));
    } else {
      // If the markup has no recognizable container opening in the bounded
      // look-behind, keep the anchor and read forward only to its next card
      // boundary so the title, description and audience total stay together.
      const tail = source.slice(anchorEnd, Math.min(source.length, anchorEnd + MAX_CARD_CONTEXT_CHARS));
      const boundary = /<\/(?:li|article|section|div|tr)\s*>/i.exec(tail);
      const fallbackEnd = boundary ? anchorEnd + boundary.index : Math.min(source.length, anchorEnd + 600);
      cardText = stripMarkup(source.slice(match.index, fallbackEnd));
    }
    // The URL is a category-specific group/channel listing; the topical page
    // itself supplies the topic classification, even when a card omits it.
    if (!topicMatches(topicQuery, cardText, "", minimumSimilarityPercent) && !/\/category\//i.test(baseUrl)) continue;
    seen.add(canonical);
    results.push({
      title: (stripMarkup(match[2]) || handle).slice(0, 240),
      url: canonical,
      snippet: cardText.slice(0, 600),
      audience_count: parseTeleGroupsAudienceCount(cardText, topicQuery)
    });
  }
  return results;
}


function extractBoundedCardText(source, position, maxChars) {
  const limit = Math.min(Number(maxChars) || MAX_CARD_CONTEXT_CHARS, MAX_CARD_CONTEXT_CHARS);
  const startWindow = Math.max(0, position - limit);
  const lowerBefore = source.slice(startWindow, position).toLowerCase();
  const lowerSource = source.toLowerCase();
  let bestStart = -1;
  let bestEnd = -1;
  for (const tag of ["tr", "li", "article", "section", "div"]) {
    const openIndex = lowerBefore.lastIndexOf("<" + tag);
    if (openIndex < 0) continue;
    const nextChar = lowerBefore[openIndex + tag.length + 1] || "";
    if (nextChar && !/[\s>]/.test(nextChar)) continue;
    if (openIndex <= lowerBefore.lastIndexOf("</" + tag)) continue;
    const absoluteStart = startWindow + openIndex;
    const openEnd = source.indexOf(">", absoluteStart);
    if (openEnd < 0 || openEnd - absoluteStart > 1200) continue;
    const openingTag = source.slice(absoluteStart, openEnd + 1);
    const cardLike = tag !== "div" ||
      /class\s*=\s*(["'])[^"']*(?:card|item|result|listing|entry|profile|creator|influencer|row)[^"']*\1/i.test(openingTag);
    if (!cardLike || absoluteStart <= bestStart) continue;
    const closeStart = lowerSource.indexOf("</" + tag, position);
    if (closeStart < 0 || closeStart - absoluteStart > limit) continue;
    const closeEnd = source.indexOf(">", closeStart);
    if (closeEnd < 0) continue;
    bestStart = absoluteStart;
    bestEnd = closeEnd + 1;
  }
  if (bestStart >= 0 && bestEnd > bestStart) return stripMarkup(source.slice(bestStart, bestEnd));

  const tail = source.slice(position, Math.min(source.length, position + Math.min(limit, 1000)));
  const nextHeading = /<h[1-4]\b/i.exec(tail);
  const nextClose = /<\/(?:tr|li|article|section|div)\s*>/i.exec(tail);
  let end = tail.length;
  if (nextHeading && nextHeading.index > 0) end = Math.min(end, nextHeading.index);
  if (nextClose) end = Math.min(end, nextClose.index + nextClose[0].length);
  return stripMarkup(tail.slice(0, end));
}

function extractTikTokLeaderboard(value, baseUrl, topicQuery, minimumSimilarityPercent) {
  const source = decodeEntities(String(value || "").slice(0, MAX_DIRECTORY_HTML_BYTES));
  const lowerSource = source.toLowerCase();
  const results = [];
  const seen = new Set();

  const headingCardAt = function (position) {
    let start = -1;
    let tagName = "";
    for (const tag of ["h3", "h2", "h4"]) {
      const candidate = lowerSource.lastIndexOf("<" + tag, position);
      if (candidate > start && candidate >= 0 && position - candidate <= MAX_CARD_CONTEXT_CHARS) {
        start = candidate;
        tagName = tag;
      }
    }
    if (start >= 0) {
      let end = source.length;
      for (const tag of ["h2", "h3", "h4"]) {
        const next = lowerSource.indexOf("<" + tag, position + 1);
        if (next >= 0 && next < end) end = next;
      }
      if (end - start <= MAX_CARD_CONTEXT_CHARS) {
        const block = source.slice(start, end);
        const nameMatch = block.match(new RegExp("<" + tagName + "\\b[^>]*>([\\s\\S]*?)</" + tagName + "\\s*>", "i"));
        return {
          text: stripMarkup(block),
          title: nameMatch ? stripMarkup(nameMatch[1]) : ""
        };
      }
    }
    return { text: extractBoundedCardText(source, position, MAX_CARD_CONTEXT_CHARS), title: "" };
  };

  const countForHandle = function (cardText, handle) {
    const explicit = parseAudienceCount(cardText);
    if (explicit !== null) return explicit;
    const escaped = String(handle || "").replace(/[.]/g, "\\.");
    // Support both "@handle 252K" and "@handle Display Name 1.4M".
    const expression = new RegExp("@" + escaped + "\\s+[^\\d\\n]{0,100}?([\\d][\\d,.]*)\\s*(k|m|b)\\b", "i");
    const match = String(cardText || "").match(expression);
    if (!match) return null;
    const amount = Number(match[1].replace(/,/g, ""));
    const suffix = String(match[2] || "").toLowerCase();
    const scale = suffix === "k" ? 1000 : suffix === "m" ? 1000000 : suffix === "b" ? 1000000000 : 1;
    const count = amount * scale;
    return Number.isFinite(count) && count >= 0 && count <= 10000000000 ? Math.round(count) : null;
  };

  const add = function (handle, card, preferredTitle) {
    handle = String(handle || "").replace(/^@/, "").trim();
    if (!/^[A-Za-z0-9._]{2,24}$/.test(handle)) return;
    const canonical = "https://www.tiktok.com/@" + handle;
    if (seen.has(canonical)) return;
    const preferred = stripMarkup(preferredTitle || "");
    const snippet = stripMarkup(card.text || "");
    const rawCardTitle = stripMarkup(card.title || "");
    const isGenericLabel = function (value) {
      return /^(?:more profile data|view(?:\s.*)?|profile|open|follow)$/i.test(String(value || "").trim());
    };
    const cardTitle = isGenericLabel(rawCardTitle) ? "" : rawCardTitle;
    const preferredTitleClean = isGenericLabel(preferred) || /^@[A-Za-z0-9._]+$/.test(preferred) ? "" : preferred;
    const handleIndex = snippet.toLowerCase().indexOf("@" + handle.toLowerCase());
    const beforeHandle = handleIndex >= 0 ? snippet.slice(0, handleIndex).trim() : "";
    const afterHandle = handleIndex >= 0 ? snippet.slice(handleIndex + handle.length + 1).trim() : "";
    // In rows such as "View → @teachermary Teacher Mary 1.4M", the CTA
    // precedes the handle; the creator's display name follows it.
    const beforeHandleClean = isGenericLabel(beforeHandle) ? "" : beforeHandle.replace(/^(?:\d+\s+)?(?:view|profile|open|follow)\b\s*/i, "").trim();
    const nameBeforeMetric = afterHandle.split(/\b[\d][\d,.]*\s*(?:k|m|b)\b/i)[0].trim();
    const titleCandidate = cardTitle || beforeHandleClean || nameBeforeMetric || preferredTitleClean || ("@" + handle);
    const title = stripMarkup(titleCandidate);
    if (!topicMatches(topicQuery, title, snippet, minimumSimilarityPercent)) return;
    seen.add(canonical);
    results.push({
      title: (title || ("@" + handle)).slice(0, 240),
      url: canonical,
      snippet: snippet.slice(0, 600),
      audience_count: countForHandle(snippet, handle)
    });
  };

  // Creator directories often link to their own analytics pages rather than
  // directly to TikTok. Convert only their known profile URL patterns.
  const anchorPattern = /<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi;
  let anchor;
  let inspected = 0;
  while ((anchor = anchorPattern.exec(source)) !== null && inspected < MAX_DIRECTORY_ANCHORS) {
    inspected += 1;
    const href = getAttribute(anchor[1] || "", "href");
    if (!href) continue;
    let parsed;
    try { parsed = new URL(href, baseUrl); } catch (_) { continue; }
    const host = parsed.hostname.toLowerCase();
    let handle = "";
    if (host === "www.tokportal.com" || host === "tokportal.com") {
      const match = parsed.pathname.match(/^\/tool\/tiktok-profile-analytics-checker\/([A-Za-z0-9._]{2,24})\/?$/i);
      if (match) handle = match[1];
    } else if (host === "www.buzzlytics.com" || host === "buzzlytics.com") {
      const match = parsed.pathname.match(/^\/tiktok\/([A-Za-z0-9._]{2,24})\/?$/i);
      if (match) handle = match[1];
    } else if (host === "www.iqfluence.io" || host === "iqfluence.io") {
      handle = parsed.searchParams.get("creator") || "";
    } else if (host === "www.tiktok.com" || host === "tiktok.com") {
      const match = parsed.pathname.match(/^\/@([A-Za-z0-9._]{2,24})\/?$/i);
      if (match) handle = match[1];
    }
    if (!handle) continue;
    const card = headingCardAt(anchor.index);
    const bounded = extractBoundedCardText(source, anchor.index, MAX_CARD_CONTEXT_CHARS);
    if (card.text.length < 100 && bounded.length > card.text.length) card.text = bounded;
    add(handle, card, stripMarkup(anchor[2]));
  }

  // Some creator pages render handles as text, not profile links. The previous
  // profile heading bounds the card and keeps the follower total with its owner.
  const mentionPattern = /(^|[\s>])@([A-Za-z0-9._]{2,24})(?![A-Za-z0-9._])/gm;
  let mention;
  while ((mention = mentionPattern.exec(source)) !== null && inspected < MAX_DIRECTORY_ANCHORS) {
    inspected += 1;
    const handle = mention[2];
    const mentionStart = mention.index + mention[1].length;
    const card = headingCardAt(mentionStart);
    if (!card.title) {
      const bounded = extractBoundedCardText(source, mentionStart, MAX_CARD_CONTEXT_CHARS);
      if (bounded.length > card.text.length) card.text = bounded;
    }
    add(handle, card, card.title);
  }
  return results;
}
async function fetchNicheDirectoryResults(topic, platform, targetType, limit, diagnostics, minimumSimilarityPercent) {
  const sources = nicheDirectorySources(topic, platform, targetType);
  const results = [];
  const seen = new Set();
  for (const source of sources) {
    if (results.length >= limit) break;
    const html = await fetchPublicDirectoryHtml(source.url);
    if (!html) {
      if (Array.isArray(diagnostics)) diagnostics.push({
        provider: source.provider, status: "error", result_count: 0,
        detail: "Niche directory did not return readable public HTML"
      });
      continue;
    }
    const candidates = source.kind === "telegroups"
      ? extractTeleGroupsDirectory(html, source.url, topic, targetType, minimumSimilarityPercent)
      : source.kind === "tiktok-leaderboard"
        ? extractTikTokLeaderboard(html, source.url, topic, minimumSimilarityPercent)
        : extractRelevantDestinationLinks(html, source.url, topic, true, minimumSimilarityPercent);
    let accepted = 0;
    for (const candidate of candidates) {
      const rawUrl = typeof candidate === "string" ? candidate : candidate.url;
      const canonical = allowedDestinationUrl(rawUrl, platform, targetType);
      if (!canonical || seen.has(canonical)) continue;
      if (platform === "telegram" && /\/DirectoryTGApp$/i.test(new URL(canonical).pathname)) continue;
      seen.add(canonical);
      results.push({
        title: (candidate && candidate.title) || canonical,
        url: canonical,
        snippet: (candidate && candidate.snippet) || ("Listed by " + source.provider),
        audience_count: candidate && candidate.audience_count !== undefined ? candidate.audience_count : null
      });
      accepted += 1;
      if (results.length >= limit) break;
    }
    if (Array.isArray(diagnostics)) diagnostics.push({
      provider: source.provider, status: "ok", result_count: accepted,
      samples: results.slice(-Math.min(5, accepted)).map(function (item) {
        return { title: item.title, url: item.url, snippet: item.snippet, audience_count: item.audience_count };
      })
    });
  }
  return results;
}


function extractGoogleResults(html) {
  const source = String(html || "");
  if (/\/sorry\/|unusual traffic|captcha/i.test(source)) throw new Error("Google search challenged this request");
  const results = [];
  for (const match of source.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi)) {
    const attrs = match[1] || "";
    const body = match[2] || "";
    if (!/<h3\b/i.test(body)) continue;
    const hrefMatch = attrs.match(/\bhref\s*=\s*(["'])(.*?)\1/i);
    if (!hrefMatch) continue;
    const titleMatch = body.match(/<h3\b[^>]*>([\s\S]*?)<\/h3>/i);
    const title = stripMarkup(titleMatch ? titleMatch[1] : body);
    const url = unwrapSearchUrl(decodeEntities(hrefMatch[2]));
    if (title && url) results.push({ title, url, snippet: stripMarkup(body).slice(0, 600) });
  }
  return results;
}

function extractBingResults(html) {
  const source = String(html || "");
  if (/captcha|verify you are human|temporarily blocked/i.test(source)) throw new Error("Bing search challenged this request");
  const results = [];
  for (const block of source.matchAll(/<li\b[^>]*class=["'][^"']*\bb_algo\b[^"']*["'][^>]*>([\s\S]*?)<\/li\s*>/gi)) {
    const item = block[1] || "";
    const anchor = item.match(/<h2\b[^>]*>[\s\S]*?<a\b([^>]*)>([\s\S]*?)<\/a>/i);
    if (!anchor) continue;
    const hrefMatch = anchor[1].match(/\bhref\s*=\s*(["'])(.*?)\1/i);
    if (!hrefMatch) continue;
    const title = stripMarkup(anchor[2]);
    const paragraph = item.match(/<p\b[^>]*>([\s\S]*?)<\/p>/i);
    const url = unwrapSearchUrl(decodeEntities(hrefMatch[2]));
    if (title && url) results.push({ title, url, snippet: stripMarkup(paragraph ? paragraph[1] : "").slice(0, 600) });
  }
  return results;
}

function extractJinaResults(text) {
  const source = String(text || "");
  const results = [];
  const seen = new Set();
  for (const match of source.matchAll(/\[([^\]]{1,240})\]\((https?:\/\/[^)\s]+)\)/g)) {
    const title = stripMarkup(match[1]);
    const url = unwrapSearchUrl(decodeEntities(match[2]));
    if (title && url && !seen.has(url)) {
      seen.add(url);
      results.push({ title, url, snippet: "" });
    }
  }
  // Reader output can also include plain destination URLs in its extracted text.
  for (const match of source.matchAll(/https?:\/\/[^\s<>"')\]]+/g)) {
    const url = unwrapSearchUrl(decodeEntities(match[0].replace(/[.,;:!?]+$/g, "")));
    if (!url || seen.has(url)) continue;
    seen.add(url);
    const before = source.slice(Math.max(0, match.index - 220), match.index);
    const title = before.split("\n").map(function (line) { return line.replace(/^[#>*\-\s]+/, "").trim(); }).filter(Boolean).slice(-2).join(" ").slice(-240);
    results.push({ title: title || url, url, snippet: before.slice(-500) });
  }
  return results;
}

async function fetchSearxSearchPage(query) {
  // Public instances differ in uptime and whether JSON output is enabled.
  // Try two independently monitored instances if one blocks the Worker.
  const instances = ["https://search.jeremyh.xyz", "https://shrt.win", "https://searx.ononoki.org"];
  const failures = [];
  for (const base of instances) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 150000);
    try {
      const url = new URL(base + "/search");
      url.searchParams.set("q", query);
      url.searchParams.set("format", "json");
      const response = await fetchSearchProvider(url.toString(), {
        headers: { "accept": "application/json", "accept-language": searchAcceptLanguage(query), "user-agent": "Mozilla/5.0 (compatible; smpost-search-api/1.0)" },
        signal: controller.signal,
        cf: { cacheTtl: 120, cacheEverything: true }
      });
      if (!response.ok) throw new Error("HTTP " + response.status);
      let payload;
      try { payload = await response.json(); }
      catch (_) { throw new Error("JSON output is disabled or the response is not JSON"); }
      if (!payload || !Array.isArray(payload.results)) throw new Error("Response did not contain a results array");
      return payload.results.map(function (item) {
        return { title: String(item.title || item.url || "").slice(0, 240), url: String(item.url || ""), snippet: String(item.content || item.snippet || "").slice(0, 600) };
      }).filter(function (item) { return item.title && item.url; });
    } catch (error) {
      failures.push(base.replace(/^https:\/\//, "") + ": " + String(error && error.message ? error.message : "request failed"));
    } finally { clearTimeout(timeout); }
  }
  throw new Error("All public SearXNG instances failed: " + failures.join("; ").slice(0, 180));
}

async function fetchBraveSearch(query, limit, apiKey) {
  const url = new URL("https://api.search.brave.com/res/v1/web/search");
  url.searchParams.set("q", query);
  url.searchParams.set("count", String(Math.min(20, Math.max(1, limit))));
  url.searchParams.set("safesearch", "moderate");
  // Provider detects language from the original query text.
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 150000);
  try {
    const response = await fetchSearchProvider(url.toString(), {
      headers: {
        "accept": "application/json",
        "X-Subscription-Token": apiKey,
        "user-agent": "smpost-search-api/1.0"
      },
      signal: controller.signal,
      cf: { cacheTtl: 60, cacheEverything: true }
    });
    if (!response.ok) {
      throw new Error("Brave Search API returned HTTP " + response.status);
    }
    let payload;
    try { payload = await response.json(); }
    catch (_) { throw new Error("Brave Search API returned invalid JSON"); }
    const results = payload && payload.web && Array.isArray(payload.web.results)
      ? payload.web.results : [];
    return results.map(function (item) {
      return {
        title: String(item.title || item.url || "").slice(0, 240),
        url: String(item.url || ""),
        snippet: String(item.description || "").slice(0, 600)
      };
    }).filter(function (item) { return item.title && item.url; });
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchDuckDuckGoSearchPage(query) {
  const url = new URL("https://html.duckduckgo.com/html/");
  url.searchParams.set("q", query);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 150000);
  try {
    const response = await fetchSearchProvider(url.toString(), {
      headers: {
        "accept": "text/html,application/xhtml+xml",
        "accept-language": searchAcceptLanguage(query),
        "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"
      },
      signal: controller.signal,
      cf: { cacheTtl: 120, cacheEverything: true }
    });
    if (!response.ok) throw new Error("DuckDuckGo search returned HTTP " + response.status);
    const html = await readResponseTextLimited(response, 400000);
    if (/anomaly-modal|botnet|captcha|Unfortunately, bots/i.test(html)) {
      throw new Error("DuckDuckGo search challenged this request");
    }
    const results = [];
    const seen = new Set();
    for (const match of html.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi)) {
      const attrs = match[1] || "";
      if (!/\bresult__a\b/i.test(getAttribute(attrs, "class"))) continue;
      const href = getAttribute(attrs, "href");
      const title = stripMarkup(match[2]);
      const destination = unwrapSearchUrl(href);
      if (!title || !destination || seen.has(destination)) continue;
      seen.add(destination);
      const windowText = html.slice(match.index, Math.min(html.length, match.index + 5000));
      const snippetMatch = windowText.match(/<a\b[^>]*class=["'][^"']*result__snippet[^"']*["'][^>]*>([\s\S]*?)<\/a\s*>/i) ||
        windowText.match(/<div\b[^>]*class=["'][^"']*result__snippet[^"']*["'][^>]*>([\s\S]*?)<\/div\s*>/i);
      results.push({
        title: title.slice(0, 240),
        url: destination,
        snippet: stripMarkup(snippetMatch ? snippetMatch[1] : "").slice(0, 600)
      });
    }
    return results;
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchFallbackSearchPage(provider, query) {
  if (provider === "searxng") return fetchSearxSearchPage(query);
  if (provider === "duckduckgo") return fetchDuckDuckGoSearchPage(query);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 150000);
  try {
    if (provider.startsWith("jina")) {
      const engine = provider === "jina-bing" ? "https://www.bing.com/search" :
        provider === "jina-yahoo" ? "https://search.yahoo.com/search" :
        provider === "jina-brave" ? "https://search.brave.com/search" :
        "https://www.google.com/search";
      const url = new URL("https://r.jina.ai/" + engine);
      url.searchParams.set(provider === "jina-yahoo" ? "p" : "q", query);
      url.searchParams.set("num", "50");
      const response = await fetchSearchProvider(url.toString(), {
        headers: { "accept": "text/plain", "x-no-cache": "true", "user-agent": "smpost-search-api/1.0" },
        signal: controller.signal,
        cf: { cacheTtl: 120, cacheEverything: true }
      });
      if (!response.ok) throw new Error("Jina Reader returned HTTP " + response.status);
      return extractJinaResults(await response.text());
    }

    if (provider === "bing") {
      // Prefer Bing's structured RSS output. It avoids depending on fragile
      // result-page CSS classes; fall back to the HTML parser if RSS is blocked
      // or Bing returns an empty/non-RSS response.
      const rssUrl = new URL(SEARCH_ENDPOINT);
      rssUrl.searchParams.set("q", query);
      rssUrl.searchParams.set("format", "rss");
      rssUrl.searchParams.set("count", "50");
      try {
        const rssResponse = await fetchSearchProvider(rssUrl.toString(), {
          headers: {
            "accept": "application/rss+xml, application/xml, text/xml;q=0.9, */*;q=0.5",
            "accept-language": searchAcceptLanguage(query),
            "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
          },
          signal: controller.signal,
          cf: { cacheTtl: 120, cacheEverything: true }
        });
        if (rssResponse.ok) {
          const rssText = await rssResponse.text();
          const rssResults = extractRssResults(rssText);
          // Bing's RSS endpoint can return its generic homepage feed even when
          // a site: query is supplied. Never treat that feed as the scoped SERP:
          // if it contains no Facebook Group URLs, continue to the HTML search
          // endpoint, which may honor the requested site restriction.
          const facebookGroupScoped = String(query || "").toLowerCase().includes("site:facebook.com/groups");
          const scopedRssResults = facebookGroupScoped
            ? rssResults.filter(function (item) {
                try {
                  const parsed = new URL(item.url);
                  return (parsed.hostname === "facebook.com" || parsed.hostname.endsWith(".facebook.com")) &&
                    parsed.pathname.toLowerCase().startsWith("/groups/");
                } catch (_) { return false; }
              })
            : rssResults;
          if (scopedRssResults.length) return scopedRssResults;
        }
      } catch (_) {
        // The RSS endpoint is experimental; HTML remains a compatibility fallback.
      }
    }

    const url = new URL(provider === "google" ? "https://www.google.com/search" : "https://www.bing.com/search");
    url.searchParams.set("q", query);
    if (provider === "google") {
      url.searchParams.set("num", "50");
      url.searchParams.set("filter", "0");
    } else {
      url.searchParams.set("count", "50");
    }
    const response = await fetchSearchProvider(url.toString(), {
      headers: {
        "accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "accept-language": searchAcceptLanguage(query),
        "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
      },
      signal: controller.signal,
      cf: { cacheTtl: 120, cacheEverything: true }
    });
    if (!response.ok) throw new Error(provider + " search returned HTTP " + response.status);
    const html = await response.text();
    return provider === "google" ? extractGoogleResults(html) : extractBingResults(html);
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchFreeSerpSearchPage(query, topicQuery) {
  const scopedQuery = String(query || "").trim().slice(0, 480);
  const naturalQuery = scopedQuery
    .replace(/^\s*site:facebook\.com\/groups\b/i, "")
    .trim();
  const searchQuery = [naturalQuery, "Facebook groups"].filter(Boolean).join(" ").slice(0, 480);
  const url = new URL("https://freeserp.ai/api.php");
  url.searchParams.set("index", "web");
  url.searchParams.set("q", searchQuery);
  url.searchParams.set("size", "50");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    const response = await fetchSearchProvider(url.toString(), {
      headers: {
        "accept": "application/json",
        "user-agent": "smpost-search-api/1.0 (public social destination discovery)"
      },
      signal: controller.signal,
      cf: { cacheTtl: 30, cacheEverything: true }
    });
    if (!response.ok) throw new Error("FreeSerp returned HTTP " + response.status);
    const payload = await response.json();
    // FreeSerp can serve its site-profile index when the full-web engine is down.
    // Site profiles are not page results and must never be trusted as Facebook groups.
    if (payload && payload.engine_fallback === true) {
      throw new Error("FreeSerp Global is unavailable; response fell back to site profiles");
    }
    if (!payload || payload.index !== "web" || !Array.isArray(payload.results)) {
      throw new Error("FreeSerp returned an unexpected response");
    }
    return payload.results.map(function (item) {
      return {
        title: String(item && item.title || "").slice(0, 240),
        url: String(item && item.url || "").trim(),
        snippet: String(item && item.snippet || "").slice(0, 600)
      };
    }).filter(function (item) { return !!item.url; });
  } finally {
    clearTimeout(timeout);
  }
}

async function fetchRedditDestinationResults(query, platform, targetType, limit, diagnostics, minimumSimilarityPercent) {
  const labels = {
    facebook: "Facebook groups", instagram: "Instagram accounts", tiktok: "TikTok creators",
    telegram: targetType === "channel" ? "Telegram channels" : "Telegram groups",
    x: targetType === "community" ? "X communities" : "X profiles",
    linkedin: targetType === "group" ? "LinkedIn groups" : targetType === "profile" ? "LinkedIn profiles" : "LinkedIn company pages",
    youtube: "YouTube channels", pinterest: targetType === "board" ? "Pinterest boards" : "Pinterest profiles"
  };
  const destinationLabel = labels[platform] || (platform + " " + targetType);
  const searches = [
    { host: "www.reddit.com", q: query + " " + destinationLabel },
    { host: "old.reddit.com", q: query + " " + destinationLabel + " public community account" }
  ];
  for (const search of searches) {
    const url = new URL("https://" + search.host + "/search.json");
    url.searchParams.set("q", search.q);
    url.searchParams.set("limit", "50");
    url.searchParams.set("sort", "relevance");
    url.searchParams.set("raw_json", "1");
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 150000);
    try {
      const response = await fetchSearchProvider(url.toString(), {
        headers: {
          "accept": "application/json",
          "accept-language": searchAcceptLanguage(query),
          "user-agent": "Mozilla/5.0 (compatible; smpost-search-api/1.0; public destination discovery)"
        },
        signal: controller.signal,
        cf: { cacheTtl: 300, cacheEverything: true }
      });
      if (!response.ok) {
        if (Array.isArray(diagnostics)) diagnostics.push({ provider: "Reddit", status: "error", result_count: 0, detail: search.host + " returned HTTP " + response.status });
        continue;
      }
      const payload = await response.json();
      const posts = payload && payload.data && Array.isArray(payload.data.children) ? payload.data.children : [];
      const results = [];
      const seen = new Set();
      for (const child of posts) {
        const post = child && child.data ? child.data : {};
        const title = String(post.title || "").slice(0, 240);
        const body = String(post.selftext || "");
        if (!topicMatches(query, title, body, minimumSimilarityPercent)) continue;
        const candidates = [String(post.url || ""), ...extractDestinationLinks(body)];
        for (const candidate of candidates) {
          const canonical = allowedDestinationUrl(candidate, platform, targetType);
          if (!canonical || seen.has(canonical)) continue;
          seen.add(canonical);
          results.push({
            title: title || canonical,
            url: canonical,
            snippet: body.slice(0, 600)
          });
          if (results.length >= limit) {
            if (Array.isArray(diagnostics)) diagnostics.push({ provider: "Reddit", status: "ok", result_count: results.length });
            return results;
          }
        }
      }
      if (Array.isArray(diagnostics)) diagnostics.push({ provider: "Reddit", status: "ok", result_count: results.length });
      if (results.length) return results;
    } catch (error) {
      if (Array.isArray(diagnostics)) diagnostics.push({ provider: "Reddit", status: "error", result_count: 0, detail: String(error && error.message ? error.message : "Reddit search failed").slice(0, 160) });
      // Try the alternate public Reddit hostname/query below.
    } finally {
      clearTimeout(timeout);
    }
  }
  return [];
}

async function fetchFacebookPublicGroups(query, limit, diagnostics, minimumSimilarityPercent) {
  const hosts = [
    { host: "www.facebook.com", userAgent: "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36" },
    { host: "m.facebook.com", userAgent: "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/131.0.0.0 Mobile Safari/537.36" },
    { host: "mbasic.facebook.com", userAgent: "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Mobile Safari/537.36" }
  ];

  for (const entry of hosts) {
    const url = new URL("https://" + entry.host + "/search/groups/");
    url.searchParams.set("q", query);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    const provider = entry.host === "www.facebook.com"
      ? "Facebook public search"
      : "Facebook public search (" + entry.host + ")";
    try {
      const response = await fetchSearchProvider(url.toString(), {
        headers: {
          "accept": "text/html,application/xhtml+xml",
          "accept-language": searchAcceptLanguage(query),
          "user-agent": entry.userAgent
        },
        signal: controller.signal,
        redirect: "follow",
        cf: { cacheTtl: 120, cacheEverything: true }
      });
      if (!response.ok) {
        if (Array.isArray(diagnostics)) diagnostics.push({
          provider: provider, status: "error", result_count: 0,
          detail: entry.host + " returned HTTP " + response.status
        });
        // The desktop endpoint can reject anonymous requests with HTTP 400
        // even when a mobile public-search endpoint can return public links.
        continue;
      }

      const html = await response.text();
      const results = [];
      const seen = new Set();
      for (const match of html.matchAll(/<a\b([^>]*)>([\s\S]{0,1800}?)<\/a\s*>/gi)) {
        const hrefMatch = (match[1] || "").match(/\bhref\s*=\s*(["'])(.*?)\1/i);
        if (!hrefMatch) continue;
        const canonical = allowedDestinationUrl(unwrapSearchUrl(decodeEntities(hrefMatch[2])), "facebook", "group");
        if (!canonical || seen.has(canonical)) continue;
        const title = stripMarkup(match[2]).slice(0, 240);
        const snippet = stripMarkup(html.slice(Math.max(0, match.index - 250), match.index + match[0].length + 250)).slice(0, 600);
        if (!topicMatches(query, title, snippet, minimumSimilarityPercent)) continue;
        seen.add(canonical);
        results.push({ title: title || "Facebook public group", url: canonical, snippet });
        if (results.length >= limit) break;
      }
      if (results.length < limit) {
        for (const rawUrl of extractDestinationLinks(html)) {
          const canonical = allowedDestinationUrl(rawUrl, "facebook", "group");
          if (!canonical || seen.has(canonical)) continue;
          const index = html.indexOf(rawUrl);
          const snippet = stripMarkup(html.slice(Math.max(0, index - 250), index + rawUrl.length + 250)).slice(0, 600);
          if (!topicMatches(query, "", snippet, minimumSimilarityPercent)) continue;
          seen.add(canonical);
          results.push({ title: "Facebook public group", url: canonical, snippet });
          if (results.length >= limit) break;
        }
      }
      if (Array.isArray(diagnostics)) diagnostics.push({
        provider: provider, status: "ok", result_count: results.length
      });
      if (results.length) return results;
      // An empty desktop response may be a login shell; try mobile rendering.
    } catch (error) {
      if (Array.isArray(diagnostics)) diagnostics.push({
        provider: provider, status: "error", result_count: 0,
        detail: String(error && error.message ? error.message : "Facebook search failed").slice(0, 160)
      });
    } finally {
      clearTimeout(timeout);
    }
  }
  return [];
}
async function fetchUnipileFacebookGroups(keywords, limit, apiKey, accountId) {
  const endpoint = "https://api.unipile.com/v2/" + encodeURIComponent(accountId) + "/search/groups";
  const pageSize = Math.min(50, Math.max(1, limit));
  const results = [];
  const seen = new Set();
  let cursor = "";

  // Facebook can return fewer groups than the requested page size. Follow
  // next_cursor until the requested limit is reached or the provider is done.
  for (let page = 0; page < 10 && results.length < limit; page += 1) {
    const url = new URL(endpoint);
    url.searchParams.set("limit", String(pageSize));
    if (cursor) url.searchParams.set("cursor", cursor);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 20000);
    let payload;
    try {
      const response = await fetch(url.toString(), {
        method: "POST",
        headers: {
          "accept": "application/json",
          "content-type": "application/json",
          "X-API-KEY": apiKey,
          "user-agent": "smpost-search-api/1.0"
        },
        body: JSON.stringify({ keywords: keywords, is_public: true }),
        signal: controller.signal,
        cf: { cacheTtl: 0, cacheEverything: false }
      });
      if (!response.ok) {
        const detail = (await response.text()).slice(0, 160);
        throw new Error("Unipile returned HTTP " + response.status + (detail ? ": " + detail : ""));
      }
      payload = await response.json();
    } finally {
      clearTimeout(timeout);
    }

    const rows = payload && Array.isArray(payload.data) ? payload.data : [];
    for (const item of rows) {
      const profileUrl = String(item && item.profile_url || "").trim();
      if (!profileUrl || seen.has(profileUrl)) continue;
      seen.add(profileUrl);
      results.push({
        title: String(item.name || "Facebook public group").slice(0, 240),
        url: profileUrl,
        snippet: String(item.description || "").slice(0, 600),
        members_count: Number.isFinite(Number(item.members_count)) ? Number(item.members_count) : null,
        membership_status: String(item.membership_status || "")
      });
      if (results.length >= limit) break;
    }

    const nextCursor = String(payload && payload.next_cursor || "").trim();
    if (!nextCursor || nextCursor === cursor || rows.length === 0) break;
    cursor = nextCursor;
  }
  return results;
}

async function searchPublicWeb(query, limit, platform, targetType, topicQuery, diagnostics, allowFallback, env, trustScopedBingResults, minimumSimilarityPercent) {
  const relevanceQuery = topicQuery || query;
  const topicMatch = function (title, description) {
    return topicMatches(relevanceQuery, title, description, minimumSimilarityPercent);
  };
  const sourcePages = [];
  const sourceSeen = new Set();
  const directResults = [];
  const directSeen = new Set();
  const facebookGroupSearch = platform === "facebook" && targetType === "group";
  const expensiveProviderAlreadyTried = function (provider) {
    return facebookGroupSearch && Array.isArray(diagnostics) &&
      diagnostics.some(function (attempt) {
        return String(attempt.provider || "").toLowerCase() === String(provider || "").toLowerCase();
      });
  };

  // Unipile is the account-backed Facebook Groups search source. Run it only
  // once per discovery request, using the user's topic and location (not the
  // search-engine site: operator). Its results are more reliable than public SERPs.
  if (facebookGroupSearch && !expensiveProviderAlreadyTried("Unipile Facebook Groups API")) {
    if (env && env.UNIPILE_API_KEY && env.UNIPILE_ACCOUNT_ID) {
      try {
        const unipileQuery = String(query || "")
          .replace(/^\s*site:facebook\.com\/groups\s*/i, "")
          .trim() || String(relevanceQuery || "").trim();
        const rows = await fetchUnipileFacebookGroups(unipileQuery, limit, env.UNIPILE_API_KEY, env.UNIPILE_ACCOUNT_ID);
        const accepted = [];
        for (const item of rows) {
          const canonical = allowedDestinationUrl(item.url, "facebook", "group");
          if (!canonical || directSeen.has(canonical)) continue;
          directSeen.add(canonical);
          accepted.push({
            title: item.title, url: canonical, snippet: item.snippet,
            members_count: item.members_count, membership_status: item.membership_status
          });
        }
        if (Array.isArray(diagnostics)) diagnostics.push({
          provider: "Unipile Facebook Groups API", status: "ok", result_count: accepted.length, accepted_count: accepted.length,
          samples: accepted.slice(0, 5).map(function (item) {
            return { title: item.title, url: item.url, snippet: item.snippet };
          })
        });
        directResults.push.apply(directResults, accepted);
        // Return account-backed matches as-is rather than padding them with
        // unrelated search-engine results when the connected account finds few groups.
        if (directResults.length) return directResults.slice(0, limit);
      } catch (error) {
        if (Array.isArray(diagnostics)) diagnostics.push({
          provider: "Unipile Facebook Groups API", status: "error", result_count: 0,
          detail: String(error && error.message ? error.message : "Unipile search failed").slice(0, 200)
        });
      }
    } else if (!(env && env.BRAVE_API_KEY) && Array.isArray(diagnostics)) {
      diagnostics.push({
        provider: "Unipile Facebook Groups API",
        status: "unconfigured",
        result_count: 0,
        detail: "Connect a Facebook account through Unipile, then set UNIPILE_API_KEY and UNIPILE_ACCOUNT_ID as Cloudflare Worker secrets. Public indexes alone may not return Facebook groups."
      });
    }
  }

  // Prefer a supported search API over scraping SERP HTML. The key is a
  // Cloudflare Worker secret (BRAVE_API_KEY), never a browser or repository value.
  if (env && env.BRAVE_API_KEY) {
    try {
      const braveResults = await fetchBraveSearch(query, limit, env.BRAVE_API_KEY);
      if (Array.isArray(diagnostics)) diagnostics.push({
        provider: "Brave Search API", status: "ok", result_count: braveResults.length,
        samples: braveResults.slice(0, 5).map(function (item) {
          return { title: item.title, url: item.url, snippet: item.snippet };
        })
      });
      for (const item of braveResults) {
        const sourceUrl = String(item.url || "").trim();
        const canonical = allowedDestinationUrl(sourceUrl, platform, targetType);
        if (canonical && topicMatch(item.title, item.snippet) && !directSeen.has(canonical)) {
          directSeen.add(canonical);
          directResults.push({ title: item.title, url: canonical, snippet: item.snippet });
        } else if (!canonical) {
          const safeUrl = safePublicDirectoryUrl(sourceUrl);
          if (safeUrl && !sourceSeen.has(safeUrl) && topicMatch(item.title, item.snippet)) {
            sourceSeen.add(safeUrl);
            sourcePages.push({
              url: safeUrl,
              title: item.title,
              description: item.snippet,
              topic_evidence_from_index: true
            });
          }
        }
      }
      if (directResults.length >= limit) return directResults.slice(0, limit);
    } catch (error) {
      if (Array.isArray(diagnostics)) diagnostics.push({
        provider: "Brave Search API", status: "error", result_count: 0,
        detail: String(error && error.message ? error.message : "Brave Search failed").slice(0, 160)
      });
    }
  }
  // Brave is optional: the public-search path below works without a key.
  // Do not report an absent optional secret as a search-provider failure.
  // Bound upstream fetches to prevent large requests exhausting the
  // Workers per-invocation subrequest budget during broad-query retries.
  // A single exact page per pass keeps broad multi-pass searches inside
  // Cloudflare's per-invocation subrequest budget.
  const maxPages = limit > 100
    ? Math.min(6, Math.max(1, Math.ceil(limit / 40)))
    : limit > 25 ? 2 : 1;

  for (let page = 1; page <= maxPages && sourcePages.length < limit; page++) {
    let payload;
    try {
      payload = await fetchPuriliPage(query, page);
      if (Array.isArray(diagnostics)) diagnostics.push({
        provider: "Purili", status: "ok", result_count: payload.results.length,
        samples: payload.results.slice(0, 5).map(function (item) {
          return { title: String(item.title || "").slice(0, 180), url: String(item.url || "").slice(0, 300), description: String(item.description || "").slice(0, 240) };
        })
      });
    } catch (error) {
      if (Array.isArray(diagnostics)) diagnostics.push({ provider: "Purili", status: "error", result_count: 0, detail: String(error && error.message ? error.message : "Purili search failed").slice(0, 160) });
      // Purili is one provider, not a hard dependency. Continue to other
      // indexes when it is unavailable rather than aborting discovery.
      break;
    }
    for (const item of payload.results) {
      const sourceUrl = String(item && item.url || "").trim();
      if (!sourceUrl || sourceSeen.has(sourceUrl) || isUnsafeDirectoryCandidate(sourceUrl, item.title, item.description)) continue;
      sourceSeen.add(sourceUrl);
      const directUrl = allowedDestinationUrl(sourceUrl, platform, targetType);
      // Purili is an independent index but may return broad matches even
      // for site-scoped searches. Require topic evidence in its own title or
      // description; only Bing's exact scoped SERP receives the scoped trust.
      const puriliTopicMatch = topicMatch(item.title || sourceUrl, item.description);
      if (directUrl && !directSeen.has(directUrl) && puriliTopicMatch) {
        directSeen.add(directUrl);
        directResults.push({
          title: String(item.title || directUrl).slice(0, 240),
          url: directUrl,
          snippet: String(item.description || "").slice(0, 600),
        });
      } else if (!directUrl && (
        puriliTopicMatch ||
        /\b(?:directory|directories|community|communities|alumni)\b/i.test(
          String(item.title || "") + " " + sourceUrl + " " + String(item.description || "")
        )
      )) {
        // Topic-relevant pages and clearly identified community directories
        // may contain the actual Facebook Group link even when the index
        // omits the topic from the directory's own title/snippet. The source
        // page fetch remains bounded by contextLimit below.
        sourcePages.push({
          url: sourceUrl,
          title: String(item.title || sourceUrl).slice(0, 240),
          description: String(item.description || "").slice(0, 600),
          topic_evidence_from_index: puriliTopicMatch
        });
      }
      if (directResults.length >= limit || sourcePages.length >= limit) break;
    }
    if (payload.hasNext !== true || payload.results.length === 0) break;
  }

  // If the scoped index finds no direct group and no directory page, run one
  // topic-only Purili lookup to discover indexed directories. Extracted links
  // are still restricted to the requested Facebook group and topic.
  if (allowFallback !== false && platform === "facebook" && targetType === "group" &&
      isPlatformScopedQuery(query) && directResults.length === 0 && sourcePages.length === 0 &&
      !expensiveProviderAlreadyTried("Purili topic directory search")) {
    try {
      const directoryPayload = await fetchPuriliPage(relevanceQuery, 1);
      if (Array.isArray(diagnostics)) diagnostics.push({
        provider: "Purili topic directory search", status: "ok",
        result_count: directoryPayload.results.length,
        samples: directoryPayload.results.slice(0, 5).map(function (item) {
          return { title: String(item.title || "").slice(0, 180), url: String(item.url || "").slice(0, 300), snippet: String(item.description || "").slice(0, 240) };
        })
      });
      for (const item of directoryPayload.results) {
        const sourceUrl = String(item && item.url || "").trim();
        const directoryEvidence = /\b(?:directory|directories|community|communities|alumni)\b/i.test(
          String(item.title || "") + " " + sourceUrl + " " + String(item.description || "")
        );
        if (!sourceUrl || sourceSeen.has(sourceUrl) ||
            isUnsafeDirectoryCandidate(sourceUrl, item.title, item.description) ||
            (!topicMatch(item.title || sourceUrl, item.description) && !directoryEvidence)) continue;
        sourceSeen.add(sourceUrl);
        const canonical = allowedDestinationUrl(sourceUrl, platform, targetType);
        if (canonical) {
          if (!directSeen.has(canonical)) {
            directSeen.add(canonical);
            directResults.push({ title: String(item.title || canonical).slice(0, 240), url: canonical, snippet: String(item.description || "").slice(0, 600) });
          }
        } else {
          const safeUrl = safePublicDirectoryUrl(sourceUrl);
          if (safeUrl) sourcePages.push({
            url: safeUrl,
            title: String(item.title || safeUrl).slice(0, 240),
            description: String(item.description || "").slice(0, 600),
            topic_evidence_from_index: topicMatch(item.title || safeUrl, item.description)
          });
        }
        if (directResults.length >= limit || sourcePages.length >= limit) break;
      }
    } catch (error) {
      if (Array.isArray(diagnostics)) diagnostics.push({
        provider: "Purili topic directory search", status: "error", result_count: 0,
        detail: String(error && error.message ? error.message : "Directory search failed").slice(0, 160)
      });
    }
  }

  // FreeSerp Global is a keyless full-web index. Its documented query is
  // full-text search, not a Google SERP parser; the fetcher removes the
  // unsupported site: operator and lets the provider detect the query language.
  if (allowFallback !== false && facebookGroupSearch && directResults.length === 0 &&
      !expensiveProviderAlreadyTried("FreeSerp search")) {
    try {
      const freeSerpResults = await fetchFreeSerpSearchPage(query, relevanceQuery);
      let acceptedFreeSerpCount = 0;
      for (const item of freeSerpResults) {
        const canonical = allowedDestinationUrl(item.url, platform, targetType);
        if (canonical && topicMatch(item.title, item.snippet) &&
            !directSeen.has(canonical)) {
          directSeen.add(canonical);
          acceptedFreeSerpCount++;
          directResults.push({
            title: item.title || canonical,
            url: canonical,
            snippet: item.snippet
          });
        }
        if (directResults.length >= limit) break;
      }
      if (Array.isArray(diagnostics)) diagnostics.push({
        provider: "FreeSerp search",
        status: "ok",
        result_count: freeSerpResults.length,
        accepted_count: acceptedFreeSerpCount,
        samples: freeSerpResults.slice(0, 5).map(function (item) {
          return { title: item.title, url: item.url.slice(0, 300), snippet: item.snippet.slice(0, 240) };
        })
      });
    } catch (error) {
      if (Array.isArray(diagnostics)) diagnostics.push({
        provider: "FreeSerp search", status: "error", result_count: 0,
        detail: String(error && error.message ? error.message : "FreeSerp search failed").slice(0, 180)
      });
    }
  }

  // The first pass is deliberately site-scoped. Run Bing against that exact
  // scoped query too; previously the only Bing request happened on a later,
  // unscoped retry, which returned generic topic pages instead of destinations.
  if (allowFallback !== false &&
      (isPlatformScopedQuery(query) || (platform === "facebook" && targetType === "group"))) {
    try {
      const scopedBingResults = await fetchFallbackSearchPage("bing", query);
      const bingProviderLabel = isPlatformScopedQuery(query) ? "Bing scoped search" : "Bing search";
      if (Array.isArray(diagnostics)) diagnostics.push({
        provider: bingProviderLabel, status: "ok", result_count: scopedBingResults.length,
        samples: scopedBingResults.slice(0, 5).map(function (item) {
          return { title: String(item.title || "").slice(0, 180), url: String(item.url || "").slice(0, 300), snippet: String(item.snippet || "").slice(0, 240) };
        })
      });
      for (const item of scopedBingResults) {
        const sourceUrl = String(item.url || "").trim();
        const canonical = allowedDestinationUrl(sourceUrl, platform, targetType);
        // Bing has already searched the exact site:facebook.com/groups + topic query.
        // Facebook often hides group names and snippets from public indexes, so a
        // second text-match filter discards valid scoped results when snippets are sparse.
        // Trust the platform-validated group URL from this exact scoped SERP; the
        // user's topic remains in the upstream query and Bing's relevance ordering.
        const exactScopedIndexMatch = !!trustScopedBingResults &&
          platform === "facebook" && targetType === "group" && isPlatformScopedQuery(query);
        if (canonical && (topicMatch(item.title, item.snippet) || exactScopedIndexMatch) && !directSeen.has(canonical)) {
          directSeen.add(canonical);
          directResults.push({ title: String(item.title || canonical).slice(0, 240), url: canonical, snippet: String(item.snippet || "").slice(0, 600), _exact_scoped_index_match: exactScopedIndexMatch });
        } else if (!canonical && topicMatch(item.title, item.snippet)) {
          const safeUrl = safePublicDirectoryUrl(sourceUrl);
          if (safeUrl && !sourceSeen.has(safeUrl)) {
            sourceSeen.add(safeUrl);
            sourcePages.push({ url: safeUrl, title: String(item.title || safeUrl).slice(0, 240), description: String(item.snippet || "").slice(0, 600) ,
          topic_evidence_from_index: true
        });
          }
        }
      }
    } catch (error) {
      if (Array.isArray(diagnostics)) diagnostics.push({
        provider: "Bing scoped search", status: "error", result_count: 0,
        detail: String(error && error.message ? error.message : "Bing scoped search failed").slice(0, 160)
      });
    }
  }

  // If Bing ignores the site: operator, retry with neutral destination context.
  // The user's original query is preserved regardless of writing system.
  if (allowFallback !== false && facebookGroupSearch && directResults.length === 0) {
    const broadQuery = [relevanceQuery, "Facebook groups"]
      .filter(Boolean).join(" ").slice(0, 480);
    try {
      const broadResults = await fetchFallbackSearchPage("bing", broadQuery);
      let acceptedGroups = 0;
      let acceptedDirectories = 0;
      for (const item of broadResults) {
        const sourceUrl = String(item.url || "").trim();
        const canonical = allowedDestinationUrl(sourceUrl, platform, targetType);
        if (canonical && topicMatch(item.title, item.snippet) && !directSeen.has(canonical)) {
          directSeen.add(canonical);
          directResults.push({ title: String(item.title || canonical).slice(0, 240), url: canonical, snippet: String(item.snippet || "").slice(0, 600) });
          acceptedGroups++;
        } else if (!canonical && topicMatch(item.title, item.snippet)) {
          const safeUrl = safePublicDirectoryUrl(sourceUrl);
          if (safeUrl && !sourceSeen.has(safeUrl) && !isUnsafeDirectoryCandidate(safeUrl, item.title, item.snippet)) {
            sourceSeen.add(safeUrl);
            sourcePages.push({ url: safeUrl, title: String(item.title || safeUrl).slice(0, 240), description: String(item.snippet || "").slice(0, 600) ,
          topic_evidence_from_index: true
        });
            acceptedDirectories++;
          }
        }
        if (directResults.length >= limit) break;
      }
      if (Array.isArray(diagnostics)) diagnostics.push({
        provider: "Bing natural-language fallback", status: "ok",
        result_count: broadResults.length, accepted_count: acceptedGroups,
        directory_count: acceptedDirectories, query: broadQuery,
        samples: broadResults.slice(0, 5).map(function (item) {
          return { title: String(item.title || "").slice(0, 180), url: String(item.url || "").slice(0, 300), snippet: String(item.snippet || "").slice(0, 240) };
        })
      });
    } catch (error) {
      if (Array.isArray(diagnostics)) diagnostics.push({
        provider: "Bing natural-language fallback", status: "error", result_count: 0,
        detail: String(error && error.message ? error.message : "Bing fallback failed").slice(0, 160)
      });
    }
  }

  // Keep the Facebook group search budget bounded, but still inspect one
  // high-ranking directory result. Bing often indexes a directory page rather
  // than the Facebook group URL itself, so returning here loses valid groups.

  if (allowFallback !== false && directResults.length < limit && platform !== "other" && isPlatformScopedQuery(query)) {
    const nicheResults = await fetchNicheDirectoryResults(relevanceQuery, platform, targetType, limit - directResults.length, diagnostics, minimumSimilarityPercent);
    for (const item of nicheResults) {
      if (directSeen.has(item.url)) continue;
      directSeen.add(item.url);
      directResults.push(item);
      if (directResults.length >= limit) break;
    }
  }

  if (directResults.length >= limit || platform === "other") {
    return directResults.slice(0, limit);
  }

  // Use one free, keyless HTML search fallback for Facebook Groups when
  // Purili and Bing have no relevant destination. Try it only once per request,
  // even when broader destination-context passes run, to keep latency bounded.
  const duckDuckGoAlreadyTried = Array.isArray(diagnostics) &&
    diagnostics.some(function (attempt) { return /duckduckgo/i.test(attempt.provider); });
  if (platform === "facebook" && targetType === "group" &&
      directResults.length === 0 && !duckDuckGoAlreadyTried) {
    try {
      const duckDuckGoResults = await fetchFallbackSearchPage("duckduckgo", query);
      if (Array.isArray(diagnostics)) diagnostics.push({
        provider: "DuckDuckGo", status: "ok", result_count: duckDuckGoResults.length,
        samples: duckDuckGoResults.slice(0, 5).map(function (item) {
          return {
            title: String(item.title || "").slice(0, 180),
            url: String(item.url || "").slice(0, 300),
            snippet: String(item.snippet || "").slice(0, 240)
          };
        })
      });
      for (const item of duckDuckGoResults) {
        const sourceUrl = String(item.url || "").trim();
        const canonical = allowedDestinationUrl(sourceUrl, platform, targetType);
        const hasTopicEvidence = topicMatches(
          relevanceQuery, String(item.title || "") + " " + sourceUrl, item.snippet, minimumSimilarityPercent
        );
        if (canonical && hasTopicEvidence && !directSeen.has(canonical)) {
          directSeen.add(canonical);
          directResults.push({
            title: String(item.title || canonical).slice(0, 240),
            url: canonical,
            snippet: String(item.snippet || "").slice(0, 600)
          });
        } else if (!canonical && hasTopicEvidence) {
          const safeUrl = safePublicDirectoryUrl(sourceUrl);
          if (safeUrl && !sourceSeen.has(safeUrl)) {
            sourceSeen.add(safeUrl);
            sourcePages.push({
              url: safeUrl,
              title: String(item.title || safeUrl).slice(0, 240),
              description: String(item.snippet || "").slice(0, 600)
            ,
          topic_evidence_from_index: true
        });
          }
        }
        if (directResults.length >= limit) break;
      }
    } catch (error) {
      if (Array.isArray(diagnostics)) diagnostics.push({
        provider: "DuckDuckGo", status: "error", result_count: 0,
        detail: String(error && error.message ? error.message : "DuckDuckGo search failed").slice(0, 160)
      });
    }
  }

  // Social profiles and groups are often linked from indexed directories and
  // creator roundups rather than indexed as standalone pages. Read those
  // already-indexed pages and extract only canonical links on the requested platform.
  const contextLimit = Math.min(2, Math.max(1, Math.ceil(limit / 100)));
  const rankedSourcePages = rankDirectorySources(sourcePages, relevanceQuery, platform, targetType, minimumSimilarityPercent);
  const sourceBatch = rankedSourcePages.slice(0, contextLimit);
  const htmlPages = await Promise.all(sourceBatch.map(async function (source) {
    return { source, html: await fetchPublicDirectoryHtml(source.url) };
  }));

  if (Array.isArray(diagnostics) && sourceBatch.length) diagnostics.push({
    provider: "Purili directory pages", status: "ok",
    result_count: htmlPages.filter(function (entry) { return !!entry.html; }).length,
    samples: htmlPages.map(function (entry) {
      return { title: entry.source.title, url: entry.source.url, html_chars: entry.html.length, destination_links: extractDestinationLinks(entry.html).length };
    }).slice(0, 5)
  });
  for (const entry of htmlPages) {
    let candidates = [];
    if (entry.html) {
      candidates = extractRelevantDestinationLinks(
        entry.html, entry.source.url, relevanceQuery,
        entry.source.topic_evidence_from_index === true && platform === "facebook" && targetType === "group", minimumSimilarityPercent
      );
    }

    // Some indexed directories expose links only in extracted text. Inspect
    // that text only when no individually relevant link was found in HTML.
    if (!candidates.length) {
      const context = await fetchPuriliContext(entry.source.url);
      if (context) {
        const contextText = [
          context.content || "",
          context.summary || "",
          ...(Array.isArray(context.passages) ? context.passages : [])
        ].join("\n");
        candidates = extractRelevantDestinationLinks(
          contextText, entry.source.url, relevanceQuery,
          entry.source.topic_evidence_from_index === true && platform === "facebook" && targetType === "group", minimumSimilarityPercent
        );
      }
    }

    for (const candidate of candidates) {
      const rawUrl = typeof candidate === "string" ? candidate : candidate.url;
      const canonical = allowedDestinationUrl(rawUrl, platform, targetType);
      if (!canonical || directSeen.has(canonical)) continue;
      directSeen.add(canonical);
      directResults.push({
        title: (candidate && candidate.title) || (entry.source.title + " — " + new URL(canonical).pathname.replace(/\/+$/, "")),
        url: canonical,
        snippet: (candidate && candidate.snippet) || entry.source.description || ("Found on indexed page: " + entry.source.title),
        audience_count: candidate && candidate.audience_count !== undefined ? candidate.audience_count : null,
        _topic_verified_by_directory: candidate && candidate.topic_verified_by_index === true
      });
      if (directResults.length >= limit) return directResults.slice(0, limit);
    }
  }
  // Keep scoped Facebook-group searches bounded: after Purili, Bing and the
  // single DuckDuckGo probe, skip the broad Google/Jina/SearXNG directory fan-out.
  // The targeted Reddit and Facebook public-search fallbacks below still run
  // when those indexed sources produce no usable group links.
  const scopedFacebookGroupQuery =
    platform === "facebook" && targetType === "group" && isPlatformScopedQuery(query);
  const googleFallbackAlreadyTried = Array.isArray(diagnostics) &&
    diagnostics.some(function (attempt) { return /^google$/i.test(attempt.provider); });
  if (allowFallback !== false && directResults.length < limit &&
      (!scopedFacebookGroupQuery || directResults.length === 0 || !googleFallbackAlreadyTried)) {
    // Public search engines often return directory/article pages rather than
    // the social destination URL itself. Inspect a small number of relevant
    // pages and extract only links matching the requested network and type.
    const providerCandidates = scopedFacebookGroupQuery && directResults.length > 0
      ? ["google"]
      : scopedFacebookGroupQuery
        ? ["duckduckgo", "google", "jina-google", "searxng"]
        : (isPlatformScopedQuery(query)
          ? ["duckduckgo", "google", "jina-google", "jina-brave", "searxng"]
          : ["duckduckgo", "bing", "google", "jina-google", "jina-brave", "searxng"]);
    // Facebook group searches make one bounded attempt per provider per API
    // request. diagnostics is shared by every query pass, so the same provider
    // is not fanned out repeatedly when spelling/location variants are tried.
    const providers = providerCandidates.filter(function (provider) {
      return !expensiveProviderAlreadyTried(provider);
    });
    const fallbackDirectoryPages = [];
    const fallbackDirectorySeen = new Set();
    for (const provider of providers) {
      let pageResults = [];
      try {
        pageResults = await fetchFallbackSearchPage(provider, query);
        if (Array.isArray(diagnostics)) diagnostics.push({
          provider: provider, status: "ok", result_count: pageResults.length,
          samples: pageResults.slice(0, 5).map(function (item) {
            return { title: String(item.title || "").slice(0, 180), url: String(item.url || "").slice(0, 300), snippet: String(item.snippet || "").slice(0, 240) };
          })
        });
      } catch (error) {
        if (Array.isArray(diagnostics)) diagnostics.push({
          provider: provider, status: "error", result_count: 0,
          detail: String(error && error.message ? error.message : "Search request failed").slice(0, 160)
        });
        continue;
      }

      for (const item of pageResults) {
        const canonical = allowedDestinationUrl(item.url, platform, targetType);
        if (canonical && topicMatch(item.title, item.snippet) && !directSeen.has(canonical)) {
          directSeen.add(canonical);
          directResults.push({ title: String(item.title || canonical).slice(0, 240), url: canonical, snippet: String(item.snippet || "").slice(0, 600) });
        } else if (!canonical && topicMatch(item.title, item.snippet) && fallbackDirectoryPages.length < 8) {
          const sourceUrl = safePublicDirectoryUrl(item.url);
          if (sourceUrl && !fallbackDirectorySeen.has(sourceUrl)) {
            fallbackDirectorySeen.add(sourceUrl);
            fallbackDirectoryPages.push({
              url: sourceUrl,
              title: String(item.title || sourceUrl).slice(0, 240),
              description: String(item.snippet || "").slice(0, 600)
            });
          }
        }
      }
      if (directResults.length >= limit) break;
    }

    // Fetch the strongest matching directory pages concurrently; never add
    // the directory itself as a destination, only its validated social links.
    const directoryLimit = Math.min(2, Math.max(1, Math.ceil(limit / 100)));
    const rankedFallbackPages = rankDirectorySources(fallbackDirectoryPages, relevanceQuery, platform, targetType, minimumSimilarityPercent);
    const directoryHtml = await Promise.all(rankedFallbackPages.slice(0, directoryLimit).map(async function (source) {
      return { source, html: await fetchPublicDirectoryHtml(source.url) };
    }));
    if (Array.isArray(diagnostics) && fallbackDirectoryPages.length) diagnostics.push({
      provider: "Web directory pages", status: "ok",
      result_count: directoryHtml.filter(function (entry) { return !!entry.html; }).length,
      samples: directoryHtml.map(function (entry) {
        return { title: entry.source.title, url: entry.source.url, html_chars: entry.html.length, destination_links: extractDestinationLinks(entry.html).length };
      }).slice(0, 5)
    });
    for (const entry of directoryHtml) {
      if (!entry.html) continue;
      const candidates = extractRelevantDestinationLinks(entry.html, entry.source.url, relevanceQuery, undefined, minimumSimilarityPercent);
      for (const candidate of candidates) {
        const rawUrl = typeof candidate === "string" ? candidate : candidate.url;
        const canonical = allowedDestinationUrl(rawUrl, platform, targetType);
        if (!canonical || directSeen.has(canonical)) continue;
        directSeen.add(canonical);
        directResults.push({
          title: (candidate && candidate.title) || (entry.source.title + " — " + new URL(canonical).pathname.replace(/\/+$/, "")),
          url: canonical,
          snippet: (candidate && candidate.snippet) || entry.source.description || ("Found on public directory: " + entry.source.title),
          audience_count: candidate && candidate.audience_count !== undefined ? candidate.audience_count : null
        });
        if (directResults.length >= limit) break;
      }
      if (directResults.length >= limit) break;
    }
  }
  if (allowFallback !== false && directResults.length < limit && platform === "facebook" && targetType === "group" &&
      !expensiveProviderAlreadyTried("Reddit") && (!scopedFacebookGroupQuery || directResults.length === 0)) {
    const redditResults = await fetchRedditDestinationResults(relevanceQuery, platform, targetType, limit - directResults.length, diagnostics, minimumSimilarityPercent);
    for (const item of redditResults) {
      if (directSeen.has(item.url)) continue;
      directSeen.add(item.url);
      directResults.push(item);
      if (directResults.length >= limit) break;
    }
  }
  if (allowFallback !== false && directResults.length < limit && platform === "facebook" &&
      !expensiveProviderAlreadyTried("Facebook public search") &&
      (!scopedFacebookGroupQuery || directResults.length === 0)) {
    const facebookResults = await fetchFacebookPublicGroups(relevanceQuery, limit - directResults.length, diagnostics, minimumSimilarityPercent);
    for (const item of facebookResults) {
      if (directSeen.has(item.url)) continue;
      directSeen.add(item.url);
      directResults.push(item);
      if (directResults.length >= limit) break;
    }
  }
  return directResults.slice(0, limit);
}

function summarizeSearchSources(attempts) {
  const providers = new Map();
  for (const attempt of (Array.isArray(attempts) ? attempts : [])) {
    const current = providers.get(attempt.provider) || { provider: attempt.provider, successful_calls: 0, failed_calls: 0, unconfigured: false, raw_results: 0, accepted_results: 0, verified_results_known: false, last_error: "", samples: [] };
    if (attempt.status === "ok") {
      current.successful_calls += 1;
      current.raw_results += Number(attempt.result_count || 0);
      if (Object.prototype.hasOwnProperty.call(attempt, "accepted_count")) {
        current.verified_results_known = true;
        current.accepted_results += Number(attempt.accepted_count || 0);
      }
      if (Array.isArray(attempt.samples)) current.samples = current.samples.concat(attempt.samples).slice(0, 8);
    } else if (attempt.status === "unconfigured") {
      current.unconfigured = true;
      current.last_error = String(attempt.detail || "Provider is not configured").slice(0, 240);
    } else {
      current.failed_calls += 1;
      current.last_error = String(attempt.detail || "Provider request failed").slice(0, 160);
    }
    providers.set(attempt.provider, current);
  }
  const summary = Array.from(providers.values());
  return {
    available_count: summary.filter(function (item) { return item.successful_calls > 0; }).length,
    failed_count: summary.filter(function (item) { return item.failed_calls > 0 && item.successful_calls === 0; }).length,
    unconfigured_count: summary.filter(function (item) { return item.unconfigured; }).length,
    providers: summary
  };
}

async function destinationSearchCacheKey(query, location, platform, targetType, similarityPercent) {
  const identity = JSON.stringify({ query, location, platform, targetType, similarityPercent });
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity));
  return Array.from(new Uint8Array(digest), function (byte) {
    return byte.toString(16).padStart(2, "0");
  }).join("");
}

function searchResultsCacheStub(env) {
  if (!env || !env.SCHEDULE_QUEUE ||
      typeof env.SCHEDULE_QUEUE.idFromName !== "function" ||
      typeof env.SCHEDULE_QUEUE.get !== "function") return null;
  try {
    const id = env.SCHEDULE_QUEUE.idFromName(SEARCH_RESULTS_CACHE_OBJECT_NAME);
    return env.SCHEDULE_QUEUE.get(id);
  } catch (_) {
    return null;
  }
}

async function readSearchResultsCache(env, key) {
  const stub = searchResultsCacheStub(env);
  if (!stub || typeof stub.fetch !== "function") return null;
  try {
    const response = await stub.fetch(new Request(
      "https://search-cache.internal/search-cache/" + key,
      { headers: { "X-Schedule-Owner": SEARCH_RESULTS_CACHE_OWNER_ID } }
    ));
    if (!response.ok) return null;
    const payload = await response.json();
    return payload && payload.entry && Array.isArray(payload.entry.results) ? payload.entry : null;
  } catch (_) {
    return null;
  }
}

async function writeSearchResultsCache(env, key, results, locationRelaxed) {
  const stub = searchResultsCacheStub(env);
  if (!stub || typeof stub.fetch !== "function" || !Array.isArray(results) || !results.length) return false;
  try {
    const response = await stub.fetch(new Request(
      "https://search-cache.internal/search-cache/" + key,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Schedule-Owner": SEARCH_RESULTS_CACHE_OWNER_ID
        },
        body: JSON.stringify({ results: results, location_relaxed: !!locationRelaxed })
      }
    ));
    return response.ok;
  } catch (_) {
    return false;
  }
}

const SCHEDULE_NETWORKS = new Set(["facebook", "instagram", "tiktok", "x", "linkedin", "youtube", "pinterest", "other"]);
function scheduleTargetUrl(network, type, value) {
  if (!SCHEDULE_NETWORKS.has(network)) return "";
  return network === "other" ? safePublicDirectoryUrl(value) : allowedDestinationUrl(value, network, type);
}

async function scheduleApi(request, env, url, origin) {
  const supplied = String(request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(supplied)) return responseJson({ error: "This browser has no valid schedule access token. Refresh the app to create one." }, 401, origin);
  if (!env || !env.SCHEDULE_QUEUE) return responseJson({ error: "Persistent schedule queue is not configured on this Worker." }, 503, origin);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(supplied));
  const ownerId = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const headers = new Headers(request.headers);
  headers.set("X-Schedule-Owner", ownerId);
  const body = ["GET", "HEAD"].includes(request.method) ? undefined : await request.arrayBuffer();
  const internalUrl = new URL(url.pathname + url.search, "https://schedule-queue.internal");
  const forwarded = new Request(internalUrl, { method: request.method, headers, body });
  const id = env.SCHEDULE_QUEUE.idFromName(ownerId);
  return env.SCHEDULE_QUEUE.get(id).fetch(forwarded);
}
async function publishScheduledJob(job, env) {
  const text = [job.title, job.body].filter(Boolean).join("\n\n").trim();
  if (!text) throw new Error("Post text is empty.");
  let endpoint, headers, payload;
  if (job.network === "x" && job.target_type === "profile") {
    if (!env.X_ACCESS_TOKEN) throw new Error("X publishing is not connected. Configure X_ACCESS_TOKEN with an OAuth 2.0 user access token that has tweet.write permission.");
    endpoint = "https://api.x.com/2/tweets";
    headers = { Authorization: "Bearer " + env.X_ACCESS_TOKEN, "Content-Type": "application/json" };
    payload = { text };
  } else if (job.network === "linkedin" && (job.target_type === "page" || job.target_type === "group")) {
    if (!env.LINKEDIN_ACCESS_TOKEN || !env.LINKEDIN_AUTHOR_URN) throw new Error("LinkedIn publishing is not connected. Configure LINKEDIN_ACCESS_TOKEN and LINKEDIN_AUTHOR_URN.");
    endpoint = "https://api.linkedin.com/rest/posts";
    headers = { Authorization: "Bearer " + env.LINKEDIN_ACCESS_TOKEN, "Content-Type": "application/json", "LinkedIn-Version": env.LINKEDIN_VERSION || "202601", "X-Restli-Protocol-Version": "2.0.0" };
    payload = { author: env.LINKEDIN_AUTHOR_URN, commentary: text, visibility: "PUBLIC", distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] }, lifecycleState: "PUBLISHED", isReshareDisabledByAuthor: false };
  } else if (job.network === "facebook" && job.target_type === "page") {
    if (!env.FACEBOOK_PAGE_ACCESS_TOKEN || !env.FACEBOOK_PAGE_ID) throw new Error("Facebook Page publishing is not connected. Configure FACEBOOK_PAGE_ACCESS_TOKEN and FACEBOOK_PAGE_ID.");
    endpoint = "https://graph.facebook.com/v23.0/" + encodeURIComponent(env.FACEBOOK_PAGE_ID) + "/feed";
    headers = { "Content-Type": "application/json" };
    payload = { message: text, access_token: env.FACEBOOK_PAGE_ACCESS_TOKEN };
  } else if (job.network === "facebook" && job.target_type === "group") {
    throw new Error("Facebook Group auto-publishing is not supported by Meta's public Groups API.");
  } else {
    throw new Error("Automatic publishing is not implemented for " + job.network + " " + job.target_type + ".");
  }
  const response = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(payload), signal: AbortSignal.timeout(20000) });
  const raw = await response.text();
  let result = {};
  try { result = raw ? JSON.parse(raw) : {}; } catch (_) {}
  if (!response.ok) {
    const detail = result.message || (result.error && result.error.message) || raw || ("HTTP " + response.status);
    throw new Error("Publishing API rejected the post (" + response.status + "): " + String(detail).slice(0, 500));
  }
  return { remote_id: result.id || result.post_id || response.headers.get("x-restli-id") || null, response_status: response.status };
}

export class ScheduleQueue {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.storage = ctx.storage;
  }

  async jobs() {
    const rows = await this.storage.list({ prefix: "job:", limit: 10000 });
    return Array.from(rows.entries());
  }

  async armNext() {
    const entries = await this.jobs();
    const next = entries.map(([, job]) => job)
      .filter((job) => job && job.status === "scheduled" && Number.isFinite(Date.parse(job.scheduled_at)))
      .sort((a, b) => Date.parse(a.scheduled_at) - Date.parse(b.scheduled_at))[0];
    if (next) await this.storage.setAlarm(Math.max(Date.now() + 100, Date.parse(next.scheduled_at)));
    else await this.storage.deleteAlarm();
  }

  // Jobs that became due while the bot secret was absent remain recoverable.
  // Once the secret is added, the next app refresh re-arms those jobs.

  async fetch(request) {
    const origin = request.headers.get("Origin") || "";
    const ownerId = String(request.headers.get("X-Schedule-Owner") || "");
    if (!/^[a-f0-9]{64}$/i.test(ownerId)) return responseJson({ error: "Invalid schedule owner." }, 401, origin);
    const boundOwner = await this.storage.get("owner");
    if (!boundOwner) await this.storage.put("owner", ownerId);
    else if (boundOwner !== ownerId) return responseJson({ error: "This schedule queue belongs to another browser." }, 403, origin);
    const url = new URL(request.url);
    const searchCacheMatch = url.pathname.match(/^\/search-cache\/([a-f0-9]{64})$/i);
    if (searchCacheMatch) {
      const cacheKey = "search-results:" + searchCacheMatch[1].toLowerCase();
      if (request.method === "GET") {
        const entry = await this.storage.get(cacheKey);
        if (!entry || !Number.isFinite(Number(entry.expires_at)) || Number(entry.expires_at) <= Date.now()) {
          if (entry) await this.storage.delete(cacheKey);
          return responseJson({ error: "Cached search results are unavailable." }, 404, origin);
        }
        return responseJson({ entry: entry }, 200, origin);
      }
      if (request.method === "POST") {
        let payload;
        try { payload = await request.json(); } catch (_) {
          return responseJson({ error: "Invalid search cache payload." }, 400, origin);
        }
        if (!payload || !Array.isArray(payload.results) || !payload.results.length || payload.results.length > 300) {
          return responseJson({ error: "Search cache requires 1 to 300 verified results." }, 400, origin);
        }
        const results = payload.results.map(function (item) {
          const safeUrl = item && allowedDestinationUrl(item.url, "facebook", "group");
          return safeUrl ? Object.assign({}, item, { url: safeUrl }) : null;
        }).filter(Boolean);
        if (!results.length) return responseJson({ error: "Search cache contains no valid Facebook Groups." }, 400, origin);
        const cachedAt = Date.now();
        const entry = {
          results: results,
          cached_at: cachedAt,
          expires_at: cachedAt + SEARCH_RESULTS_CACHE_TTL_MS,
          location_relaxed: payload.location_relaxed === true
        };
        await this.storage.put(cacheKey, entry);
        return responseJson({ stored: true, stored_count: results.length }, 201, origin);
      }
      return responseJson({ error: "Method not allowed." }, 405, origin);
    }

    if (request.method === "GET") {
      const schedules = (await this.jobs()).map(([, job]) => job)
        .filter((job) => job && job.owner_id === ownerId)
        .sort((a, b) => Date.parse(a.scheduled_at) - Date.parse(b.scheduled_at))
        .slice(0, 200);
      return responseJson({
        schedules,
        scheduler_ready: true
      }, 200, origin);
    }

    if (request.method === "POST") {
      let payload;
      try { payload = await request.json(); } catch (_) { return responseJson({ error: "Invalid JSON body." }, 400, origin); }
      const title = String(payload.title || "").trim().slice(0, 160);
      const body = String(payload.body || "").trim().slice(0, 10000);
      const network = String(payload.network || "").toLowerCase();
      const targetUrl = String(payload.target_url || "").trim().slice(0, 1000);
      let target;
      try { target = new URL(targetUrl); } catch (_) { target = null; }
      const when = String(payload.scheduled_at || "");
      const parsed = new Date(when);
      if ((!title && !body) || !when || Number.isNaN(parsed.getTime()) || !/(Z|[+-]\d\d:\d\d)$/i.test(when) || parsed.getTime() <= Date.now()) {
        return responseJson({ error: "Provide post text and a future timezone-aware scheduled_at." }, 400, origin);
      }
      const targetType = String(payload.target_type || "other").toLowerCase();
      const acceptedTargetUrl = scheduleTargetUrl(network, targetType, target && target.href);
      if (!acceptedTargetUrl) return responseJson({ error: network === "telegram" ? "Telegram scheduling is disabled. Choose a non-Telegram destination." : "Choose a supported social platform and matching public HTTPS URL." }, 422, origin);
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
      const job = { id, title, body, network, target_type: targetType, target_url: acceptedTargetUrl, scheduled_at: parsed.toISOString(), status: "scheduled", created_at: now, owner_id: ownerId, due_at: null, last_error: null, attempts: 0, claimed_at: null, triggered_at: null, delivery_note: null };
      await this.storage.put("job:" + id, job);
      await this.armNext();
      return responseJson({
        ok: true,
        id,
        status: "scheduled",
        scheduled_at: job.scheduled_at,
        scheduler_ready: true
      }, 201, origin);
    }

    if (request.method === "DELETE") {
      const id = url.pathname.split("/").pop();
      if (!/^[0-9a-f-]{36}$/i.test(id)) return responseJson({ error: "Invalid schedule id." }, 400, origin);
      const key = "job:" + id;
      const job = await this.storage.get(key);
      const deleted = !!job && job.owner_id === ownerId && job.status === "scheduled";
      if (deleted) {
        job.status = "cancelled";
        job.cancelled_at = new Date().toISOString();
        await this.storage.put(key, job);
        await this.armNext();
      }
      return responseJson({ ok: true, deleted }, 200, origin);
    }
    return responseJson({ error: "Method not allowed." }, 405, origin);
  }

  async alarm() {
    const nowMs = Date.now(), now = new Date(nowMs).toISOString();
    try {
      let entries = await this.jobs();
      for (const [key, job] of entries) if (job && job.status === "publishing") {
        job.status = "scheduled"; job.claimed_at = null; job.scheduled_at = now;
        job.last_error = "Recovered a legacy publishing attempt; this scheduler only triggers jobs and does not publish to social networks.";
        await this.storage.put(key, job);
      }
      entries = await this.jobs();
      const due = entries.filter(([, job]) => job && job.status === "scheduled" && Date.parse(job.scheduled_at) <= nowMs)
        .sort((a, b) => Date.parse(a[1].scheduled_at) - Date.parse(b[1].scheduled_at)).slice(0, 25);
      for (const [key, job] of due) {
        job.status = "publishing"; job.claimed_at = now; job.due_at = now; job.triggered_at = now;
        job.attempts = Number(job.attempts || 0) + 1; job.last_error = null; job.last_event = "publishing_started";
        await this.storage.put(key, job);
        try {
          const delivery = await publishScheduledJob(job, this.env || {});
          job.status = "published"; job.published_at = new Date().toISOString(); job.remote_id = delivery.remote_id;
          job.delivery_note = "Published automatically by the connected " + job.network + " account.";
          job.last_event = "published"; job.last_error = null;
        } catch (error) {
          job.status = "failed"; job.failed_at = new Date().toISOString();
          job.last_error = String(error && error.message ? error.message : "Publishing failed").slice(0, 700);
          job.delivery_note = "Automatic publishing failed. Check the API credentials and error, then schedule again.";
          job.last_event = "publishing_failed";
        }
        job.claimed_at = null;
        await this.storage.put(key, job);
      }
    } finally { await this.armNext(); }
  }

}


function facebookPostUrlForTarget(value, target) {
  let parsed;
  try { parsed = new URL(unwrapSearchUrl(value)); } catch (_) { return ""; }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  if (parsed.protocol !== "https:" || (host !== "facebook.com" && !host.endsWith(".facebook.com"))) return "";
  const path = parsed.pathname;
  const targetUrl = new URL(target.url);
  if (target.type === "group") {
    const group = targetUrl.pathname.match(/^\/groups\/([^/]+)/i);
    if (!group) return "";
    const groupId = group[1].toLowerCase();
    const post = path.match(/^\/groups\/([^/]+)\/(?:posts|permalink|photo|photos|videos|reels)\/([^/]+)/i);
    const legacyPermalink = /^\/(?:permalink|photo|story)\.php$/i.test(path) &&
      !!(parsed.searchParams.get("story_fbid") || parsed.searchParams.get("fbid")) &&
      [parsed.searchParams.get("id"), parsed.searchParams.get("owner_id")].some(function (id) {
        return String(id || "").toLowerCase() === groupId;
      });
    if (!legacyPermalink && (!post || post[1].toLowerCase() !== groupId)) return "";
  } else {
    const isExplicitPost = /(?:^|\/)(?:posts|permalink|photos|videos|reels|story)\/[^/]+\/?$/i.test(path) ||
      /^\/(?:permalink|photo|story)\.php$/i.test(path);
    if (!isExplicitPost) return "";
    const base = targetUrl.pathname.replace(/\/+$/, "");
    const baseParts = base.split("/").filter(Boolean);
    const identitySlug = baseParts.filter(function (part) {
      return !["pages", "people"].includes(part.toLowerCase()) && !/^\d+$/.test(part) && !/^(?:profile|profile\.php)$/i.test(part);
    }).pop() || "";
    const targetId = targetUrl.searchParams.get("id") ||
      (baseParts.length && /^\d+$/.test(baseParts[baseParts.length - 1]) ? baseParts[baseParts.length - 1] : "");
    const postParts = path.split("/").filter(Boolean);
    const postIdentityMatch = !!(identitySlug && postParts[0] && postParts[0].toLowerCase() === identitySlug.toLowerCase());
    const basePathMatch = !!(base && path.toLowerCase().indexOf(base.toLowerCase() + "/") === 0);
    const queryIdentityMatch = !!(targetId &&
      (parsed.searchParams.get("id") === targetId || parsed.searchParams.get("owner_id") === targetId));
    if (!basePathMatch && !postIdentityMatch && !queryIdentityMatch) return "";
  }
  if (/^\/(?:login|checkpoint|privacy|help|watch)(?:\/|$)/i.test(path)) return "";
  parsed.hash = "";
  return parsed.href;
}

function postQueryMatches(query, title, snippet, matchPercent, minimumSimilarityPercent) {
  const terms = topicTerms(query);
  if (!terms.length) return false;
  const haystack = (String(title || "") + " " + String(snippet || "")).toLowerCase().replace(/\s+/g, " ");
  const percent = Number.isFinite(Number(matchPercent)) ? Math.max(1, Math.min(100, Number(matchPercent))) : 20;
  const requiredMatches = Math.max(1, Math.ceil(terms.length * percent / 100));
  const matchedTerms = terms.filter(function (term) {
    return searchTermMatchesText(haystack, term, minimumSimilarityPercent);
  }).length;
  return matchedTerms >= requiredMatches;
}

function isFacebookLoginWallText(value) {
  const text = String(value || "").toLowerCase().replace(/\s+/g, " ").trim();
  if (!text) return false;
  return /log in to facebook to start sharing|log in or sign up for facebook|log into facebook|you must log in to continue|you’re not logged in|you are not logged in|see more on facebook|facebook helps you connect and share|connect with friends and the world around you|create an account or log into facebook/.test(text) ||
    (/^(facebook|log in|log in to facebook|facebook - log in or sign up)[.!\s]*$/.test(text));
}

function facebookPostSearchQueries(query, target) {
  const targetUrl = new URL(target.url);
  const parts = targetUrl.pathname.replace(/\/+$/, "").split("/").filter(Boolean);
  const numericId = targetUrl.searchParams.get("id") ||
    (parts.length && /^\d+$/.test(parts[parts.length - 1]) ? parts[parts.length - 1] : "");
  const name = String(target.name || "").replace(/["\\]/g, " ").replace(/\s+/g, " ").trim();
  const quotedKeyword = JSON.stringify(String(query || "").trim());
  const broadKeyword = facebookPostSearchKeyword(query);
  if (target.type === "group") {
    const group = targetUrl.pathname.match(/^\/groups\/([^/]+)/i);
    if (!group) return [];
    const groupId = group[1];
    return [
      "site:facebook.com/groups/" + groupId + "/posts " + quotedKeyword,
      "site:facebook.com/groups/" + groupId + " " + broadKeyword,
      "site:facebook.com/permalink.php " + JSON.stringify(groupId) + " " + broadKeyword
    ];
  }
  const identityParts = parts.filter(function (part) {
    return !["pages", "people"].includes(part.toLowerCase()) && !/^\d+$/.test(part) && !/^(?:profile|profile\.php)$/i.test(part);
  });
  const slug = identityParts[identityParts.length - 1] || "";
  const identity = name || slug || numericId || "Facebook";
  const pathQuery = slug ? "site:facebook.com/" + slug : "site:facebook.com";
  const identityQuery = numericId
    ? "site:facebook.com " + JSON.stringify(numericId) + " " + String(query || "").trim()
    : "site:facebook.com " + JSON.stringify(identity) + " " + String(query || "").trim();
  return [
    pathQuery + " " + broadKeyword + " (posts OR permalink OR photos OR videos)",
    identityQuery.replace(String(query || "").trim(), broadKeyword)
  ];
}

async function searchFacebookPostIndexes(query, attempts, env) {
  const providers = [];
  if (env && env.BRAVE_API_KEY) {
    providers.push({
      name: "Brave Search API",
      run: async function () { return fetchBraveSearch(query, 20, env.BRAVE_API_KEY); }
    });
  }
  providers.push(
    { name: "Purili", run: async function () {
      const payload = await fetchPuriliPage(query, 1);
      return (payload.results || []).map(function (item) {
        return { title: item.title, url: item.url, snippet: item.description || item.snippet || "" };
      });
    }},
    { name: "Bing", run: function () { return fetchFallbackSearchPage("bing", query); } },
    { name: "DuckDuckGo", run: function () { return fetchFallbackSearchPage("duckduckgo", query); } },
    { name: "Google via Jina", run: function () { return fetchFallbackSearchPage("jina-google", query); } },
    { name: "Brave via Jina", run: function () { return fetchFallbackSearchPage("jina-brave", query); } },
    { name: "SearXNG", run: function () { return fetchFallbackSearchPage("searxng", query); } }
  );

  const batches = await Promise.all(providers.map(async function (provider) {
    try {
      const raw = await provider.run();
      const results = (Array.isArray(raw) ? raw : []).map(function (item) {
        return {
          title: String(item && item.title || item && item.url || "").slice(0, 240),
          url: String(item && item.url || "").trim(),
          snippet: String(item && (item.snippet || item.description || item.content) || "").slice(0, 1200)
        };
      }).filter(function (item) { return !!item.url; });
      attempts.push({
        provider: provider.name, status: "ok", result_count: results.length,
        samples: results.slice(0, 5).map(function (item) {
          return { title: item.title, url: item.url, snippet: item.snippet.slice(0, 240) };
        })
      });
      return results;
    } catch (error) {
      attempts.push({
        provider: provider.name, status: "error", result_count: 0,
        detail: String(error && error.message ? error.message : "Search request failed").slice(0, 200)
      });
      return [];
    }
  }));
  return batches.flat();
}

function facebookProfileUrl(value) {
  const raw = decodeEntities(String(value || "")).trim();
  if (!raw) return "";
  let parsed;
  try { parsed = new URL(raw, "https://www.facebook.com"); } catch (_) { return ""; }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  if (parsed.protocol !== "https:" || (host !== "facebook.com" && !host.endsWith(".facebook.com"))) return "";
  if (/^\/(groups?|pages?|events?|watch|marketplace|reel|stories|posts?)(\/|$)/i.test(parsed.pathname)) return "";
  const profileUrl = allowedDestinationUrl(parsed.href, "facebook", "people");
  if (!profileUrl) return "";
  // Link to the author's profile itself, not the comment context or tracking query.
  // profile.php?id=... keeps its required numeric id through allowedDestinationUrl().
  return new URL(profileUrl).href;
}

function facebookPostMessageBlocks(source) {
  const results = [];
  const openTag = /<(div|article)\b([^>]*)>/gi;
  let match;
  while ((match = openTag.exec(source)) !== null && results.length < 12) {
    const tag = match[1].toLowerCase();
    const attrs = match[2] || "";
    const isMessage = /\bdata-ad-preview\s*=\s*["']message["']/i.test(attrs) ||
      /\bdata-ad-comet-preview\s*=\s*["']message["']/i.test(attrs) ||
      /\bdata-testid\s*=\s*["']post_message["']/i.test(attrs);
    if (!isMessage) continue;
    const tokens = new RegExp("<\\/?" + tag + "\\b[^>]*>", "gi");
    tokens.lastIndex = openTag.lastIndex;
    let depth = 1, closeStart = -1, tokenMatch;
    while ((tokenMatch = tokens.exec(source)) !== null) {
      if (/^<\//.test(tokenMatch[0])) depth--;
      else if (!/\/\s*>$/.test(tokenMatch[0])) depth++;
      if (depth === 0) { closeStart = tokenMatch.index; break; }
    }
    if (closeStart < 0) continue;
    const text = stripMarkup(source.slice(openTag.lastIndex, closeStart))
      .replace(/\b(?:See more|See less)\b/gi, " ")
      .replace(/\s+/g, " ").trim();
    if (text.length >= 20) results.push(text.slice(0, 20000));
  }
  return results;
}

function facebookStructuredPostMessages(source) {
  const candidates = [];
  const add = function (value) {
    const text = stripMarkup(value).replace(/\b(?:See more|See less)\b/gi, " ").replace(/\s+/g, " ").trim();
    if (text.length >= 20 && !isFacebookLoginWallText(text)) candidates.push(text.slice(0, 20000));
  };
  const visit = function (value, depth) {
    if (depth > 12 || value == null) return;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if ((trimmed.startsWith("{") || trimmed.startsWith("[")) && depth < 12) {
        try { visit(JSON.parse(trimmed), depth + 1); } catch (_) {}
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    if (typeof value !== "object") return;
    for (const [key, child] of Object.entries(value)) {
      if (/^(message|articleBody|storyBody|postText)$/i.test(key)) {
        if (typeof child === "string") add(child);
        else if (child && typeof child === "object") {
          if (typeof child.text === "string") add(child.text);
          if (typeof child.body === "string") add(child.body);
        }
      }
      visit(child, depth + 1);
    }
  };
  const scripts = Array.from(source.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)).slice(0, 60);
  for (const match of scripts) {
    const raw = match[1].trim();
    if (!raw || raw.length > 180000) continue;
    try { visit(JSON.parse(raw), 0); } catch (_) {}
  }
  return candidates;
}

function facebookStructuredPostAuthor(source) {
  const candidates = [];
  const seen = new Set();
  const visit = function (value, depth, relation) {
    if (!value || typeof value !== "object" || depth > 14) return;
    if (Array.isArray(value)) {
      for (const item of value.slice(0, 100)) visit(item, depth + 1, relation);
      return;
    }
    const type = String(value.__typename || value.type || "").toLowerCase();
    const name = String(value.name || value.display_name || value.short_name || "").trim();
    const id = String(value.id || value.user_id || "").trim();
    const rawUrl = String(value.url || value.profile_url || value.href || "").trim();
    if (name && (relation || /^(user|page|profile|actor)$/.test(type))) {
      let url = facebookProfileUrl(rawUrl);
      if (!url && /^\d{5,}$/.test(id)) {
        url = facebookProfileUrl("https://www.facebook.com/profile.php?id=" + encodeURIComponent(id));
      }
      if (url && !seen.has(url)) {
        seen.add(url);
        candidates.push({ name: name.slice(0, 240), url: url, priority: /^(actor|actors|author|owner)$/.test(relation) ? 2 : 1 });
      }
    }
    for (const [key, child] of Object.entries(value)) {
      const nextRelation = /^(actor|actors|author|owner|profile)$/i.test(key) ? key.toLowerCase() : relation;
      visit(child, depth + 1, nextRelation);
    }
  };
  const scripts = Array.from(String(source || "").matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)).slice(0, 80);
  for (const match of scripts) {
    const raw = match[1].trim();
    if (!raw || raw.length > 250000) continue;
    try { visit(JSON.parse(raw), 0, ""); } catch (_) {}
  }
  candidates.sort(function (a, b) { return b.priority - a.priority; });
  return candidates[0] || null;
}

function facebookPostMetadata(html, query) {
  const source = String(html || "");
  const meta = function (keys) {
    for (const tagMatch of source.matchAll(/<meta\b[^>]*>/gi)) {
      const tag = tagMatch[0];
      const key = String(getAttribute(tag, "property") || getAttribute(tag, "name") || "").toLowerCase();
      if (keys.indexOf(key) < 0) continue;
      const content = getAttribute(tag, "content");
      if (content) return stripMarkup(content).slice(0, 12000);
    }
    return "";
  };
  let author = meta(["author"]);
  let authorUrl = facebookProfileUrl(meta(["article:author"]));
  if (/^https?:\/\//i.test(author)) {
    authorUrl = authorUrl || facebookProfileUrl(author);
    author = "";
  }
  let excerpt = meta(["og:description", "description", "twitter:description"]);
  let publishedAt = meta(["article:published_time", "datepublished", "publish_date"]);
  let title = meta(["og:title", "twitter:title"]);
  const loginWall = isFacebookLoginWallText(excerpt) || isFacebookLoginWallText(title) ||
    /\/login(?:\/|\?|$)|\/checkpoint(?:\/|\?|$)/i.test(source.slice(0, 5000));
  if (isFacebookLoginWallText(excerpt)) excerpt = "";
  if (isFacebookLoginWallText(title) || /^facebook\s*[-|:]?\s*(log in|login|sign up)/i.test(title)) title = "";

  const fullTextCandidates = facebookPostMessageBlocks(source);
  const jsonLd = Array.from(source.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)).slice(0, 8);
  for (const match of jsonLd) {
    try {
      const parsed = JSON.parse(match[1]);
      const items = Array.isArray(parsed) ? parsed : [parsed];
      for (const item of items) {
        if (!item || typeof item !== "object") continue;
        if (typeof item.articleBody === "string") fullTextCandidates.push(stripMarkup(item.articleBody).slice(0, 20000));
        const person = item.author;
        if (person) {
          const personName = typeof person === "string" ? person : String(person.name || "");
          if (!author && personName && !/^https?:\/\//i.test(personName)) author = personName.slice(0, 240);
          const personUrl = typeof person === "object" ? (person.url || person.sameAs) : (/^https?:\/\//i.test(personName) ? personName : "");
          authorUrl = authorUrl || facebookProfileUrl(personUrl);
        }
        if (!publishedAt && item.datePublished) publishedAt = String(item.datePublished).slice(0, 80);
        if (!title && item.headline) title = String(item.headline).slice(0, 240);
      }
    } catch (_) {}
  }
  fullTextCandidates.push(...facebookStructuredPostMessages(source));

  // Facebook often omits article:author but embeds the post's actor in its
  // server-rendered JSON. Prefer that actor over group/page metadata so the
  // displayed writer is the person who actually published the post.
  const structuredAuthor = facebookStructuredPostAuthor(source);
  if (structuredAuthor) {
    author = structuredAuthor.name;
    authorUrl = structuredAuthor.url;
  }

  if (author) {
    const wanted = author.toLowerCase().replace(/\s+/g, " ").trim();
    for (const match of source.matchAll(/<a\b([^>]*)>([\s\S]{0,1200}?)<\/a\s*>/gi)) {
      const attrs = match[1] || "";
      const label = stripMarkup(match[2]).toLowerCase().replace(/\s+/g, " ").trim();
      const rel = getAttribute(attrs, "rel").toLowerCase().split(/\s+/);
      if (label !== wanted && !rel.includes("author")) continue;
      authorUrl = authorUrl || facebookProfileUrl(getAttribute(attrs, "href"));
      if (authorUrl) break;
    }
  }
  if (!author && authorUrl) {
    const authorLink = Array.from(source.matchAll(/<a\b([^>]*)>([\s\S]{0,1200}?)<\/a\s*>/gi)).find(function (match) {
      return facebookProfileUrl(getAttribute(match[1] || "", "href")) === authorUrl;
    });
    if (authorLink) author = stripMarkup(authorLink[2]).slice(0, 240);
  }

  const fullText = fullTextCandidates
    .map(function (candidate) { return stripMarkup(candidate).slice(0, 20000); })
    .filter(function (candidate) {
      return candidate.length >= 20 && !isFacebookLoginWallText(candidate) &&
        (!query || postQueryMatches(query, title, candidate, 20));
    })
    .sort(function (a, b) { return b.length - a.length; })[0] || "";
  // Prefer the structured post actor, but retain public author metadata/profile links
  // when the page exposes them without the embedded actor JSON.
  if (isFacebookLoginWallText(author)) author = "";
  return {
    author_name: author,
    author_url: authorUrl,
    post_text: fullText,
    post_excerpt: excerpt,
    post_text_complete: !!fullText,
    published_at: publishedAt,
    title: title,
    login_wall: loginWall
  };
}


function platformAuthorProfileUrl(value, platform, postUrl) {
  const raw = decodeEntities(String(value || "")).trim();
  if (!raw) return "";
  const bases = {
    instagram: "https://www.instagram.com/",
    tiktok: "https://www.tiktok.com/",
    telegram: "https://t.me/",
    x: "https://x.com/",
    linkedin: "https://www.linkedin.com/",
    youtube: "https://www.youtube.com/",
    pinterest: "https://www.pinterest.com/"
  };
  let parsed;
  try { parsed = new URL(raw, platform === "other" ? postUrl : (bases[platform] || "https://example.com")); } catch (_) { return ""; }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) return "";
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  const path = parsed.pathname.replace(/\/+$/, "") || "/";
  if (platform === "other") {
    let post;
    try { post = new URL(postUrl); } catch (_) { return ""; }
    const postHost = post.hostname.toLowerCase().replace(/^www\./, "");
    if (host !== postHost || path === "/" || path === post.pathname.replace(/\/+$/, "") ||
        /^\/(?:login|signin|signup|search|tag|category|help|privacy|terms)(?:\/|$)/i.test(path)) return "";
    parsed.search = "";
    parsed.hash = "";
    return parsed.href;
  }
  const domains = {
    instagram: ["instagram.com"], tiktok: ["tiktok.com"], telegram: ["t.me"],
    x: ["x.com", "twitter.com"], linkedin: ["linkedin.com"],
    youtube: ["youtube.com"], pinterest: ["pinterest.com"]
  };
  if (!(domains[platform] || []).some(function (domain) { return host === domain || host.endsWith("." + domain); })) return "";
  if (platform === "instagram" && (!/^\/[^/]+$/i.test(path) || /^\/(?:p|reel|tv|explore|stories|direct|accounts|about|developer)$/i.test(path))) return "";
  if (platform === "tiktok" && !/^\/@[^/]+$/i.test(path)) return "";
  if (platform === "telegram" && !/^\/[A-Za-z0-9_]{5,32}$/i.test(path)) return "";
  if (platform === "x" && (!/^\/[A-Za-z0-9_]{1,15}$/i.test(path) || /^\/(?:i|home|explore|search|settings|messages|notifications|compose|intent|share|hashtag)$/i.test(path))) return "";
  if (platform === "linkedin" && !/^\/(?:in|company|school)\/[^/]+$/i.test(path)) return "";
  if (platform === "youtube" && !/^\/(?:@[^/]+|channel\/[^/]+|c\/[^/]+|user\/[^/]+)$/i.test(path)) return "";
  if (platform === "pinterest" && (!/^\/[^/]+$/i.test(path) || /^\/(?:pin|ideas|_created|_saved)$/i.test(path))) return "";
  parsed.search = "";
  parsed.hash = "";
  return parsed.href;
}

function socialPostSearchQueries(query, target) {
  const targetUrl = new URL(target.url);
  const platform = target.platform;
  const scope = SEARCH_SCOPES[platform + ":" + target.type] || ("site:" + targetUrl.hostname);
  const parts = targetUrl.pathname.replace(/\/+$/, "").split("/").filter(Boolean);
  const identityPart = parts[parts.length - 1] || targetUrl.hostname;
  const identity = String(target.name || identityPart || targetUrl.hostname).replace(/["\\]/g, " ").replace(/\s+/g, " ").trim();
  const keyword = String(query || "").replace(/["\\]/g, " ").replace(/\s+/g, " ").trim();
  const quotedKeyword = JSON.stringify(keyword);
  const quotedIdentity = JSON.stringify(identity);
  let postScope = scope;
  if (platform === "x" && target.type === "community") postScope = "site:x.com";
  if (platform === "linkedin") postScope = "site:linkedin.com";
  if (platform === "pinterest") postScope = "site:pinterest.com/pin";
  if (platform === "youtube") postScope = "(site:youtube.com/watch OR site:youtube.com/shorts OR site:youtube.com/live OR site:youtu.be)";
  const queries = [
    (postScope + " " + quotedIdentity + " " + quotedKeyword + " (post OR posts OR status OR video OR reel OR shorts OR pin OR update)").trim(),
    (postScope + " " + quotedKeyword + " " + quotedIdentity).trim()
  ];
  if (identityPart && identityPart !== identity) {
    queries.push((postScope + " " + JSON.stringify(identityPart) + " " + quotedKeyword).trim());
  }
  return Array.from(new Set(queries.filter(Boolean)));
}

function socialPostUrlForTarget(value, target) {
  let parsed;
  try { parsed = new URL(unwrapSearchUrl(value)); } catch (_) { return ""; }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) return "";
  const host = parsed.hostname.toLowerCase().replace(/^www\./, "");
  const path = parsed.pathname;
  const platform = target.platform;
  const domainMap = {
    instagram: ["instagram.com"], tiktok: ["tiktok.com"], telegram: ["t.me"],
    x: ["x.com", "twitter.com"], linkedin: ["linkedin.com"],
    youtube: ["youtube.com", "youtu.be"], pinterest: ["pinterest.com"]
  };
  if (platform === "other") {
    let targetHost = "";
    try { targetHost = new URL(target.url).hostname.toLowerCase().replace(/^www\./, ""); } catch (_) { return ""; }
    if (host !== targetHost || path === "/" || path.replace(/\/+$/, "") === new URL(target.url).pathname.replace(/\/+$/, "")) return "";
    if (/\/(?:login|signin|signup|search|tag|category)(?:\/|$)/i.test(path)) return "";
  } else if (!(domainMap[platform] || []).some(function (domain) { return host === domain || host.endsWith("." + domain); })) {
    return "";
  }

  const targetParts = new URL(target.url).pathname.replace(/\/+$/, "").split("/").filter(Boolean);
  const targetSlug = targetParts[targetParts.length - 1] || "";
  if (platform === "instagram" && !/^\/(?:p|reel|tv)\/[^/]+\/?$/i.test(path)) return "";
  if (platform === "tiktok") {
    const match = path.match(/^\/@([^/]+)\/(?:video|photo)\/(\d+)\/?$/i);
    if (!match || target.type !== "profile" || match[1].toLowerCase() !== targetSlug.replace(/^@/, "").toLowerCase()) return "";
  }
  if (platform === "telegram") {
    const parts = path.split("/").filter(Boolean);
    const channel = parts[0] === "s" ? parts[1] : parts[0];
    const messageId = parts[0] === "s" ? parts[2] : parts[1];
    if (!channel || !/^\d+$/.test(messageId || "") || channel.toLowerCase() !== targetSlug.toLowerCase()) return "";
  }
  if (platform === "x") {
    const match = path.match(/^\/([^/]+)\/status\/(\d+)\/?$/i);
    if (!match) return "";
    if (target.type === "profile" && match[1].toLowerCase() !== targetSlug.toLowerCase()) return "";
  }
  if (platform === "linkedin" && !/^\/(?:posts\/[^/]+|feed\/update\/[^/]+|pulse\/[^/]+)\/?$/i.test(path)) return "";
  if (platform === "youtube") {
    const isShort = /^\/(?:shorts|live)\/[^/]+\/?$/i.test(path);
    const isWatch = /^\/watch\/?$/i.test(path) && !!parsed.searchParams.get("v");
    const isShortDomain = host === "youtu.be" && /^\/[^/]+\/?$/i.test(path);
    if (!isShort && !isWatch && !isShortDomain) return "";
  }
  if (platform === "pinterest" && !/^\/pin\/[^/]+\/?$/i.test(path)) return "";
  parsed.hash = "";
  if (platform !== "youtube" || host === "youtu.be") {
    const preserved = platform === "other" ? parsed.search : "";
    parsed.search = preserved;
  } else {
    const videoId = parsed.searchParams.get("v");
    parsed.search = videoId ? "?v=" + encodeURIComponent(videoId) : "";
  }
  return parsed.href;
}

function socialPostMetadata(html, query, platform, postUrl) {
  const source = String(html || "");
  const meta = function (keys) {
    for (const match of source.matchAll(/<meta\b[^>]*>/gi)) {
      const tag = match[0];
      const key = String(getAttribute(tag, "property") || getAttribute(tag, "name") || getAttribute(tag, "itemprop") || "").toLowerCase();
      if (keys.indexOf(key) < 0) continue;
      const content = getAttribute(tag, "content");
      if (content) return stripMarkup(content).slice(0, 12000);
    }
    return "";
  };
  let author = meta(["author", "parsely-author"]);
  const articleAuthor = meta(["article:author", "og:article:author"]);
  const twitterCreator = meta(["twitter:creator"]);
  const profileUsername = meta(["profile:username"]);
  let authorCandidateUrl = meta(["author:url", "parsely-author-url", "og:author:url"]);
  if (/^https?:\/\//i.test(author)) {
    authorCandidateUrl = authorCandidateUrl || author;
    author = "";
  }
  if (/^https?:\/\//i.test(articleAuthor) || (platform === "other" && /^\/(?!\/)/.test(articleAuthor))) {
    authorCandidateUrl = authorCandidateUrl || articleAuthor;
  } else if (!author && articleAuthor) {
    author = articleAuthor;
  }
  if (!authorCandidateUrl && profileUsername) {
    if (platform === "instagram") authorCandidateUrl = "https://www.instagram.com/" + profileUsername.replace(/^@/, "");
    else if (platform === "tiktok") authorCandidateUrl = "https://www.tiktok.com/@" + profileUsername.replace(/^@/, "");
    else if (platform === "x") authorCandidateUrl = "https://x.com/" + profileUsername.replace(/^@/, "");
    else if (platform === "telegram") authorCandidateUrl = "https://t.me/" + profileUsername.replace(/^@/, "");
    else if (platform === "pinterest") authorCandidateUrl = "https://www.pinterest.com/" + profileUsername.replace(/^@/, "");
  }
  if (!authorCandidateUrl && twitterCreator) {
    if (platform === "x") authorCandidateUrl = "https://x.com/" + twitterCreator.replace(/^@/, "");
    else if (platform === "tiktok") authorCandidateUrl = "https://www.tiktok.com/@" + twitterCreator.replace(/^@/, "");
  }
  if (authorCandidateUrl && !/^https?:\/\//i.test(authorCandidateUrl) && !(platform === "other" && /^\/(?!\/)/.test(authorCandidateUrl))) authorCandidateUrl = "";
  let authorUrl = platformAuthorProfileUrl(authorCandidateUrl, platform, postUrl);
  let excerpt = meta(["og:description", "description", "twitter:description"]);
  let title = meta(["og:title", "twitter:title", "headline"]);
  let publishedAt = meta(["article:published_time", "datepublished", "datecreated", "uploadDate"]);
  const loginWall = /(?:log in|log on|sign in|sign up|create an account|login required).{0,100}(?:facebook|instagram|tiktok|telegram|twitter|x\.com|linkedin|youtube|pinterest|view|continue)|(?:facebook|instagram|tiktok|telegram|twitter|linkedin|youtube|pinterest).{0,80}(?:log in|sign in|sign up|login required)/i.test((title + " " + excerpt).toLowerCase());
  if (loginWall) { excerpt = ""; title = ""; }

  const bodies = [];
  for (const match of Array.from(source.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)).slice(0, 10)) {
    try {
      const roots = JSON.parse(match[1]);
      const visit = function (value, depth) {
        if (depth > 10 || !value || typeof value !== "object") return;
        if (Array.isArray(value)) { value.slice(0, 30).forEach(function (item) { visit(item, depth + 1); }); return; }
        if (typeof value.articleBody === "string") bodies.push(stripMarkup(value.articleBody).slice(0, 20000));
        const person = value.author || value.creator;
        const persons = Array.isArray(person) ? person : (person ? [person] : []);
        for (const item of persons) {
          const name = typeof item === "string" ? item : String(item && (item.name || item.alternateName) || "");
          if (!author && name && !/^https?:\/\//i.test(name)) author = name.slice(0, 240);
          const url = typeof item === "object" && item ? (item.url || (Array.isArray(item.sameAs) ? item.sameAs[0] : item.sameAs || "")) : (/^https?:\/\//i.test(name) ? name : "");
          authorUrl = authorUrl || platformAuthorProfileUrl(url, platform, postUrl);
        }
        if (!publishedAt && value.datePublished) publishedAt = String(value.datePublished).slice(0, 80);
        if (!title && value.headline) title = String(value.headline).slice(0, 240);
        for (const child of Object.values(value)) visit(child, depth + 1);
      };
      visit(roots, 0);
    } catch (_) {}
  }
  if (platform === "x") {
    const match = new URL(postUrl).pathname.match(/^\/([^/]+)\/status\/\d+/i);
    if (match) {
      let handle = match[1];
      try { handle = decodeURIComponent(handle); } catch (_) {}
      authorUrl = authorUrl || platformAuthorProfileUrl("https://x.com/" + match[1], platform, postUrl);
      if (!author) author = "@" + handle;
    }
  }
  if (platform === "tiktok") {
    const match = new URL(postUrl).pathname.match(/^\/(@[^/]+)\/(?:video|photo)\/\d+/i);
    if (match) {
      let handle = match[1];
      try { handle = decodeURIComponent(handle); } catch (_) {}
      authorUrl = authorUrl || platformAuthorProfileUrl("https://www.tiktok.com/" + match[1], platform, postUrl);
      if (!author) author = handle;
    }
  }
  if (author) {
    const wanted = author.toLowerCase().replace(/\s+/g, " ").trim();
    for (const match of source.matchAll(/<a\b([^>]*)>([\s\S]{0,1200}?)<\/a\s*>/gi)) {
      const attrs = match[1] || "";
      const label = stripMarkup(match[2]).toLowerCase().replace(/\s+/g, " ").trim();
      const rel = getAttribute(attrs, "rel").toLowerCase().split(/\s+/);
      if (label !== wanted && !rel.includes("author")) continue;
      authorUrl = authorUrl || platformAuthorProfileUrl(getAttribute(attrs, "href"), platform, postUrl);
      if (authorUrl) break;
    }
  }
  if (!author && authorUrl) {
    const authorLink = Array.from(source.matchAll(/<a\b([^>]*)>([\s\S]{0,1200}?)<\/a\s*>/gi)).find(function (match) {
      return platformAuthorProfileUrl(getAttribute(match[1] || "", "href"), platform, postUrl) === authorUrl;
    });
    if (authorLink) author = stripMarkup(authorLink[2]).slice(0, 240);
  }
  const fullText = bodies.filter(function (value) {
    return value.length >= 20 && (!query || postQueryMatches(query, title, value, 20));
  }).sort(function (a, b) { return b.length - a.length; })[0] || "";
  return {
    author_name: author,
    author_url: authorUrl,
    post_text: fullText,
    post_excerpt: excerpt,
    post_text_complete: !!fullText,
    published_at: publishedAt,
    title: title,
    login_wall: loginWall
  };
}

function socialPostMatchesTarget(target, details) {
  const platform = target.platform;
  const authorUrl = platformAuthorProfileUrl(details && details.author_url, platform, target.url);
  if (!authorUrl) return true;
  if ((platform === "instagram" && target.type === "profile") ||
      (platform === "linkedin" && (target.type === "profile" || target.type === "page")) ||
      (platform === "youtube" && target.type === "channel") ||
      (platform === "pinterest" && (target.type === "profile" || target.type === "board"))) {
    const destinationUrl = platformAuthorProfileUrl(target.url, platform);
    if (!destinationUrl) return true;
    const identity = function (value) {
      const parsed = new URL(value);
      return parsed.hostname.toLowerCase().replace(/^www\./, "") + parsed.pathname.replace(/\/+$/, "").toLowerCase();
    };
    if (platform === "pinterest" && target.type === "board") {
      const author = new URL(authorUrl).pathname.split("/").filter(Boolean)[0] || "";
      const owner = new URL(target.url).pathname.split("/").filter(Boolean)[0] || "";
      return author.toLowerCase() === owner.toLowerCase();
    }
    if (platform === "linkedin" && target.type === "page") {
      return identity(authorUrl) === identity(destinationUrl);
    }
    return identity(authorUrl) === identity(destinationUrl);
  }
  return true;
}

async function discoverSocialPosts(query, target, requestedLimit, matchPercent, minimumSimilarityPercent, env) {
  let targetUrl;
  try { targetUrl = new URL(target.url); } catch (_) { throw new Error("The selected social destination URL is invalid."); }
  if (targetUrl.protocol !== "https:" || !allowedDestinationUrl(target.url, target.platform, target.type)) {
    throw new Error("The selected URL is not a valid public destination for this platform.");
  }
  const searchQueries = socialPostSearchQueries(query, target);
  if (!searchQueries.length) throw new Error("No public post search query could be built for this destination.");
  const attempts = [];
  const candidates = [];
  const candidateSeen = new Set();
  const requiredWordMatches = Math.max(1, Math.ceil(topicTerms(query).length * matchPercent / 100));
  const diagnostics = { raw_index_results: 0, social_post_urls: 0, wrong_destination_or_not_post: 0, phrase_mismatch: 0, duplicate_urls: 0, match_percent: matchPercent, minimum_word_matches: requiredWordMatches };
  const queryBatches = await Promise.all(searchQueries.map(function (scopedSearch) {
    return searchFacebookPostIndexes(scopedSearch, attempts, env);
  }));
  for (const found of queryBatches) {
    for (const item of found) {
      diagnostics.raw_index_results++;
      const canonical = socialPostUrlForTarget(item.url, target);
      if (!canonical) { diagnostics.wrong_destination_or_not_post++; continue; }
      diagnostics.social_post_urls++;
      if (candidateSeen.has(canonical)) { diagnostics.duplicate_urls++; continue; }
      if (!postQueryMatches(query, item.title, item.snippet, matchPercent, minimumSimilarityPercent)) { diagnostics.phrase_mismatch++; continue; }
      candidateSeen.add(canonical);
      candidates.push(Object.assign({}, item, { url: canonical }));
    }
  }

  const metadataLimit = Math.min(18, requestedLimit, candidates.length);
  let hydratedPhraseMismatches = 0;
  const hydrated = await Promise.all(candidates.slice(0, Math.max(requestedLimit, metadataLimit)).map(async function (item, index) {
    let details = { author_name: "", author_url: "", post_text: "", post_excerpt: "", post_text_complete: false, published_at: "", title: "", login_wall: false };
    if (index < metadataLimit) {
      const html = await fetchPublicDirectoryHtml(item.url);
      if (html) details = socialPostMetadata(html, query, target.platform, item.url);
    }
    if (!socialPostMatchesTarget(target, details)) return null;
    const rawSnippet = String(item.snippet || "").slice(0, 1200);
    const snippet = details.login_wall ? "" : rawSnippet;
    const title = details.title || (details.login_wall ? "" : item.title) || (target.platform + " public post");
    if (details.post_text && !postQueryMatches(query, title, details.post_text, matchPercent, minimumSimilarityPercent)) {
      hydratedPhraseMismatches++;
      return null;
    }
    const excerpt = details.post_excerpt || snippet;
    const postText = details.post_text || excerpt || "";
    if (!details.post_text && excerpt && !postQueryMatches(query, title, excerpt, matchPercent, minimumSimilarityPercent)) {
      hydratedPhraseMismatches++;
      return null;
    }
    return {
      title: String(title).slice(0, 240),
      url: item.url,
      snippet: postText || excerpt,
      author_name: details.author_name || "",
      author_url: details.author_url || "",
      post_text: postText,
      post_excerpt: excerpt,
      post_text_complete: !!details.post_text_complete && !!postText,
      published_at: details.published_at || "",
      content_status: details.post_text
        ? "Complete post text extracted from the publicly accessible page."
        : details.login_wall
          ? "The platform returned a login page. The complete post text and writer details are not publicly available; open the post on the platform."
          : index < metadataLimit
            ? "The public page exposed only partial post metadata."
            : "The post page was not fetched in this search pass; its author and full text are not yet verified."
    };
  }));
  const results = hydrated.filter(Boolean).slice(0, requestedLimit);
  return {
    results: results, requested: requestedLimit, returned: results.length,
    query: query, platform: target.platform, type: target.type, target_url: target.url,
    source: "Public indexes (Purili, Bing, DuckDuckGo, Google/Brave via Jina, and SearXNG)",
    search_queries: searchQueries,
    candidate_count: candidates.length,
    metadata_fetched: metadataLimit,
    post_search_diagnostics: Object.assign(diagnostics, { indexed_candidates: candidates.length, accepted_posts: results.length, hydrated_phrase_mismatch: hydratedPhraseMismatches }),
    search_sources: summarizeSearchSources(attempts),
    note: "Public indexes cannot guarantee complete or chronological coverage. Author names and profile links are returned only when public metadata or a platform post URL identifies them reliably."
  };
}

async function discoverFacebookPosts(query, target, requestedLimit, matchPercent, minimumSimilarityPercent, env) {
  let targetUrl;
  try { targetUrl = new URL(target.url); } catch (_) { throw new Error("The selected Facebook destination URL is invalid."); }
  const host = targetUrl.hostname.toLowerCase().replace(/^www\./, "");
  if (targetUrl.protocol !== "https:" || (host !== "facebook.com" && !host.endsWith(".facebook.com"))) {
    throw new Error("Only public Facebook destination URLs are supported.");
  }
  if (!["group", "page", "people"].includes(target.type)) throw new Error("Unsupported Facebook destination type.");
  if (!allowedDestinationUrl(target.url, "facebook", target.type)) {
    throw new Error("The selected URL is not a valid public Facebook Group, Page, or personal profile.");
  }

  const searchQueries = facebookPostSearchQueries(query, target);
  const attempts = [];
  const candidates = [];
  const candidateSeen = new Set();
  const requiredWordMatches = Math.max(1, Math.ceil(topicTerms(query).length * matchPercent / 100));
  const diagnostics = { raw_index_results: 0, facebook_post_urls: 0, wrong_destination_or_not_post: 0, phrase_mismatch: 0, duplicate_urls: 0, match_percent: matchPercent, minimum_word_matches: requiredWordMatches };
  // Run target-specific query variants together instead of serial provider sweeps.
  const queryBatches = await Promise.all(searchQueries.map(function (scopedSearch) {
    return searchFacebookPostIndexes(scopedSearch, attempts, env);
  }));
  for (const found of queryBatches) {
    for (const item of found) {
      diagnostics.raw_index_results++;
      const canonical = facebookPostUrlForTarget(item.url, target);
      if (!canonical) { diagnostics.wrong_destination_or_not_post++; continue; }
      diagnostics.facebook_post_urls++;
      if (candidateSeen.has(canonical)) { diagnostics.duplicate_urls++; continue; }
      if (!postQueryMatches(query, item.title, item.snippet, matchPercent, minimumSimilarityPercent)) { diagnostics.phrase_mismatch++; continue; }
      candidateSeen.add(canonical);
      candidates.push(Object.assign({}, item, { url: canonical }));
    }
  }

  // Hydrate only a bounded first batch. The old serial loop fetched every
  // candidate page one-by-one (up to 100 sequential 7-second requests), which
  // could exhaust the Worker's time/subrequest budget and prevent any JSON
  // results from reaching the UI.
  const metadataLimit = Math.min(18, requestedLimit, candidates.length);
  let hydratedPhraseMismatches = 0;
  const hydrated = await Promise.all(candidates.map(async function (item, index) {
    let details = { author_name: "", author_url: "", post_text: "", post_excerpt: "", post_text_complete: false, published_at: "", title: "" };
    if (index < metadataLimit) {
      const html = await fetchPublicDirectoryHtml(item.url);
      if (html) details = facebookPostMetadata(html, query);
    }
    const rawSnippet = String(item.snippet || "").slice(0, 1200);
    const snippet = isFacebookLoginWallText(rawSnippet) ? "" : rawSnippet;
    const title = details.title || (isFacebookLoginWallText(item.title) ? "" : item.title) || "Facebook public post";
    // When the public page exposes the post body, verify that body too. Do not display
    // an unrelated page body just because an index snippet happened to contain the keyword.
    if (details.post_text && !postQueryMatches(query, title, details.post_text, matchPercent, minimumSimilarityPercent)) {
      hydratedPhraseMismatches++;
      return null;
    }
    const excerpt = details.post_excerpt || snippet;
    const postText = details.post_text || excerpt || "";
    if (!details.post_text && excerpt && !postQueryMatches(query, title, excerpt, matchPercent, minimumSimilarityPercent)) {
      hydratedPhraseMismatches++;
      return null;
    }
    return {
      title: String(title).slice(0, 240),
      url: item.url,
      snippet: postText || excerpt,
      author_name: details.author_name || "",
      author_url: details.author_url || "",
      post_text: postText,
      post_excerpt: excerpt,
      post_text_complete: !!details.post_text_complete && !!postText,
      published_at: details.published_at || "",
      content_status: details.post_text
        ? "Complete post text extracted from the publicly accessible Facebook page."
        : details.login_wall
          ? "Facebook returned a login page. The complete post text is not publicly available; open the post on Facebook."
          : index < metadataLimit
            ? "Facebook exposed only a partial indexed description, not the complete post text."
            : "The post page was not fetched in this search pass; complete post text is not yet verified."
    };
  }));

  const results = hydrated.filter(Boolean).slice(0, requestedLimit);
  const searchSources = summarizeSearchSources(attempts);
  return {
    results: results, requested: requestedLimit, returned: results.length,
    query: query, platform: "facebook", type: target.type, target_url: target.url,
    source: "Brave (when configured), Purili, Bing, DuckDuckGo, Google/Brave via Jina, and SearXNG public indexes",
    search_queries: searchQueries,
    candidate_count: candidates.length,
    metadata_fetched: metadataLimit,
    post_search_diagnostics: Object.assign(diagnostics, { indexed_candidates: candidates.length, accepted_posts: results.length, hydrated_phrase_mismatch: hydratedPhraseMismatches }),
    search_sources: searchSources,
    note: "Search checks multiple public indexes for matching posts. Public web indexes cannot guarantee a complete or chronological scan of the latest Facebook posts. Complete text and writer names are included only when a public page exposes them."
  };
}
export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";
    const url = new URL(request.url);

    if (origin && origin !== ALLOWED_ORIGIN) {
      return responseJson({ error: "Origin not allowed." }, 403, origin);
    }

    if (request.method === "OPTIONS") {
      return responseJson({ ok: true }, 204, origin);
    }
    if (url.pathname === "/api/schedules" || url.pathname.startsWith("/api/schedules/")) {
      return scheduleApi(request, env, url, origin);
    }

    if (request.method !== "GET") {
      return responseJson({ error: "Method not allowed." }, 405, origin);
    }

    if (url.pathname === "/api/status") {
      const status = {
        ok: true,
        service: "smpost-search-api",
        search_configured: true,
        brave_api_configured: !!(env && env.BRAVE_API_KEY),
        unipile_facebook_group_search_configured: !!(env && env.UNIPILE_API_KEY && env.UNIPILE_ACCOUNT_ID),
        search_provider: "Public indexes, with optional account-backed Facebook Groups search through Unipile",
        scheduler_configured: !!(env && env.SCHEDULE_QUEUE),
        scheduler_auth: "browser-scoped private tokens",
        scheduler_interval: "persistent Durable Object alarm at the next scheduled time",
        scheduler_mode: "platform-neutral timed queue",
        publishing_adapters_configured: !!(env && (env.X_ACCESS_TOKEN || (env.LINKEDIN_ACCESS_TOKEN && env.LINKEDIN_AUTHOR_URN) || (env.FACEBOOK_PAGE_ACCESS_TOKEN && env.FACEBOOK_PAGE_ID))),
        publishing_adapters: { x: !!(env && env.X_ACCESS_TOKEN), linkedin: !!(env && env.LINKEDIN_ACCESS_TOKEN && env.LINKEDIN_AUTHOR_URN), facebook_page: !!(env && env.FACEBOOK_PAGE_ACCESS_TOKEN && env.FACEBOOK_PAGE_ID), facebook_groups: false, instagram: false, tiktok: false, youtube: false, pinterest: false }
      };
      // Optional live probe used by deployment validation; normal status checks stay cheap.
      if (url.searchParams.get("probe") === "1") {
        try {
          const probeQuery = String(url.searchParams.get("q") || "OpenAI").trim().slice(0, 100);
          const probePlatform = String(url.searchParams.get("platform") || "other").toLowerCase();
          const probeType = String(url.searchParams.get("type") || "other").toLowerCase();
          const probeLocation = String(url.searchParams.get("location") || "").trim().slice(0, 120);
          const supportedProbe = Object.prototype.hasOwnProperty.call(SEARCH_SCOPES, probePlatform + ":" + probeType);
          const effectivePlatform = supportedProbe ? probePlatform : "other";
          const effectiveType = supportedProbe ? probeType : "other";
          const probeScope = SEARCH_SCOPES[effectivePlatform + ":" + effectiveType] || "";
          const defaultProbeQuery = [probeScope, probeQuery, probeLocation].filter(Boolean).join(" ").trim();
          const rawQuery = String(url.searchParams.get("raw_query") || defaultProbeQuery).trim().slice(0, 180);
          const probeDiagnostics = [];
          const rawProbeResults = await searchPublicWeb(
            rawQuery, 10, effectivePlatform, effectiveType, probeQuery, probeDiagnostics, true, env, true
          );
          const acceptedProbeResults = rawProbeResults.map(function (item) {
            const acceptedUrl = allowedDestinationUrl(item.url, probePlatform, probeType);
            return {
              title: item.title,
              url: item.url,
              domain: new URL(item.url).hostname,
              accepted_url: acceptedUrl || null
            };
          }).filter(function (item) { return !!item.accepted_url; });
          status.provider_probe = {
            ok: rawProbeResults.length > 0,
            query: probeQuery,
            raw_query: rawQuery,
            platform: effectivePlatform,
            type: effectiveType,
            location: probeLocation,
            raw_result_count: rawProbeResults.length,
            source_diagnostics: summarizeSearchSources(probeDiagnostics),
            accepted_result_count: acceptedProbeResults.length,
            raw_samples: rawProbeResults.slice(0, 8).map(function (item) {
              return { title: item.title, url: item.url, domain: new URL(item.url).hostname };
            }),
            accepted_samples: acceptedProbeResults.slice(0, 8)
          };
        } catch (error) {
          status.provider_probe = {
            ok: false,
            error: String(error && error.message ? error.message : "Purili search probe failed").slice(0, 240)
          };
        }
      }
      return responseJson(status, 200, origin);
    }

    if (url.pathname !== "/api/discover") {
      return responseJson({ error: "Not found." }, 404, origin);
    }

    const query = String(url.searchParams.get("q") || "").trim().slice(0, 180);
    const location = String(url.searchParams.get("location") || "").trim().slice(0, 120);
    const platform = String(url.searchParams.get("platform") || "facebook").toLowerCase();
    const targetType = String(url.searchParams.get("type") || "group").toLowerCase();
    const requestedLimit = Number(url.searchParams.get("limit") || "20");
    const minimumSimilarityPercent = Number(url.searchParams.get("similarity_percent") || "70");
    if (!Number.isInteger(minimumSimilarityPercent) || minimumSimilarityPercent < 1 || minimumSimilarityPercent > 100) {
      return responseJson({ error: "Topic similarity must be between 1 and 100 percent." }, 400, origin);
    }

    if (!query) return responseJson({ error: "Enter a search topic." }, 400, origin);
    if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 300) {
      return responseJson({ error: "Result limit must be between 1 and 300." }, 400, origin);
    }

    if (url.searchParams.get("mode") === "posts") {
      if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 100) {
        return responseJson({ error: "Post result limit must be between 1 and 100." }, 400, origin);
      }
      const targetUrl = String(url.searchParams.get("target_url") || "").trim().slice(0, 1000);
      const targetName = String(url.searchParams.get("target_name") || "").trim().slice(0, 240);
      const target = { url: targetUrl, name: targetName, type: targetType, platform: platform };
      const matchPercent = Number(url.searchParams.get("match_percent") || "20");
      if (!Number.isInteger(matchPercent) || matchPercent < 1 || matchPercent > 100) {
        return responseJson({ error: "Minimum word match must be between 1 and 100 percent." }, 400, origin);
      }
      const postTypes = {
        facebook: ["group", "page", "people"],
        instagram: ["profile"], tiktok: ["profile"],
        telegram: ["group", "channel"], x: ["profile", "community"],
        linkedin: ["page", "group", "profile"], youtube: ["channel"],
        pinterest: ["profile", "board"], other: ["other"]
      };
      if (!targetUrl || !(postTypes[platform] || []).includes(targetType)) {
        return responseJson({ error: "Choose a supported public platform destination before searching its posts." }, 400, origin);
      }
      if (!allowedDestinationUrl(targetUrl, platform, targetType)) {
        return responseJson({ error: "The selected URL is not a valid public destination for this platform." }, 400, origin);
      }
      try {
        const payload = platform === "facebook"
          ? await discoverFacebookPosts(query, target, requestedLimit, matchPercent, minimumSimilarityPercent, env)
          : await discoverSocialPosts(query, target, requestedLimit, matchPercent, minimumSimilarityPercent, env);
        return responseJson(payload, 200, origin);
      } catch (error) {
        return responseJson({
          error: "Public post search could not complete.",
          detail: String(error && error.message ? error.message : "Public post search failed").slice(0, 300)
        }, 502, origin);
      }
    }

    const scope = SEARCH_SCOPES[platform + ":" + targetType];
    if (scope === undefined) {
      return responseJson({ error: "This channel type is not configured for public search yet." }, 400, origin);
    }

    let searchQuery = (scope + " " + query + (location ? " " + location : "")).trim();
    if (platform === "telegram") searchQuery += targetType === "group"
      ? " group community join"
      : " channel subscribers";
    if (platform === "facebook" && targetType === "page") searchQuery += " -site:facebook.com/groups";

    try {
      const candidateLimit = Math.min(300, requestedLimit * 3);
function telegramResultMatchesType(item, targetType, topicQuery) {
  const title = String(item && item.title || "");
  const snippet = String(item && item.snippet || "");
  const combined = (title + " " + snippet).toLowerCase();
  const titleText = title.toLowerCase();
  if (targetType === "group") {
    if (/\b(?:subscribers?|broadcast channel)\b/i.test(combined) && !/\bgroup\b/i.test(titleText)) return false;
    if (/\bchannel\b/i.test(titleText) && !/\bgroup\b/i.test(titleText)) return false;
    // Avoid entertainment titles and financial signal rooms that merely
    // contain "education" without being an education community.
    if (/\bsex education\b/i.test(combined) &&
        !/\b(?:teacher|school|lesson|student|study|course|classroom|learning)\b/i.test(combined) &&
        !/\bsex education\b/i.test(String(topicQuery || ""))) return false;
    if (/\b(?:trading signals?|forex signals?|crypto signals?|binary options?|investment signals?)\b/i.test(combined) &&
        !/\b(?:teacher|school|lesson|student|study|course|classroom|learning|tutorial)\b/i.test(combined)) return false;
  }
  if (targetType === "channel") {
    if (/\bgroup\b/i.test(titleText) && !/\bchannel\b/i.test(titleText)) return false;
  }
  return true;
}

      const collect = (rawResults) => {
        const results = [];
        const seen = new Set();
        for (const item of rawResults) {
          const safeUrl = allowedDestinationUrl(item.url, platform, targetType);
          if (!safeUrl || seen.has(safeUrl)) continue;
          // A valid social URL is not enough: the destination must also match the user's topic.
          if (!item._exact_scoped_index_match && !item._topic_verified_by_directory &&
              !topicMatches(query, item.title || item.url, item.snippet, minimumSimilarityPercent)) continue;
          if (platform === "telegram" && !telegramResultMatchesType(item, targetType, query)) continue;
          seen.add(safeUrl);
          results.push({
            title: String(item.title || safeUrl).slice(0, 240),
            url: safeUrl,
            snippet: String(item.snippet || "").slice(0, 600),
            audience_count: resultAudienceCount(item),
            domain: new URL(safeUrl).hostname
          });
          if (results.length >= candidateLimit) break;
        }
        return results;
      };

      const providerAttempts = [];
      const results = [];
      const seenResultUrls = new Set();
      let locationRelaxed = false;
      const appendPass = async function (passQuery, allowFallback, isLocationRelaxed, trustScopedBingResults) {
        const cleanQuery = String(passQuery || "").trim();
        if (!cleanQuery) return 0;
        const raw = await searchPublicWeb(
          cleanQuery, candidateLimit, platform, targetType, query, providerAttempts, allowFallback, env, !!trustScopedBingResults, minimumSimilarityPercent
        );
        const candidates = collect(raw);
        let added = 0;
        for (const item of candidates) {
          if (seenResultUrls.has(item.url)) continue;
          seenResultUrls.add(item.url);
          results.push(item);
          added += 1;
        }
        if (isLocationRelaxed && added > 0) locationRelaxed = true;
        return added;
      };

      // Pass 1: precise platform path + exact user topic.
      await appendPass(searchQuery, true, false, true);

      // Pass 2: broaden destination context without changing the user's topic.
      // The same Unicode similarity algorithm applies to every script.

      // Pass 3: when the exact query under-fills, search in natural language.
      // Crucially this runs for 1-of-2 and 4-of-10 as well as 0 results; the
      // previous logic ran it only when results.length === 0.
      const hints = {
        "facebook:group": "public Facebook groups communities members",
        "facebook:page": "Facebook public pages organizations",
        "instagram:profile": "Instagram public profiles accounts creators",
        "tiktok:profile": "TikTok public profiles creators",
        "telegram:group": "Telegram public groups members",
        "telegram:channel": "Telegram public channels subscribers",
        "x:profile": "X Twitter public profiles",
        "x:community": "X Twitter public communities",
        "linkedin:page": "LinkedIn public company pages",
        "linkedin:group": "LinkedIn public groups",
        "linkedin:profile": "LinkedIn public profiles",
        "youtube:channel": "YouTube public channels",
        "pinterest:profile": "Pinterest public profiles",
        "pinterest:board": "Pinterest public boards"
      };
      const hint = hints[platform + ":" + targetType] || (platform + " " + targetType);
      // Use a topic-independent fallback: keep the user's original terms and
      // add only destination-type context. The final relevance filter still
      // checks the original topic, so generic provider results are not accepted.
      if (results.length < requestedLimit) {
        const naturalQuery = platform === "facebook" && targetType === "group"
          ? (scope + " " + query + " " + hint + (location ? " " + location : "")).trim()
          : (query + " " + hint + (location ? " " + location : "")).trim();
        await appendPass(naturalQuery, true, false);
      }

      // Pass 4: retry without location if the location-qualified search under-fills.
      if (results.length < requestedLimit && location) {
        const broaderQuery = (scope + " " + query + " " + hint).trim();
        await appendPass(broaderQuery, true, true);
      }

      // Select the first requestedLimit candidates only after relevance ranking.
      // Ties preserve the result order supplied by the upstream public index.
      const rankedResults = rankDestinationResults(results, query, platform, targetType, minimumSimilarityPercent).slice(0, requestedLimit);
      results.length = 0;
      results.push(...rankedResults);

      let cachedSearchResultsUsed = false;
      let cachedSearchAgeSeconds = null;
      if (platform === "facebook" && targetType === "group") {
        const cacheKey = await destinationSearchCacheKey(query, location, platform, targetType, minimumSimilarityPercent);
        if (results.length) {
          await writeSearchResultsCache(env, cacheKey, results, locationRelaxed);
        } else {
          const cachedEntry = await readSearchResultsCache(env, cacheKey);
          if (cachedEntry) {
            const cachedResults = cachedEntry.results.filter(function (item) {
              return item && allowedDestinationUrl(item.url, "facebook", "group");
            }).slice(0, requestedLimit);
            if (cachedResults.length) {
              results.push(...cachedResults);
              cachedSearchResultsUsed = true;
              cachedSearchAgeSeconds = Math.max(0, Math.floor((Date.now() - Number(cachedEntry.cached_at || Date.now())) / 1000));
              if (cachedEntry.location_relaxed === true) locationRelaxed = true;
            }
          }
        }
      }

      const audienceCountsUsed = results.some(function (item) { return item.audience_count !== null && item.audience_count !== undefined; });
      const searchSources = summarizeSearchSources(providerAttempts);
      if (!results.length && searchSources.available_count === 0) {
        return responseJson({
          error: "No public search provider is currently reachable. Please retry shortly.",
          detail: "All attempted public indexes failed or timed out. This is a provider outage, not a confirmed no-match result.",
          query: query, platform: platform, type: targetType,
          search_sources: searchSources
        }, 503, origin);
      }
      return responseJson({
        results: results,
        requested: requestedLimit,
        returned: results.length,
        ranking: {
          method: "topic relevance, then publicly reported audience count (when available), then public search-index order",
          follower_counts_used: audienceCountsUsed,
          audience_counts_used: audienceCountsUsed,
          audience_label: audienceLabel(platform, targetType),
          note: audienceCountsUsed
            ? "Publicly reported audience counts found in indexed result text are used to rank equally relevant destinations; missing counts are never estimated."
            : "The public indexes did not expose reliable follower/member counts for these results, so topic relevance and index order were used."
        },
        query: query,
        location: location,
        similarity_threshold_percent: minimumSimilarityPercent,
        location_relaxed: locationRelaxed,
        platform: platform,
        type: targetType,
        source: searchSources.providers.filter(function (item) { return item.successful_calls > 0; }).map(function (item) { return item.provider; }).join(", ") +
          (cachedSearchResultsUsed ? ", last-known-good Facebook Group cache" : ""),
        search_cache: {
          used: cachedSearchResultsUsed,
          age_seconds: cachedSearchAgeSeconds,
          retention_hours: 24
        },
        search_sources: searchSources
      }, 200, origin);
    } catch (error) {
      return responseJson({
        error: "Public search provider could not return results. Please retry.",
        detail: String(error && error.message ? error.message : "Upstream search error").slice(0, 240)
      }, 502, origin);
    }
  }
};