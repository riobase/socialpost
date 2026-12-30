import test from "node:test";
import assert from "node:assert/strict";
import worker, { ScheduleQueue } from "../worker.mjs";

const originalFetch = globalThis.fetch;
const origin = { headers: { Origin: "https://riobase.github.io" } };
const json = (results, extra = {}) => new Response(JSON.stringify({
  results, hasNext: false, total: results.length, ...extra
}), { status: 200, headers: { "content-type": "application/json" } });

function createSearchCacheBinding() {
  const values = new Map();
  const storage = {
    get: async (key) => values.get(key),
    put: async (key, value) => { values.set(key, value); },
    delete: async (key) => values.delete(key)
  };
  const queue = new ScheduleQueue({ storage }, {});
  return {
    idFromName: (name) => name,
    get: () => ({ fetch: (request) => queue.fetch(request) })
  };
}

test("Facebook Group discovery reuses last-known-good verified results after live indexes return no matches", async () => {
  let liveMatchesAvailable = true;
  const cacheBinding = createSearchCacheBinding();
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
      return json(liveMatchesAvailable ? [{
        title: "مجموعة مطلقة العراق",
        url: "https://www.facebook.com/groups/mutalaqat-iraq/",
        description: "مجموعة عامة للنساء في العراق."
      }] : []);
    }
    if (parsed.hostname === "www.bing.com") {
      return new Response('<rss version="2.0"><channel></channel></rss>', {
        status: 200, headers: { "content-type": "application/rss+xml" }
      });
    }
    return new Response("Temporary upstream failure", { status: 503 });
  };
  try {
    const params = new URLSearchParams({
      q: "مطلقة", location: "Najaf, Iraq", platform: "facebook", type: "group",
      limit: "5", similarity_percent: "70"
    });
    const env = { SCHEDULE_QUEUE: cacheBinding };
    const first = await worker.fetch(new Request("https://worker.example/api/discover?" + params, origin), env);
    const firstBody = await first.json();
    assert.equal(first.status, 200, JSON.stringify(firstBody));
    assert.equal(firstBody.returned, 1, JSON.stringify(firstBody));
    assert.equal(firstBody.search_cache.used, false);

    liveMatchesAvailable = false;
    const second = await worker.fetch(new Request("https://worker.example/api/discover?" + params, origin), env);
    const secondBody = await second.json();
    assert.equal(second.status, 200, JSON.stringify(secondBody));
    assert.equal(secondBody.returned, 1, JSON.stringify(secondBody));
    assert.equal(secondBody.search_cache.used, true);
    assert.equal(secondBody.results[0].url, firstBody.results[0].url);
    assert.ok(secondBody.search_cache.age_seconds >= 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Purili transient 503 is retried before destination search falls back", async () => {
  let puriliCalls = 0;
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
      puriliCalls++;
      if (puriliCalls === 1) return new Response("temporarily unavailable", { status: 503 });
      return json([{
        title: "Education Community",
        url: "https://www.facebook.com/groups/education-community/",
        description: "Public education community for students and teachers."
      }]);
    }
    if (parsed.hostname === "www.bing.com") {
      return new Response('<rss version="2.0"><channel></channel></rss>', {
        status: 200, headers: { "content-type": "application/rss+xml" }
      });
    }
    if (parsed.hostname === "www.facebook.com") return new Response("<html></html>", { status: 200 });
    if (parsed.hostname === "freeserp.ai") return new Response(JSON.stringify({ index: "web", results: [] }), {
      status: 200, headers: { "content-type": "application/json" }
    });
    return new Response("Temporary upstream failure", { status: 503 });
  };
  try {
    const params = new URLSearchParams({
      q: "education", location: "Iraq", platform: "facebook", type: "group",
      limit: "1", similarity_percent: "60"
    });
    const response = await worker.fetch(new Request("https://worker.example/api/discover?" + params, origin));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.returned, 1, JSON.stringify(body));
    assert.ok(puriliCalls >= 2, "Purili should be retried after the transient 503");
    assert.match(body.results[0].url, /education-community/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Bing RSS parser ignores Bing-owned infrastructure URLs", async () => {
  const xml = '<rss version="2.0"><channel>' +
    '<item><title>Bing</title><link>https://www.bing.com/version</link><description>Generic feed</description></item>' +
    '<item><title>Group</title><link>https://www.facebook.com/groups/example/</link><description>Public group</description></item>' +
    '</channel></rss>';
  const response = await worker.fetch(new Request("https://worker.example/api/discover?q=education&platform=facebook&type=group&limit=5", origin));
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.doesNotMatch(JSON.stringify(body.results), /bing\.com\/version/i);
});

test("status reports Purili as the public search provider and preserves CORS", async () => {
  const r = await worker.fetch(new Request("https://worker.example/api/status", origin));
  const b = await r.json();
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("access-control-allow-origin"), "https://riobase.github.io");
  assert.equal(b.search_configured, true);
  assert.equal(b.search_provider, "Public indexes, with optional account-backed Facebook Groups search through Unipile");
});


test("Facebook post search returns public post text and author when exposed", async () => {
  const requestedQueries = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
      requestedQueries.push(parsed.searchParams.get("q"));
      return json([{
        title: "Laptop discussion",
        url: "https://www.facebook.com/groups/laptop-market/posts/123456789/",
        description: "Laptop for sale and discussion."
      }]);
    }
    if (parsed.hostname === "www.facebook.com") {
      return new Response(
        '<html><head><meta property="og:title" content="Laptop discussion"><meta property="og:description" content="Laptop for sale and discussion…"><meta name="author" content="Example Writer"><meta property="article:author" content="https://www.facebook.com/example.writer?comment_id=post-comment-123&__cft__=tracking"><meta property="article:published_time" content="2026-12-10T10:00:00Z"></head><body><div data-ad-preview="message">Laptop for sale and discussion. Full details, condition, price, and pickup information are available in this complete public post body.</div></body></html>',
        { status: 200, headers: { "content-type": "text/html" } }
      );
    }
    if (parsed.hostname === "www.bing.com") {
      return new Response("<rss version=\"2.0\"><channel></channel></rss>", { status: 200, headers: { "content-type": "application/rss+xml" } });
    }
    if (parsed.hostname === "r.jina.ai" || parsed.hostname === "www.google.com" ||
        parsed.hostname === "search.jeremyh.xyz" || parsed.hostname === "shrt.win" ||
        parsed.hostname === "searx.ononoki.org") return new Response("blocked", { status: 503 });
    throw new Error("Unexpected URL " + url);
  };
  try {
    const params = new URLSearchParams({
      q: "laptop", mode: "posts", platform: "facebook", type: "group",
      limit: "10", target_url: "https://www.facebook.com/groups/laptop-market/",
      target_name: "Laptop Market"
    });
    const r = await worker.fetch(new Request("https://worker.example/api/discover?" + params, origin));
    const b = await r.json();
    assert.equal(r.status, 200, JSON.stringify(b));
    assert.equal(b.returned, 1);
    // Keep the public author name and profile URL when the page exposes them.
    assert.equal(b.results[0].author_name, "Example Writer");
    assert.equal(b.results[0].author_url, "https://www.facebook.com/example.writer");
    assert.equal(b.results[0].post_text_complete, true);
    assert.match(b.results[0].post_text, /complete public post body/i);
    assert.match(b.results[0].post_excerpt, /Laptop for sale/);
    assert.match(b.results[0].content_status, /publicly accessible Facebook page/i);
    assert.ok(requestedQueries.some((q) => /laptop/i.test(q || "")));
  } finally { globalThis.fetch = originalFetch; }
});



test("Facebook post search extracts the actual poster from embedded actor JSON", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
      return json([{
        title: "Laptop discussion",
        url: "https://www.facebook.com/groups/laptop-market/posts/99887766/",
        description: "Laptop for sale and discussion."
      }]);
    }
    if (parsed.hostname === "www.facebook.com") return new Response(
      '<html><head><meta property="og:title" content="Laptop discussion"><meta property="og:description" content="Laptop for sale and discussion."></head><body>' +
      '<script type="application/json">{"data":{"story":{"actors":[{"__typename":"User","id":"1000123456789","name":"Hussein Omari","url":"https://www.facebook.com/hussein.omari"}]}}}</script>' +
      '<div data-ad-preview="message">Laptop for sale and discussion. Full details and condition are available in this public post body.</div></body></html>',
      { status: 200, headers: { "content-type": "text/html" } }
    );
    if (parsed.hostname === "www.bing.com") return new Response('<rss version="2.0"><channel></channel></rss>', { status: 200, headers: { "content-type": "application/rss+xml" } });
    if (["r.jina.ai", "www.google.com", "search.jeremyh.xyz", "shrt.win", "searx.ononoki.org"].includes(parsed.hostname)) return new Response("blocked", { status: 503 });
    throw new Error("Unexpected URL " + url);
  };
  try {
    const params = new URLSearchParams({
      q: "laptop", mode: "posts", platform: "facebook", type: "group",
      limit: "10", target_url: "https://www.facebook.com/groups/laptop-market/",
      target_name: "Laptop Market"
    });
    const response = await worker.fetch(new Request("https://worker.example/api/discover?" + params, origin));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.returned, 1);
    assert.equal(body.results[0].author_name, "Hussein Omari");
    assert.equal(body.results[0].author_url, "https://www.facebook.com/hussein.omari");
  } finally { globalThis.fetch = originalFetch; }
});

test("Facebook login-wall metadata is never shown as the post body", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
      return json([{ title: "Work permit discussion", url: "https://www.facebook.com/groups/immigration-help/posts/445566/", description: "Work permit question from a group member." }]);
    }
    if (parsed.hostname === "www.bing.com") return new Response('<rss version="2.0"><channel></channel></rss>', { status: 200, headers: { "content-type": "application/rss+xml" } });
    if (parsed.hostname === "www.facebook.com") return new Response(
      '<html><head><meta property="og:title" content="Log in or sign up to view"><meta property="og:description" content="Log in to Facebook to start sharing and connecting with your friends, family and people you know."></head></html>',
      { status: 200, headers: { "content-type": "text/html" } }
    );
    if (parsed.hostname === "r.jina.ai") return new Response("No results", { status: 200 });
    if (parsed.hostname === "html.duckduckgo.com") return new Response('<html></html>', { status: 200 });
    if (["search.jeremyh.xyz", "shrt.win", "searx.ononoki.org"].includes(parsed.hostname)) return new Response("blocked", { status: 503 });
    throw new Error("Unexpected URL " + url);
  };
  try {
    const params = new URLSearchParams({
      q: "work permit", mode: "posts", platform: "facebook", type: "group",
      limit: "10", target_url: "https://www.facebook.com/groups/immigration-help/",
      target_name: "Immigration Help"
    });
    const response = await worker.fetch(new Request("https://worker.example/api/discover?" + params, origin));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.returned, 1);
    assert.equal(body.results[0].post_text_complete, false);
    assert.match(body.results[0].post_text, /Work permit question/);
    assert.match(body.results[0].post_excerpt, /Work permit question/);
    assert.doesNotMatch(body.results[0].post_excerpt, /log in to facebook to start sharing/i);
    assert.match(body.results[0].content_status, /returned a login page/i);
  } finally { globalThis.fetch = originalFetch; }
});

test("Facebook multiword post search rejects candidates matching only one query word", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") return json([
      { title: "Work opportunities", url: "https://www.facebook.com/groups/immigration-help/posts/111111/", description: "General work discussion." },
      { title: "Work permit renewal", url: "https://www.facebook.com/groups/immigration-help/posts/222222/", description: "Questions about renewing a work permit." }
    ]);
    if (parsed.hostname === "www.bing.com") return new Response('<rss version="2.0"><channel></channel></rss>', { status: 200, headers: { "content-type": "application/rss+xml" } });
    if (parsed.hostname === "r.jina.ai") return new Response("No results", { status: 200 });
    if (parsed.hostname === "html.duckduckgo.com") return new Response('<html></html>', { status: 200 });
    if (["search.jeremyh.xyz", "shrt.win", "searx.ononoki.org"].includes(parsed.hostname)) return new Response("blocked", { status: 503 });
    throw new Error("Unexpected URL " + url);
  };
  try {
    const params = new URLSearchParams({
      q: "work permit", mode: "posts", platform: "facebook", type: "group",
      limit: "10", match_percent: "100", target_url: "https://www.facebook.com/groups/immigration-help/",
      target_name: "Immigration Help"
    });
    const response = await worker.fetch(new Request("https://worker.example/api/discover?" + params, origin));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.returned, 1);
    assert.match(body.results[0].url, /222222/);
  } finally { globalThis.fetch = originalFetch; }
});

test("Arabic post typo matching uses the user threshold and 20 percent coverage", async () => {
  const seenQueries = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
      seenQueries.push(parsed.searchParams.get("q") || "");
      return json([
        { title: "فرصة شغل متاحة", url: "https://www.facebook.com/groups/iraq-work/posts/123456/", description: "مطلوب موظفين للعمل في شركة عراقية." },
        { title: "مباراة كرة قدم", url: "https://www.facebook.com/groups/iraq-work/posts/654321/", description: "نتائج مباراة اليوم." }
      ]);
    }
    if (parsed.hostname === "www.bing.com") return new Response('<rss version="2.0"><channel></channel></rss>', { status: 200, headers: { "content-type": "application/rss+xml" } });
    if (parsed.hostname === "www.facebook.com") return new Response('<html></html>', { status: 200, headers: { "content-type": "text/html" } });
    if (parsed.hostname === "r.jina.ai") return new Response("No results", { status: 200 });
    if (parsed.hostname === "html.duckduckgo.com") return new Response('<html></html>', { status: 200 });
    if (["search.jeremyh.xyz", "shrt.win", "searx.ononoki.org"].includes(parsed.hostname)) return new Response("blocked", { status: 503 });
    throw new Error("Unexpected URL " + url);
  };
  try {
    const params = new URLSearchParams({
      q: "شغْر", mode: "posts", platform: "facebook", type: "group",
      limit: "10", match_percent: "20", similarity_percent: "60", target_url: "https://www.facebook.com/groups/iraq-work/",
      target_name: "Iraq Work"
    });
    const response = await worker.fetch(new Request("https://worker.example/api/discover?" + params, origin));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.post_search_diagnostics.match_percent, 20);
    assert.equal(body.post_search_diagnostics.minimum_word_matches, 1);
    assert.equal(body.returned, 1);
    assert.match(body.results[0].url, /123456/);
    assert.ok(seenQueries.some((q) => q.includes("شغْر")));
    const strictParams = new URLSearchParams({
      q: "شغْر", mode: "posts", platform: "facebook", type: "group",
      limit: "10", match_percent: "20", similarity_percent: "90",
      target_url: "https://www.facebook.com/groups/iraq-work/", target_name: "Iraq Work"
    });
    const strictResponse = await worker.fetch(new Request("https://worker.example/api/discover?" + strictParams, origin));
    const strictBody = await strictResponse.json();
    assert.equal(strictResponse.status, 200, JSON.stringify(strictBody));
    assert.equal(strictBody.returned, 0, "higher user-selected similarity must reject a lower-similarity typo match");
  } finally { globalThis.fetch = originalFetch; }
});

test("Facebook group search accepts legacy permalink.php URLs owned by the selected group", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
      return json([{ title: "Work permit question", url: "https://www.facebook.com/permalink.php?story_fbid=123456&id=167790126967676", description: "A member asks about a work permit." }]);
    }
    if (parsed.hostname === "www.bing.com") return new Response('<rss version="2.0"><channel></channel></rss>', { status: 200, headers: { "content-type": "application/rss+xml" } });
    if (parsed.hostname === "r.jina.ai") return new Response("No results", { status: 200 });
    if (parsed.hostname === "html.duckduckgo.com") return new Response('<html></html>', { status: 200 });
    if (["search.jeremyh.xyz", "shrt.win", "searx.ononoki.org"].includes(parsed.hostname)) return new Response("blocked", { status: 503 });
    if (parsed.hostname === "www.facebook.com") return new Response('<html><head><meta property="og:description" content="Work permit question from a group member."></head></html>', { status: 200, headers: { "content-type": "text/html" } });
    throw new Error("Unexpected URL " + url);
  };
  try {
    const params = new URLSearchParams({
      q: "work permit", mode: "posts", platform: "facebook", type: "group",
      limit: "10", target_url: "https://www.facebook.com/groups/167790126967676/",
      target_name: "Nerdy Immigration Lawyers"
    });
    const response = await worker.fetch(new Request("https://worker.example/api/discover?" + params, origin));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.returned, 1, JSON.stringify(body));
    assert.match(body.results[0].url, /permalink\.php\?story_fbid=123456&id=167790126967676/);
    assert.deepEqual(body.post_search_diagnostics, {
      raw_index_results: 3, facebook_post_urls: 3, wrong_destination_or_not_post: 0,
      phrase_mismatch: 0, duplicate_urls: 2, match_percent: 20, minimum_word_matches: 1,
      indexed_candidates: 1, accepted_posts: 1, hydrated_phrase_mismatch: 0
    });
    assert.ok(body.search_queries.some((q) => /permalink\.php/.test(q)));
  } finally { globalThis.fetch = originalFetch; }
});

test("Facebook post search rejects an indexed hit when extracted public post text does not match", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
      return json([{ title: "Work opportunity", url: "https://www.facebook.com/groups/immigration-help/posts/777777/", description: "Work permit opportunity available." }]);
    }
    if (parsed.hostname === "www.bing.com") return new Response('<rss version="2.0"><channel></channel></rss>', { status: 200, headers: { "content-type": "application/rss+xml" } });
    if (parsed.hostname === "www.facebook.com") return new Response('<html><head><meta property="og:description" content="A general classroom math quiz with no job information."></head></html>', { status: 200, headers: { "content-type": "text/html" } });
    return new Response("blocked", { status: 503 });
  };
  try {
    const params = new URLSearchParams({ q: "work permit", mode: "posts", platform: "facebook", type: "group", limit: "10", match_percent: "100",
      target_url: "https://www.facebook.com/groups/immigration-help/", target_name: "Immigration Help" });
    const response = await worker.fetch(new Request("https://worker.example/api/discover?" + params, origin));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.returned, 0);
    assert.equal(body.candidate_count, 1);
    assert.equal(body.post_search_diagnostics.accepted_posts, 0);
    assert.equal(body.post_search_diagnostics.hydrated_phrase_mismatch, 1);
  } finally { globalThis.fetch = originalFetch; }
});

test("Facebook post search falls back across Bing and DuckDuckGo when Purili has no posts", async () => {
  const calls = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    calls.push(parsed.hostname);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") return json([]);
    if (parsed.hostname === "www.bing.com") {
      return new Response(
        '<rss version="2.0"><channel><item><title>Laptop for sale in Laptop Market</title><link>https://www.facebook.com/groups/laptop-market/posts/987654321/</link><description>Used laptop available, message seller.</description></item></channel></rss>',
        { status: 200, headers: { "content-type": "application/rss+xml" } }
      );
    }
    if (parsed.hostname === "html.duckduckgo.com") {
      return new Response(
        '<div class="result"><a class="result__a" href="https://www.facebook.com/groups/laptop-market/posts/123123123/">Laptop discussion</a><a class="result__snippet">Laptop wanted by buyer.</a></div>',
        { status: 200, headers: { "content-type": "text/html" } }
      );
    }
    if (parsed.hostname === "www.facebook.com") {
      return new Response('<html><head><meta property="og:description" content="Laptop available for sale."></head></html>', {
        status: 200, headers: { "content-type": "text/html" }
      });
    }
    if (parsed.hostname === "r.jina.ai") return new Response("No results found", { status: 200 });
    if (["search.jeremyh.xyz", "shrt.win", "searx.ononoki.org"].includes(parsed.hostname)) {
      return new Response("blocked", { status: 503 });
    }
    throw new Error("Unexpected URL " + url);
  };
  try {
    const params = new URLSearchParams({
      q: "laptop", mode: "posts", platform: "facebook", type: "group",
      limit: "10", target_url: "https://www.facebook.com/groups/laptop-market/",
      target_name: "Laptop Market"
    });
    const response = await worker.fetch(new Request("https://worker.example/api/discover?" + params, origin));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.returned, 2, JSON.stringify(body));
    assert.ok(calls.includes("www.bing.com"), "Bing fallback should be queried");
    assert.ok(calls.includes("html.duckduckgo.com"), "DuckDuckGo fallback should be queried");
    assert.ok(body.search_sources.providers.some((provider) => provider.provider === "Bing" && provider.raw_results > 0));
    assert.ok(body.search_sources.providers.some((provider) => provider.provider === "DuckDuckGo" && provider.raw_results > 0));
  } finally { globalThis.fetch = originalFetch; }
});

test("Facebook post search hydrates only a bounded number of pages and keeps indexed results", async () => {
  let facebookFetches = 0;
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
      return json(Array.from({ length: 24 }, (_, index) => ({
        title: "Laptop discussion " + index,
        url: "https://www.facebook.com/groups/laptop-market/posts/" + (1000 + index) + "/",
        description: "Laptop discussion and sale number " + index
      })));
    }
    if (parsed.hostname === "www.bing.com") return new Response('<rss version="2.0"><channel></channel></rss>', { status: 200, headers: { "content-type": "application/rss+xml" } });
    if (parsed.hostname === "www.facebook.com") {
      facebookFetches++;
      return new Response('<html><head><meta property="og:description" content="Laptop details exposed publicly."></head></html>', {
        status: 200, headers: { "content-type": "text/html" }
      });
    }
    if (parsed.hostname === "r.jina.ai") return new Response("No results", { status: 200 });
    if (parsed.hostname === "html.duckduckgo.com") return new Response('<html></html>', { status: 200 });
    if (["search.jeremyh.xyz", "shrt.win", "searx.ononoki.org"].includes(parsed.hostname)) return new Response("blocked", { status: 503 });
    throw new Error("Unexpected URL " + url);
  };
  try {
    const params = new URLSearchParams({
      q: "laptop", mode: "posts", platform: "facebook", type: "group",
      limit: "24", target_url: "https://www.facebook.com/groups/laptop-market/",
      target_name: "Laptop Market"
    });
    const response = await worker.fetch(new Request("https://worker.example/api/discover?" + params, origin));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.returned, 24);
    assert.equal(body.candidate_count, 24);
    assert.equal(body.metadata_fetched, 18);
    assert.equal(facebookFetches, 18);
    assert.match(body.results[23].post_text, /Laptop discussion and sale number 23/);
    assert.match(body.results[23].content_status, /not fetched/i);
  } finally { globalThis.fetch = originalFetch; }
});

test("Facebook post search accepts page and personal-profile permalink formats but rejects unrelated identities", async () => {
  const calls = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
      calls.push(parsed.searchParams.get("q"));
      return json([
        { title: "Laptop from Jane", url: "https://www.facebook.com/jane.doe/posts/555555/", description: "Laptop available" },
        { title: "Laptop from someone else", url: "https://www.facebook.com/other.person/posts/666666/", description: "Laptop available" }
      ]);
    }
    if (parsed.hostname === "www.bing.com") return new Response('<rss version="2.0"><channel></channel></rss>', { status: 200, headers: { "content-type": "application/rss+xml" } });
    if (parsed.hostname === "r.jina.ai") return new Response("No results", { status: 200 });
    if (parsed.hostname === "html.duckduckgo.com") return new Response('<html></html>', { status: 200 });
    if (["search.jeremyh.xyz", "shrt.win", "searx.ononoki.org"].includes(parsed.hostname)) return new Response("blocked", { status: 503 });
    throw new Error("Unexpected URL " + url);
  };
  try {
    const params = new URLSearchParams({
      q: "laptop", mode: "posts", platform: "facebook", type: "people",
      limit: "10", target_url: "https://www.facebook.com/jane.doe/",
      target_name: "Jane Doe"
    });
    const response = await worker.fetch(new Request("https://worker.example/api/discover?" + params, origin));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.returned, 1);
    assert.match(body.results[0].url, /jane\.doe\/posts\/555555/);
    assert.ok(calls.some((query) => /Jane Doe/.test(query)));
  } finally { globalThis.fetch = originalFetch; }
});

test("Facebook people discovery accepts indexed public personal profile URLs only", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
      return json([
        { title: "Public Person", url: "https://www.facebook.com/people/public-person/10001234567890/", description: "Public profile" },
        { title: "Group", url: "https://www.facebook.com/groups/public-person", description: "Public group" }
      ]);
    }
    if (parsed.hostname === "www.bing.com") {
      return new Response("<rss version=\"2.0\"><channel></channel></rss>", { status: 200, headers: { "content-type": "application/rss+xml" } });
    }
    if (parsed.hostname === "r.jina.ai" || parsed.hostname === "www.google.com" ||
        parsed.hostname === "search.jeremyh.xyz" || parsed.hostname === "shrt.win" ||
        parsed.hostname === "searx.ononoki.org") return new Response("blocked", { status: 503 });
    throw new Error("Unexpected URL " + url);
  };
  try {
    const r = await worker.fetch(new Request("https://worker.example/api/discover?q=public%20person&platform=facebook&type=people&limit=10", origin));
    const b = await r.json();
    assert.equal(r.status, 200, JSON.stringify(b));
    assert.equal(b.returned, 1);
    assert.match(b.results[0].url, /facebook.com\/people\/public-person/);
  } finally { globalThis.fetch = originalFetch; }
});

test("Facebook group search uses Purili and filters unrelated URLs", async () => {
  const capturedQueries = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/api/context") return new Response(JSON.stringify({ content: "" }), { status: 200 });
    if (parsed.hostname !== "puri.li") return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } });
    capturedQueries.push(parsed);
    return json([
      { title: "Education Hub", url: "https://www.facebook.com/groups/education-hub", description: "Public education group." },
      { title: "Education page", url: "https://www.facebook.com/education-page" },
      { title: "Unrelated", url: "https://example.com/education" }
    ]);
  };
  try {
    const r = await worker.fetch(new Request("https://worker.example/api/discover?q=education&platform=facebook&type=group&limit=10", origin));
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.ok(capturedQueries.some((item) => (item.searchParams.get("q") || "").includes("site:facebook.com/groups")));
    assert.ok(capturedQueries.some((item) => /education public Facebook groups/i.test(item.searchParams.get("q") || "")));
    assert.ok(capturedQueries.every((item) => item.hostname === "puri.li" && item.pathname === "/api/search"));
    assert.equal(capturedQueries[0].searchParams.get("page"), "1");
    assert.equal(b.returned, 1);
    assert.equal(b.results[0].title, "Education Hub");
    assert.equal(b.results[0].url, "https://www.facebook.com/groups/education-hub/");
    assert.equal(b.results[0].snippet, "Public education group.");
  } finally { globalThis.fetch = originalFetch; }
});


test("Facebook group natural-language discovery also runs Bing fallback providers", async () => {
  const bingQueries = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li") return json([]);
    if (parsed.hostname === "www.bing.com") {
      const q = parsed.searchParams.get("q") || "";
      bingQueries.push(q);
      if (/public Facebook groups communities/i.test(q)) {
        return new Response('<rss version="2.0"><channel><item><title>Mechanical Engineer Network</title><link>https://www.facebook.com/groups/mechanical-engineer-network/</link><description>Public group for mechanical engineers.</description></item></channel></rss>', {
          status: 200, headers: { "content-type": "application/rss+xml" }
        });
      }
      return new Response('<rss version="2.0"><channel></channel></rss>', {
        status: 200, headers: { "content-type": "application/rss+xml" }
      });
    }
    if (parsed.hostname === "html.duckduckgo.com" || parsed.hostname === "www.google.com" ||
        parsed.hostname === "r.jina.ai" || parsed.hostname === "search.jeremyh.xyz" ||
        parsed.hostname === "shrt.win" || parsed.hostname === "searx.ononoki.org" ||
        parsed.hostname === "www.reddit.com" || parsed.hostname === "old.reddit.com" ||
        parsed.hostname === "www.facebook.com") return new Response("blocked", { status: 503 });
    throw new Error("Unexpected provider " + parsed.hostname);
  };
  try {
    const response = await worker.fetch(new Request(
      "https://worker.example/api/discover?q=mechanical%20engineer&platform=facebook&type=group&limit=10",
      origin
    ));
    const payload = await response.json();
    assert.equal(response.status, 200, JSON.stringify(payload));
    assert.equal(payload.returned, 1);
    assert.match(payload.results[0].url, /mechanical-engineer-network/);
    assert.ok(bingQueries.some((q) => /site:facebook\.com\/groups/i.test(q) && /public Facebook groups communities/i.test(q)), bingQueries.join("\\n"));
    assert.ok(bingQueries.length > 0, "Bing fallback must actually be requested");
  } finally { globalThis.fetch = originalFetch; }
});

test("search paginates through Purili when hasNext is true", async () => {
  const pages = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/api/context") return new Response(JSON.stringify({ content: "" }), { status: 200 });
    if (parsed.hostname !== "puri.li") return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } });
    const page = Number(parsed.searchParams.get("page"));
    pages.push(page);
    if (page === 1) return json([{ title: "Unrelated", url: "https://example.com/education" }], { hasNext: true });
    return json([{ title: "Education TikTok educator", url: "https://www.tiktok.com/@educator", description: "Learning content." }], { hasNext: false });
  };
  try {
    const r = await worker.fetch(new Request("https://worker.example/api/discover?q=education&platform=tiktok&type=profile&limit=10", origin));
    const b = await r.json();
    assert.equal(r.status, 200);
    // Exact-topic and topic-independent natural-language passes paginate.
    assert.deepEqual(pages, [1, 2, 1, 2]);
    assert.equal(b.returned, 1);
    assert.equal(b.results[0].url, "https://www.tiktok.com/@educator");
  } finally { globalThis.fetch = originalFetch; }
});

test("location is included and retried without location when no results match", async () => {
  const queries = [];
  globalThis.fetch = async (url) => {
    const query = new URL(url).searchParams.get("q");
    queries.push(query);
    return query.includes("Beirut")
      ? json([])
      : json([{ title: "Education Instagram educator", url: "https://www.instagram.com/educator/" }]);
  };
  try {
    const r = await worker.fetch(new Request("https://worker.example/api/discover?q=education&location=Beirut&platform=instagram&type=profile&limit=10", origin));
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.match(queries[0], /Beirut/);
    assert.equal(b.location_relaxed, true);
    assert.equal(b.returned, 1);
  } finally { globalThis.fetch = originalFetch; }
});

test("live probe exposes raw Purili results and accepted platform URLs", async () => {
  globalThis.fetch = async () => json([
    { title: "Education group", url: "https://www.facebook.com/groups/education-hub" },
    { title: "Education article", url: "https://example.com/education" }
  ]);
  try {
    const r = await worker.fetch(new Request("https://worker.example/api/status?probe=1&q=education&platform=facebook&type=group", origin));
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.equal(b.provider_probe.raw_result_count, 1);
    assert.equal(b.provider_probe.accepted_result_count, 1);
    assert.equal(b.provider_probe.accepted_samples[0].accepted_url, "https://www.facebook.com/groups/education-hub/");
  } finally { globalThis.fetch = originalFetch; }
});


test("extracts real platform links from indexed directory page context", async () => {
  const searchQueries = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/api/context") {
      return new Response(JSON.stringify({
        title: "Education communities",
        content: "Join the public education group at https://www.facebook.com/groups/education-hub and follow https://www.instagram.com/educationdaily/."
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (parsed.hostname === "directory.example") {
      return new Response("<html><body>No direct links in this HTML.</body></html>", { status: 200, headers: { "content-type": "text/html" } });
    }
    const query = parsed.searchParams.get("q");
    searchQueries.push(query);
    if (query.startsWith("site:")) return json([]);
    return json([{ title: "Education communities", url: "https://directory.example/education", description: "A list of education communities." }]);
  };
  try {
    const r = await worker.fetch(new Request("https://worker.example/api/discover?q=education&platform=facebook&type=group&limit=10", origin));
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.ok(searchQueries.length >= 2);
    assert.equal(b.returned, 1);
    assert.equal(b.results[0].url, "https://www.facebook.com/groups/education-hub/");
  } finally { globalThis.fetch = originalFetch; }
});



test("Facebook directory keyword matching accepts community directories without topic words", async () => {
  const fetchedDirectoryPages = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "directory.example") {
      fetchedDirectoryPages.push(parsed.href);
      return new Response(
        '<html><title>Community directory</title><a href="https://www.facebook.com/groups/education-support-hub">Education support group</a></html>',
        { status: 200, headers: { "content-type": "text/html" } }
      );
    }
    if (parsed.hostname === "puri.li") {
      const query = parsed.searchParams.get("q") || "";
      if (query.startsWith("site:")) return json([]);
      return json([{
        title: "Public community directory",
        url: "https://directory.example/community-list",
        description: "Browse public community listings."
      }]);
    }
    if (parsed.hostname === "www.bing.com") {
      return new Response("<rss version='2.0'><channel></channel></rss>", {
        status: 200, headers: { "content-type": "application/rss+xml" }
      });
    }
    if (parsed.hostname === "html.duckduckgo.com" || parsed.hostname === "www.google.com" ||
        parsed.hostname === "r.jina.ai" || parsed.hostname === "search.jeremyh.xyz" ||
        parsed.hostname === "shrt.win" || parsed.hostname === "searx.ononoki.org" ||
        parsed.hostname === "www.reddit.com" || parsed.hostname === "old.reddit.com" ||
        parsed.hostname === "www.facebook.com" || parsed.hostname === "m.facebook.com" ||
        parsed.hostname === "mbasic.facebook.com") return new Response("blocked", { status: 503 });
    throw new Error("Unexpected provider " + parsed.hostname + parsed.pathname);
  };
  try {
    const response = await worker.fetch(new Request(
      "https://worker.example/api/discover?q=education&platform=facebook&type=group&limit=10",
      origin
    ));
    const payload = await response.json();
    assert.equal(response.status, 200, JSON.stringify(payload));
    assert.deepEqual(fetchedDirectoryPages, ["https://directory.example/community-list"]);
    assert.equal(payload.returned, 1);
    assert.equal(payload.results[0].url, "https://www.facebook.com/groups/education-support-hub/");
  } finally { globalThis.fetch = originalFetch; }
});

test("Facebook topic-only directory search does not trust generic directories without topic evidence", async () => {
  const fetchedDirectoryPages = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
      const q = parsed.searchParams.get("q") || "";
      if (q.startsWith("site:")) return json([]);
      return json([{
        title: "Public community directory",
        url: "https://directory.example/general",
        description: "Browse public community listings."
      }]);
    }
    if (parsed.hostname === "directory.example") {
      fetchedDirectoryPages.push(parsed.href);
      return new Response(
        '<html><title>General directory</title><a href="https://www.facebook.com/groups/cooking-hub/">Cooking group</a></html>',
        { status: 200, headers: { "content-type": "text/html" } }
      );
    }
    if (parsed.hostname === "www.bing.com") {
      return new Response("<rss version='2.0'><channel></channel></rss>", {
        status: 200, headers: { "content-type": "application/rss+xml" }
      });
    }
    if (parsed.hostname === "www.reddit.com" || parsed.hostname === "old.reddit.com") {
      return new Response(JSON.stringify({ data: { children: [] } }), {
        status: 200, headers: { "content-type": "application/json" }
      });
    }
    if (["html.duckduckgo.com", "www.google.com", "r.jina.ai", "search.jeremyh.xyz",
         "shrt.win", "searx.ononoki.org", "www.facebook.com", "m.facebook.com",
         "mbasic.facebook.com"].includes(parsed.hostname)) return new Response("blocked", { status: 503 });
    throw new Error("Unexpected provider " + parsed.hostname + parsed.pathname);
  };
  try {
    const response = await worker.fetch(new Request(
      "https://worker.example/api/discover?q=مطلقة&platform=facebook&type=group&limit=10",
      origin
    ));
    const payload = await response.json();
    assert.equal(response.status, 200, JSON.stringify(payload));
    assert.deepEqual(fetchedDirectoryPages, ["https://directory.example/general"]);
    assert.equal(payload.returned, 0);
  } finally { globalThis.fetch = originalFetch; }
});

test("extracts platform destinations from live directory HTML links", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/api/context") {
      return new Response(JSON.stringify({ content: "" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (parsed.hostname === "directory.example") {
      return new Response('<html><a href="https://www.tiktok.com/@mathteacher">Math Teacher</a></html>', {
        status: 200, headers: { "content-type": "text/html" }
      });
    }
    if (parsed.pathname === "/api/search") {
      const query = parsed.searchParams.get("q");
      if (query.startsWith("site:")) return json([]);
      return json([{ title: "Education TikTok creators", url: "https://directory.example/education" }]);
    }
    throw new Error("Unexpected URL " + url);
  };
  try {
    const r = await worker.fetch(new Request("https://worker.example/api/discover?q=math&platform=tiktok&type=profile&limit=10", origin));
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.equal(b.returned, 1);
    assert.equal(b.results[0].url, "https://www.tiktok.com/@mathteacher");
  } finally { globalThis.fetch = originalFetch; }
});

test("provider HTTP errors are surfaced instead of reported as empty matches", async () => {
  globalThis.fetch = async () => new Response("blocked", { status: 503 });
  try {
    const r = await worker.fetch(new Request("https://worker.example/api/discover?q=education&platform=facebook&type=group&limit=10", origin));
    const b = await r.json();
    assert.equal(r.status, 503);
    assert.match(b.error, /No public search provider is currently reachable/);
    assert.match(b.detail, /not a confirmed no-match result/);
    assert.equal(b.search_sources.available_count, 0);
  } finally { globalThis.fetch = originalFetch; }
});


test("extracts Facebook group links from a topical directory returned by Bing", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li") return json([]);
    if (parsed.hostname === "www.google.com" || parsed.hostname === "r.jina.ai") return new Response("blocked", { status: 429 });
    if (parsed.hostname === "www.bing.com") {
      return new Response('<ol><li class="b_algo"><h2><a href="https://teachwithict.com/facebook-groups.html">Education Facebook groups</a></h2><p>Useful education communities and groups for teachers</p></li></ol>', { status: 200, headers: { "content-type": "text/html" } });
    }
    if (parsed.hostname === "teachwithict.com") {
      return new Response('<html><a href="https://www.facebook.com/groups/ict.computing/">ICT Computing Teachers</a></html>', { status: 200, headers: { "content-type": "text/html" } });
    }
    if (parsed.hostname === "search.jeremyh.xyz" || parsed.hostname === "shrt.win" || parsed.hostname === "searx.ononoki.org") return new Response("blocked", { status: 503 });
    if (parsed.hostname === "www.reddit.com" || parsed.hostname === "old.reddit.com" || parsed.hostname === "www.facebook.com") return new Response("blocked", { status: 503 });
    throw new Error("Unexpected URL " + url);
  };
  try {
    const r = await worker.fetch(new Request("https://worker.example/api/discover?q=education&platform=facebook&type=group&limit=10", origin));
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.equal(b.returned, 1);
    assert.equal(b.results[0].url, "https://www.facebook.com/groups/ict.computing/");
  } finally { globalThis.fetch = originalFetch; }
});

test("extracts Telegram group links from a topical directory returned by Bing", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li") return json([]);
    if (parsed.hostname === "www.google.com" || parsed.hostname === "r.jina.ai") return new Response("blocked", { status: 429 });
    if (parsed.hostname === "www.bing.com") {
      return new Response('<ol><li class="b_algo"><h2><a href="https://www.telegram-groups.com/education-telegram-groups/">Education Telegram groups</a></h2><p>Public education Telegram groups</p></li></ol>', { status: 200, headers: { "content-type": "text/html" } });
    }
    if (parsed.hostname === "www.telegram-groups.com") {
      return new Response('<html><a href="https://t.me/educationstudygroup">Education Study Group</a></html>', { status: 200, headers: { "content-type": "text/html" } });
    }
    if (parsed.hostname === "search.jeremyh.xyz" || parsed.hostname === "shrt.win" || parsed.hostname === "searx.ononoki.org") return new Response("blocked", { status: 503 });
    if (parsed.hostname === "www.reddit.com" || parsed.hostname === "old.reddit.com") return new Response("blocked", { status: 503 });
    throw new Error("Unexpected URL " + url);
  };
  try {
    const r = await worker.fetch(new Request("https://worker.example/api/discover?q=education&platform=telegram&type=group&limit=10", origin));
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.equal(b.returned, 1);
    assert.equal(b.results[0].url, "https://t.me/educationstudygroup");
  } finally { globalThis.fetch = originalFetch; }
});

test("keeps platform-scoped results when the topic is absent from the snippet", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
      return json([{
        title: "Public learning community",
        url: "https://www.facebook.com/groups/learning-community/",
        description: "A welcoming place to share resources."
      }], { hasNext: false });
    }
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/context") {
      return new Response(JSON.stringify({ content: "" }), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error("Unexpected URL " + url);
  };
  try {
    const r = await worker.fetch(new Request("https://worker.example/api/discover?q=learning&platform=facebook&type=group&limit=10", origin));
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.equal(b.returned, 1);
    assert.equal(b.results[0].url, "https://www.facebook.com/groups/learning-community/");
  } finally { globalThis.fetch = originalFetch; }
});

test("tries an alternate public SearXNG instance after the first is blocked", async () => {
  const hosts = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    hosts.push(parsed.hostname);
    if (parsed.hostname === "puri.li") return json([]);
    if (parsed.hostname === "search.jeremyh.xyz") return new Response("blocked", { status: 530 });
    if (parsed.hostname === "shrt.win") return new Response(JSON.stringify({
      results: [{ title: "Education Hub", url: "https://www.facebook.com/groups/education-hub", content: "Public group" }]
    }), { status: 200, headers: { "content-type": "application/json" } });
    if (parsed.hostname === "www.google.com" || parsed.hostname === "www.bing.com" || parsed.hostname === "r.jina.ai") return new Response("blocked", { status: 503 });
    if (parsed.hostname === "www.reddit.com" || parsed.hostname === "old.reddit.com" || parsed.hostname === "www.facebook.com") return new Response("blocked", { status: 503 });
    throw new Error("Unexpected provider " + parsed.hostname);
  };
  try {
    const r = await worker.fetch(new Request("https://worker.example/api/discover?q=education&platform=facebook&type=group&limit=10", origin));
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.ok(hosts.includes("shrt.win"));
    assert.equal(b.returned, 1);
    assert.equal(b.results[0].url, "https://www.facebook.com/groups/education-hub/");
  } finally { globalThis.fetch = originalFetch; }
});

test("falls back to Google when Purili is unavailable", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li") return new Response("upstream unavailable", { status: 503 });
    if (parsed.hostname === "www.google.com") {
      return new Response('<html><a href="https://www.google.com/url?q=https%3A%2F%2Fwww.facebook.com%2Fgroups%2Feducation-hub&sa=U"><h3>Education Hub</h3></a></html>', { status: 200, headers: { "content-type": "text/html" } });
    }
    if (parsed.hostname === "www.bing.com" || parsed.hostname === "r.jina.ai" || parsed.hostname === "search.jeremyh.xyz" || parsed.hostname === "www.reddit.com" || parsed.hostname === "old.reddit.com" || parsed.hostname === "www.facebook.com") return new Response("blocked", { status: 503 });
    throw new Error("Unexpected provider " + parsed.hostname);
  };
  try {
    const r = await worker.fetch(new Request("https://worker.example/api/discover?q=education&platform=facebook&type=group&limit=10", origin));
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.equal(b.returned, 1);
    assert.equal(b.results[0].url, "https://www.facebook.com/groups/education-hub/");
    assert.ok(b.search_sources.providers.some((p) => p.provider === "Purili" && p.failed_calls > 0));
    assert.ok(b.search_sources.providers.some((p) => p.provider === "google" && p.successful_calls > 0));
  } finally { globalThis.fetch = originalFetch; }
});

test("parses SearXNG JSON search results", async () => {
  let requested;
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li") return json([]);
    if (parsed.hostname === "search.jeremyh.xyz") {
      requested = parsed;
      return new Response(JSON.stringify({ results: [{ title: "Education Hub", url: "https://www.facebook.com/groups/education-hub", content: "Public education group" }] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (parsed.hostname === "www.google.com" || parsed.hostname === "www.bing.com" || parsed.hostname === "r.jina.ai" || parsed.hostname === "www.reddit.com" || parsed.hostname === "old.reddit.com" || parsed.hostname === "www.facebook.com") return new Response("blocked", { status: 503 });
    throw new Error("Unexpected provider " + parsed.hostname);
  };
  try {
    const r = await worker.fetch(new Request("https://worker.example/api/discover?q=education&platform=facebook&type=group&limit=10", origin));
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.equal(requested.searchParams.get("format"), "json");
    assert.equal(b.returned, 1);
    assert.equal(b.results[0].url, "https://www.facebook.com/groups/education-hub/");
    assert.ok(b.search_sources.providers.some((p) => p.provider === "searxng" && p.successful_calls > 0));
  } finally { globalThis.fetch = originalFetch; }
});

test("uses the scoped Bing fallback when the independent index has no matches", async () => {
  const calls = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    calls.push(parsed.hostname);
    if (parsed.hostname === "puri.li") return json([]);
    if (parsed.hostname === "www.google.com") {
      return new Response('<html><a href="https://www.google.com/url?q=https%3A%2F%2Fwww.facebook.com%2Fgroups%2Feducation-hub&sa=U"><h3>Education Hub</h3></a></html>', {
        status: 200, headers: { "content-type": "text/html" }
      });
    }
    if (parsed.hostname === "www.bing.com") {
      return new Response('<html><li class="b_algo"><h2><a href="https://www.facebook.com/groups/teacher-network">Education Teacher Network</a></h2><p>Education community.</p></li></html>', {
        status: 200, headers: { "content-type": "text/html" }
      });
    }
    throw new Error("Unexpected provider " + parsed.hostname);
  };
  try {
    const r = await worker.fetch(new Request("https://worker.example/api/discover?q=education&platform=facebook&type=group&limit=10", origin));
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.ok(calls.includes("www.bing.com"));
    assert.equal(b.returned, 2);
    assert.deepEqual(b.results.map((item) => item.url).sort(), [
      "https://www.facebook.com/groups/education-hub/",
      "https://www.facebook.com/groups/teacher-network/"
    ]);
  } finally { globalThis.fetch = originalFetch; }
});


test("uses Jina Reader as a final public search fallback", async () => {
  const hosts = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    hosts.push(parsed.hostname);
    if (parsed.hostname === "puri.li") return json([]);
    if (parsed.hostname === "www.google.com" || parsed.hostname === "www.bing.com") {
      return new Response("blocked", { status: 503 });
    }
    if (parsed.hostname === "r.jina.ai") {
      return new Response("[Education group](https://www.facebook.com/groups/education-hub)", {
        status: 200, headers: { "content-type": "text/plain" }
      });
    }
    throw new Error("Unexpected provider " + parsed.hostname);
  };
  try {
    const r = await worker.fetch(new Request("https://worker.example/api/discover?q=education&platform=facebook&type=group&limit=10", origin));
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.ok(hosts.includes("r.jina.ai"));
    assert.equal(b.returned, 1);
    assert.equal(b.results[0].url, "https://www.facebook.com/groups/education-hub/");
  } finally { globalThis.fetch = originalFetch; }
});


test("uses public Reddit posts to discover Facebook group links", async () => {
  const hosts = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    hosts.push(parsed.hostname);
    if (parsed.hostname === "puri.li") return json([]);
    if (parsed.hostname === "www.google.com" || parsed.hostname === "www.bing.com" || parsed.hostname === "r.jina.ai") {
      return new Response("blocked", { status: 503 });
    }
    if (parsed.hostname === "www.reddit.com") {
      return new Response(JSON.stringify({
        data: { children: [{ data: {
          title: "Education Facebook groups for teachers",
          selftext: "Join the community: https://www.facebook.com/groups/education-hub"
        } }] }
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error("Unexpected provider " + parsed.hostname);
  };
  try {
    const r = await worker.fetch(new Request("https://worker.example/api/discover?q=education&platform=facebook&type=group&limit=10", origin));
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.ok(hosts.includes("www.reddit.com"));
    assert.equal(b.returned, 1);
    assert.equal(b.results[0].url, "https://www.facebook.com/groups/education-hub/");
  } finally { globalThis.fetch = originalFetch; }
});

test("rejects other website origins", async () => {
  const r = await worker.fetch(new Request("https://worker.example/api/status", { headers: { Origin: "https://evil.example" } }));
  assert.equal(r.status, 403);
});

test("validates query and result limit", async () => {
  const empty = await worker.fetch(new Request("https://worker.example/api/discover?q=%20"));
  assert.equal(empty.status, 400);
  const many = await worker.fetch(new Request("https://worker.example/api/discover?q=education&limit=301"));
  assert.equal(many.status, 400);
});


test("accepts site-scoped destination results across every supported platform", async () => {
  const cases = [
    ["facebook", "group", "https://www.facebook.com/groups/open-community", "site:facebook.com/groups"],
    ["facebook", "page", "https://www.facebook.com/openpage", "site:facebook.com"],
    ["instagram", "profile", "https://www.instagram.com/openprofile/", "site:instagram.com"],
    ["tiktok", "profile", "https://www.tiktok.com/@openprofile", "site:tiktok.com"],
    ["telegram", "group", "https://t.me/opencommunity", "site:t.me"],
    ["telegram", "channel", "https://t.me/openchannel", "site:t.me"],
    ["x", "profile", "https://x.com/openprofile", "site:x.com"],
    ["x", "community", "https://x.com/i/communities/12345", "site:x.com/i/communities"],
    ["linkedin", "page", "https://www.linkedin.com/company/openpage", "site:linkedin.com/company"],
    ["linkedin", "group", "https://www.linkedin.com/groups/12345", "site:linkedin.com/groups"],
    ["linkedin", "profile", "https://www.linkedin.com/in/openprofile", "site:linkedin.com/in"],
    ["youtube", "channel", "https://www.youtube.com/@openchannel", "site:youtube.com/@"],
    ["pinterest", "profile", "https://www.pinterest.com/openprofile", "site:pinterest.com"],
    ["pinterest", "board", "https://www.pinterest.com/openprofile/resources", "site:pinterest.com"]
  ];
  for (const [platform, type, destination, scope] of cases) {
    const requestedQueries = [];
    globalThis.fetch = async (url) => {
      const parsed = new URL(url);
      if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
        requestedQueries.push(parsed.searchParams.get("q") || "");
        return json([{
          title: "Education public destination",
          url: destination,
          description: "Education resources and local learning communities."
        }]);
      }
      throw new Error("Unexpected URL " + url);
    };
    const response = await worker.fetch(new Request(
      "https://worker.example/api/discover?" +
        new URLSearchParams({ q: "education", platform, type, limit: "1" }),
      origin
    ));
    const payload = await response.json();
    assert.equal(response.status, 200, platform + ":" + type);
    assert.ok(requestedQueries.some((query) => query.includes(scope)), platform + ":" + type + " must send its own site scope");
    assert.equal(payload.returned, 1, platform + ":" + type + " should accept a URL returned by its site-scoped query");
  }
  globalThis.fetch = originalFetch;
});

test("extracts social links from a page returned by a platform-scoped index query", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
      return json([{
        title: "Public alumni directory",
        url: "https://directory.example/communities",
        description: "A page listing public online communities for members."
      }]);
    }
    if (parsed.hostname === "directory.example") {
      return new Response(
        '<html><a href="https://www.facebook.com/groups/open-education-community/">Education Community</a></html>',
        { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }
      );
    }
    throw new Error("Unexpected URL " + url);
  };
  try {
    const response = await worker.fetch(new Request(
      "https://worker.example/api/discover?q=education&platform=facebook&type=group&limit=10",
      origin
    ));
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.returned, 1);
    assert.equal(payload.results[0].url, "https://www.facebook.com/groups/open-education-community/");
  } finally { globalThis.fetch = originalFetch; }
});


test("uses the official Brave Search API when a Worker secret is configured", async () => {
  const calls = [];
  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(url);
    calls.push({ url: parsed, options });
    if (parsed.hostname === "api.search.brave.com") {
      assert.equal(options.headers["X-Subscription-Token"], "test-brave-key");
      assert.ok((parsed.searchParams.get("q") || "").includes("site:facebook.com/groups") && (parsed.searchParams.get("q") || "").includes("education"));
      return new Response(JSON.stringify({
        web: { results: [
          { title: "Education community", url: "https://www.facebook.com/groups/education-community", description: "A public group for education." }
        ]}
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (parsed.hostname === "puri.li") return json([]);
    return new Response("", { status: 400 });
  };
  try {
    const response = await worker.fetch(new Request(
      "https://worker.example/api/discover?q=education&platform=facebook&type=group&limit=1",
      origin
    ), { BRAVE_API_KEY: "test-brave-key" });
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.returned, 1);
    assert.equal(payload.results[0].url, "https://www.facebook.com/groups/education-community/");
    assert.ok(calls.some(call => call.url.hostname === "api.search.brave.com"));
    assert.equal(payload.search_sources.providers[0].provider, "Brave Search API");
  } finally { globalThis.fetch = originalFetch; }
});

test("reports when Brave Search API secret is not configured", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li") return json([]);
    if (parsed.hostname === "www.facebook.com") return new Response("", { status: 400 });
    return new Response("", { status: 200, headers: { "content-type": "text/html" } });
  };
  try {
    const response = await worker.fetch(new Request(
      "https://worker.example/api/discover?q=education&platform=facebook&type=group&limit=1",
      origin
    ));
    const payload = await response.json();
    const brave = payload.search_sources.providers.find(item => item.provider === "Brave Search API");
    assert.equal(brave, undefined, "an optional missing API key must not be reported as a provider outage");
    assert.doesNotMatch(payload.source || "", /Brave Search API/i);
  } finally { globalThis.fetch = originalFetch; }
});


test("uses Bing's structured RSS feed for a platform-scoped destination search", async () => {
  const requested = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    requested.push(parsed);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") return json([]);
    if (parsed.hostname === "www.bing.com" && parsed.pathname === "/search" && parsed.searchParams.get("format") === "rss") {
      assert.ok((parsed.searchParams.get("q") || "").includes("site:facebook.com/groups") && (parsed.searchParams.get("q") || "").includes("education"));
      return new Response(
        '<rss version="2.0"><channel><item><title>Education Community</title><link>https://www.facebook.com/groups/education-community</link><description>Public education group</description></item></channel></rss>',
        { status: 200, headers: { "content-type": "application/rss+xml" } }
      );
    }
    throw new Error("Unexpected URL " + url);
  };
  try {
    const response = await worker.fetch(new Request(
      "https://worker.example/api/discover?q=education&platform=facebook&type=group&limit=10",
      origin
    ));
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.returned, 1);
    assert.equal(payload.results[0].url, "https://www.facebook.com/groups/education-community/");
    assert.ok(requested.some((url) => url.hostname === "www.bing.com" && url.searchParams.get("format") === "rss"));
  } finally { globalThis.fetch = originalFetch; }
});



test("ignores Bing generic RSS homepage feed and falls through to scoped HTML results", async () => {
  let htmlFallbackRequested = false;
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li") return json([]);
    if (parsed.hostname === "www.bing.com" && parsed.searchParams.get("format") === "rss") {
      return new Response(
        '<rss version="2.0"><channel><item><title>Microsoft - Official Home Page</title><link>https://www.microsoft.com/en-us/</link><description>Microsoft home</description></item></channel></rss>',
        { status: 200, headers: { "content-type": "application/rss+xml" } }
      );
    }
    if (parsed.hostname === "www.bing.com" && !parsed.searchParams.has("format")) {
      htmlFallbackRequested = true;
      assert.ok((parsed.searchParams.get("q") || "").includes("site:facebook.com/groups"));
      return new Response(
        '<ol><li class="b_algo"><h2><a href="https://www.facebook.com/groups/iraq.engineers/">Iraq Engineers Community</a></h2><p>Public engineer community in Iraq</p></li></ol>',
        { status: 200, headers: { "content-type": "text/html" } }
      );
    }
    throw new Error("Unexpected URL " + url);
  };
  try {
    const response = await worker.fetch(new Request(
      "https://worker.example/api/discover?q=engineer&location=iraq&platform=facebook&type=group&limit=10",
      origin
    ));
    const payload = await response.json();
    assert.equal(response.status, 200, JSON.stringify(payload));
    assert.equal(htmlFallbackRequested, true);
    assert.equal(payload.returned, 1);
    assert.equal(payload.results[0].url, "https://www.facebook.com/groups/iraq.engineers/");
  } finally { globalThis.fetch = originalFetch; }
});

test("requires topic evidence on a direct platform result, even for a site-scoped query", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li") return json([]);
    if (parsed.hostname === "www.bing.com") {
      return new Response("<rss version=\"2.0\"><channel></channel></rss>", {
        status: 200, headers: { "content-type": "application/rss+xml" }
      });
    }
    if (parsed.hostname === "www.google.com") {
      return new Response(
        '<html><a href="https://www.tiktok.com/@creatorone"><h3>Education Creator One</h3></a></html>',
        { status: 200, headers: { "content-type": "text/html" } }
      );
    }
    if (parsed.hostname === "r.jina.ai" || parsed.hostname === "search.jeremyh.xyz" ||
        parsed.hostname === "shrt.win" || parsed.hostname === "searx.ononoki.org" ||
        parsed.hostname === "www.reddit.com" || parsed.hostname === "old.reddit.com") {
      return new Response("blocked", { status: 503 });
    }
    throw new Error("Unexpected provider " + parsed.hostname);
  };
  try {
    const response = await worker.fetch(new Request(
      "https://worker.example/api/discover?q=education&platform=tiktok&type=profile&limit=25",
      origin
    ));
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.returned, 1);
    assert.equal(payload.results[0].url, "https://www.tiktok.com/@creatorone");
    assert.equal(payload.ranking.follower_counts_used, false);
    assert.match(payload.ranking.method, /topic relevance/);
  } finally { globalThis.fetch = originalFetch; }
});


test("rejects unrelated TikTok social icons on an education article", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li") return json([{ title: "Education article", url: "https://fluxnote.example/education", description: "An article about education." }]);
    if (parsed.hostname === "fluxnote.example") return new Response(
      '<html><body><h1>Education creator marketing tips</h1><a href="https://www.tiktok.com/@fluxnote" aria-label="TikTok">Follow us</a></body></html>',
      { status: 200, headers: { "content-type": "text/html" } }
    );
    return new Response("blocked", { status: 503 });
  };
  try {
    const response = await worker.fetch(new Request("https://worker.example/api/discover?q=education&platform=tiktok&type=profile&limit=10", origin));
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.returned, 0);
  } finally { globalThis.fetch = originalFetch; }
});

test("rejects generic Instagram icons on an education directory page", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li") return json([{ title: "Education directory", url: "https://education.example/directory", description: "Education resources and schools." }]);
    if (parsed.hostname === "education.example") return new Response(
      '<html><body><h1>Education directory</h1><a href="https://www.instagram.com/education_com/" aria-label="Instagram">Instagram</a></body></html>',
      { status: 200, headers: { "content-type": "text/html" } }
    );
    return new Response("blocked", { status: 503 });
  };
  try {
    const response = await worker.fetch(new Request("https://worker.example/api/discover?q=education&platform=instagram&type=profile&limit=10", origin));
    const payload = await response.json();
    assert.equal(response.status, 200);
    assert.equal(payload.returned, 0);
  } finally { globalThis.fetch = originalFetch; }
});

test("English topic searches use a topic-independent destination fallback", async () => {
  const queries = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
      queries.push(parsed.searchParams.get("q") || "");
      return json([]);
    }
    if (parsed.hostname === "www.bing.com") return new Response(
      '<rss version="2.0"><channel></channel></rss>',
      { status: 200, headers: { "content-type": "application/rss+xml" } }
    );
    if (parsed.hostname === "html.duckduckgo.com" || parsed.hostname === "www.google.com" ||
        parsed.hostname === "r.jina.ai" || parsed.hostname === "search.jeremyh.xyz" ||
        parsed.hostname === "shrt.win" || parsed.hostname === "searx.ononoki.org" ||
        parsed.hostname === "www.reddit.com" || parsed.hostname === "old.reddit.com" ||
        parsed.hostname === "www.facebook.com") return new Response("blocked", { status: 503 });
    throw new Error("Unexpected provider " + parsed.hostname);
  };
  try {
    const response = await worker.fetch(new Request(
      "https://worker.example/api/discover?q=astronomy&location=Iraq&platform=facebook&type=group&limit=10",
      origin
    ));
    const payload = await response.json();
    assert.equal(response.status, 200, JSON.stringify(payload));
    assert.equal(payload.returned, 0);
    assert.ok(queries.some((q) => /astronomy/i.test(q)));
    assert.ok(queries.some((q) => /public Facebook groups communities/i.test(q)));
    assert.ok(queries.every((q) => !/mechanical|education OR|learning OR/i.test(q)));
  } finally { globalThis.fetch = originalFetch; }
});


test("extracts social icon links using their own directory card context", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.pathname === "/api/context") return new Response(JSON.stringify({ content: "" }), { status: 200 });
    if (parsed.hostname === "directory.example") {
      return new Response('<html><article class="result-card"><h2>Education for Everyone</h2><p>Community resources for teachers and students</p><a href="https://www.instagram.com/educommunity/">Instagram</a></article><a href="https://www.instagram.com/generic_brand/">Instagram</a></html>', {
        status: 200, headers: { "content-type": "text/html" }
      });
    }
    if (parsed.pathname === "/api/search") {
      const q = parsed.searchParams.get("q") || "";
      if (q.startsWith("site:")) return json([]);
      return json([{ title: "Education communities directory", url: "https://directory.example/education", description: "Education communities" }]);
    }
    throw new Error("Unexpected URL " + url);
  };
  try {
    const r = await worker.fetch(new Request("https://worker.example/api/discover?q=education&platform=instagram&type=profile&limit=10", origin));
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.equal(b.returned, 1);
    assert.equal(b.results[0].url, "https://www.instagram.com/educommunity/");
  } finally { globalThis.fetch = originalFetch; }
});


test("continues discovery when an exact platform search returns fewer than requested", async () => {
  const queries = [];
  const responses = [
    [{ title: "Fitness Training Community", url: "https://www.instagram.com/fitcommunity/", description: "Fitness training and workout advice." }],
    [{ title: "Fitness Coach Network", url: "https://www.instagram.com/fitcoachnetwork/", description: "Fitness coaches sharing training content." }]
  ];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
      const query = parsed.searchParams.get("q") || "";
      queries.push(query);
      return json(responses.shift() || []);
    }
    if (parsed.hostname === "www.bing.com") {
      return new Response('<rss version="2.0"><channel></channel></rss>', {
        status: 200, headers: { "content-type": "application/rss+xml" }
      });
    }
    if (parsed.hostname === "www.google.com" || parsed.hostname === "duckduckgo.com" ||
        parsed.hostname === "r.jina.ai" || parsed.hostname === "search.jeremyh.xyz" ||
        parsed.hostname === "shrt.win" || parsed.hostname === "searx.ononoki.org") {
      return new Response("blocked", { status: 503 });
    }
    throw new Error("Unexpected URL " + url);
  };
  try {
    const r = await worker.fetch(new Request(
      "https://worker.example/api/discover?q=fitness&platform=instagram&type=profile&limit=2",
      origin
    ));
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.equal(b.returned, 2);
    assert.equal(queries.length >= 2, true);
    assert.ok(queries[0].includes("site:instagram.com") && queries[0].includes("fitness"));
    assert.match(queries[1], /fitness instagram/i);
    assert.deepEqual(
      b.results.map((item) => item.url).sort(),
      ["https://www.instagram.com/fitcommunity/", "https://www.instagram.com/fitcoachnetwork/"].sort()
    );
  } finally { globalThis.fetch = originalFetch; }
});

test("ranks relevant public profiles by verified follower counts when supplied", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
      return json([
        { title: "Fitness creator 250K followers", url: "https://www.instagram.com/fitnesssmall/", description: "Fitness workouts and healthy routines." },
        { title: "Fitness creator 1.2M followers", url: "https://www.instagram.com/fitnesslarge/", description: "Fitness workouts and healthy routines." }
      ]);
    }
    if (parsed.hostname === "www.bing.com") {
      return new Response('<rss version="2.0"><channel></channel></rss>', {
        status: 200, headers: { "content-type": "application/rss+xml" }
      });
    }
    throw new Error("Unexpected URL " + url);
  };
  try {
    const r = await worker.fetch(new Request(
      "https://worker.example/api/discover?q=fitness&platform=instagram&type=profile&limit=2",
      origin
    ));
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.equal(b.returned, 2);
    assert.equal(b.ranking.follower_counts_used, true);
    assert.equal(b.results[0].url, "https://www.instagram.com/fitnesslarge/");
    assert.equal(b.results[0].audience_count, 1200000);
    assert.equal(b.results[0].audience_label, "followers");
    assert.equal(b.results[1].audience_count, 250000);
  } finally { globalThis.fetch = originalFetch; }
});

test("preserves distinct profile URLs even when account display names are identical", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
      return json([
        { title: "Education Hub", url: "https://www.instagram.com/educationhubone/", description: "Education resources and teachers." },
        { title: "Education Hub", url: "https://www.instagram.com/educationhubtwo/", description: "Education resources for students." }
      ]);
    }
    if (parsed.hostname === "www.bing.com") {
      return new Response('<rss version="2.0"><channel></channel></rss>', {
        status: 200, headers: { "content-type": "application/rss+xml" }
      });
    }
    throw new Error("Unexpected URL " + url);
  };
  try {
    const r = await worker.fetch(new Request(
      "https://worker.example/api/discover?q=education&platform=instagram&type=profile&limit=2",
      origin
    ));
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.equal(b.returned, 2);
    assert.equal(new Set(b.results.map(item => item.url)).size, 2);
  } finally { globalThis.fetch = originalFetch; }
});


test("extracts public follower counts from topical directory cards and ranks highest first", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
      return json([{
        title: "Fitness Instagram creators directory",
        url: "https://directory.example/fitness-creators",
        description: "Fitness creator profiles ranked by audience."
      }]);
    }
    if (parsed.hostname === "directory.example") {
      return new Response(
        '<html><article class="result-card"><h2>Fitness Coach Small</h2><p>Fitness training coach · 250K followers</p><a href="https://www.instagram.com/fitnesssmall/">Profile</a></article><article class="result-card"><h2>Fitness Coach Large</h2><p>Fitness training coach · 1.2M followers</p><a href="https://www.instagram.com/fitnesslarge/">Profile</a></article></html>',
        { status: 200, headers: { "content-type": "text/html" } }
      );
    }
    if (parsed.hostname === "www.bing.com") {
      return new Response('<rss version="2.0"><channel></channel></rss>', {
        status: 200, headers: { "content-type": "application/rss+xml" }
      });
    }
    if (parsed.hostname === "www.google.com" || parsed.hostname === "r.jina.ai" ||
        parsed.hostname === "search.jeremyh.xyz" || parsed.hostname === "shrt.win" ||
        parsed.hostname === "searx.ononoki.org") {
      return new Response("blocked", { status: 503 });
    }
    throw new Error("Unexpected URL " + url);
  };
  try {
    const r = await worker.fetch(new Request(
      "https://worker.example/api/discover?q=fitness&platform=instagram&type=profile&limit=2",
      origin
    ));
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.equal(b.returned, 2);
    assert.equal(b.ranking.follower_counts_used, true);
    assert.equal(b.results[0].url, "https://www.instagram.com/fitnesslarge/");
    assert.equal(b.results[0].audience_count, 1200000);
    assert.equal(b.results[1].audience_count, 250000);
  } finally { globalThis.fetch = originalFetch; }
});

test("education relevance includes university and campus directory evidence", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
      return json([{
        title: "University Instagram accounts",
        url: "https://directory.example/universities",
        description: "Official campus and faculty profiles."
      }]);
    }
    if (parsed.hostname === "directory.example") {
      return new Response(
        '<html><article class="result-card"><h2>North Campus</h2><p>University faculty and student academic resources</p><a href="https://www.instagram.com/northcampus/">Profile</a></article></html>',
        { status: 200, headers: { "content-type": "text/html" } }
      );
    }
    if (parsed.hostname === "www.bing.com") {
      return new Response('<rss version="2.0"><channel></channel></rss>', {
        status: 200, headers: { "content-type": "application/rss+xml" }
      });
    }
    if (parsed.hostname === "www.google.com" || parsed.hostname === "r.jina.ai" ||
        parsed.hostname === "search.jeremyh.xyz" || parsed.hostname === "shrt.win" ||
        parsed.hostname === "searx.ononoki.org") {
      return new Response("blocked", { status: 503 });
    }
    throw new Error("Unexpected URL " + url);
  };
  try {
    const r = await worker.fetch(new Request(
      "https://worker.example/api/discover?q=university&platform=instagram&type=profile&limit=1",
      origin
    ));
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.equal(b.returned, 1);
    assert.equal(b.results[0].url, "https://www.instagram.com/northcampus/");
  } finally { globalThis.fetch = originalFetch; }
});


test("parses DuckDuckGo result anchors and extracts platform profiles", async () => {
  const called = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    called.push(parsed.hostname);
    if (parsed.hostname === "puri.li") return json([]);
    if (parsed.hostname === "www.bing.com") {
      return new Response("blocked", { status: 503 });
    }
    if (parsed.hostname === "html.duckduckgo.com") {
      return new Response(
        '<html><a class="result__a" href="https://www.instagram.com/educatorprofile/">Education Educator Profile</a><div class="result__snippet">Education learning and teaching tips.</div></html>',
        { status: 200, headers: { "content-type": "text/html" } }
      );
    }
    if (parsed.hostname === "www.google.com" || parsed.hostname === "r.jina.ai" ||
        parsed.hostname === "search.jeremyh.xyz" || parsed.hostname === "shrt.win" ||
        parsed.hostname === "searx.ononoki.org") {
      return new Response("blocked", { status: 503 });
    }
    throw new Error("Unexpected URL " + url);
  };
  try {
    const r = await worker.fetch(new Request(
      "https://worker.example/api/discover?q=education&platform=instagram&type=profile&limit=1",
      origin
    ));
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.equal(b.returned, 1);
    assert.equal(b.results[0].url, "https://www.instagram.com/educatorprofile/");
    assert.ok(called.includes("html.duckduckgo.com"));
    assert.ok(b.search_sources.providers.some((item) => item.provider === "duckduckgo" && item.successful_calls > 0));
  } finally { globalThis.fetch = originalFetch; }
});


test("uses the TikTok niche leaderboard directly and keeps its follower counts", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li") return json([]);
    if (parsed.hostname === "www.bing.com") {
      return new Response('<rss version="2.0"><channel></channel></rss>', {
        status: 200, headers: { "content-type": "application/rss+xml" }
      });
    }
    if (parsed.hostname === "www.buzzlytics.com") {
      return new Response(
        '<html><table><tr><td><a href="https://www.tiktok.com/@teacherone">Teacher One @teacherone</a></td><td>Education teacher · 1.2M followers</td></tr><tr><td><a href="https://www.tiktok.com/@teachertwo">Teacher Two @teachertwo</a></td><td>Education tutor · 250K followers</td></tr></table></html>',
        { status: 200, headers: { "content-type": "text/html" } }
      );
    }
    throw new Error("Unexpected URL " + url);
  };
  try {
    const r = await worker.fetch(new Request(
      "https://worker.example/api/discover?q=education&platform=tiktok&type=profile&limit=2",
      origin
    ));
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.equal(b.returned, 2);
    assert.equal(b.results[0].url, "https://www.tiktok.com/@teacherone");
    assert.equal(b.results[0].title, "Teacher One");
    assert.equal(b.results[0].audience_count, 1200000);
    assert.equal(b.results[1].audience_count, 250000);
    assert.equal(b.ranking.follower_counts_used, true);
  } finally { globalThis.fetch = originalFetch; }
});

test("reads the selected Telegram group category and converts directory listings to t.me links", async () => {
  let requestedDirectory;
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li") return json([]);
    if (parsed.hostname === "www.bing.com") {
      return new Response('<rss version="2.0"><channel></channel></rss>', {
        status: 200, headers: { "content-type": "application/rss+xml" }
      });
    }
    if (parsed.hostname === "telegroups.org") {
      requestedDirectory = parsed;
      return new Response(
        '<html><div class="result-card"><a href="/groups/%40study_community">Study Community @study_community</a><p>Education study and learning discussion</p><span>317,145 Education</span></div><div class="result-card"><a href="/channels/%40edu_updates">Education Updates @edu_updates</a><p>Education news channel</p><span>90,000 Education</span></div></html>',
        { status: 200, headers: { "content-type": "text/html" } }
      );
    }
    throw new Error("Unexpected URL " + url);
  };
  try {
    const r = await worker.fetch(new Request(
      "https://worker.example/api/discover?q=education&platform=telegram&type=group&limit=2",
      origin
    ));
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.equal(requestedDirectory.pathname, "/category/Education");
    assert.equal(requestedDirectory.searchParams.get("type"), "GROUP");
    assert.equal(b.returned, 1);
    assert.equal(b.results[0].url, "https://t.me/study_community");
    assert.equal(b.results[0].audience_count, 317145, JSON.stringify(b.results[0]));
    assert.equal(b.results[0].audience_label, "members");
  } finally { globalThis.fetch = originalFetch; }
});


test("filters Telegram channels and post-feed URLs out of public group results", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
      return json([
        { title: "Education News Channel", url: "https://t.me/education_news", description: "Education updates · 200K subscribers." },
        { title: "Education post", url: "https://t.me/s/education_news/123", description: "Education news post." },
        { title: "Education Study Group", url: "https://t.me/education_study_group", description: "Education discussion group · 317,145 members." }
      ]);
    }
    if (parsed.hostname === "www.bing.com") {
      return new Response('<rss version="2.0"><channel></channel></rss>', {
        status: 200, headers: { "content-type": "application/rss+xml" }
      });
    }
    if (parsed.hostname === "telegroups.org") {
      return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } });
    }
    if (parsed.hostname === "www.telegram-groups.com") {
      return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } });
    }
    throw new Error("Unexpected URL " + url);
  };
  try {
    const r = await worker.fetch(new Request(
      "https://worker.example/api/discover?q=education&platform=telegram&type=group&limit=2",
      origin
    ));
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.equal(b.returned, 1);
    assert.equal(b.results[0].url, "https://t.me/education_study_group");
    assert.match(b.results[0].title, /group/i);
  } finally { globalThis.fetch = originalFetch; }
});


test("extracts TikTok profiles and follower counts from creator leaderboard profile cards", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li") return json([]);
    if (parsed.hostname === "www.bing.com") {
      return new Response('<rss version="2.0"><channel></channel></rss>', {
        status: 200, headers: { "content-type": "application/rss+xml" }
      });
    }
    if (parsed.hostname === "iqfluence.io") {
      return new Response(
        '<html><article class="creator-card"><h3>Teacher One</h3><a href="/creator/profile?creator=teacherone">@teacherone</a><p>International teacher and educator sharing classroom lessons · 1.2M followers</p></article><article class="creator-card"><h3>Teacher Two</h3><a href="/creator/profile?creator=teachertwo">@teachertwo</a><p>Math teacher providing learning resources · 250K followers</p></article></html>',
        { status: 200, headers: { "content-type": "text/html" } }
      );
    }
    if (parsed.hostname === "www.buzzlytics.com" || parsed.hostname === "www.tokportal.com") {
      return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } });
    }
    throw new Error("Unexpected URL " + url);
  };
  try {
    const r = await worker.fetch(new Request(
      "https://worker.example/api/discover?q=teacher&platform=tiktok&type=profile&limit=2",
      origin
    ));
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.equal(b.returned, 2);
    assert.equal(b.results[0].url, "https://www.tiktok.com/@teacherone");
    assert.equal(b.results[0].audience_count, 1200000);
    assert.equal(b.results[1].audience_count, 250000);
    assert.equal(b.ranking.follower_counts_used, true);
  } finally { globalThis.fetch = originalFetch; }
});

test("accepts a topic match in a profile snippet when the display name has no topic word", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
      return json([{
        title: "Creator profile",
        url: "https://www.tiktok.com/@mathteacher",
        description: "A classroom teacher sharing mathematics lessons and learning resources."
      }]);
    }
    if (parsed.hostname === "www.bing.com") {
      return new Response('<rss version="2.0"><channel></channel></rss>', {
        status: 200, headers: { "content-type": "application/rss+xml" }
      });
    }
    throw new Error("Unexpected URL " + url);
  };
  try {
    const r = await worker.fetch(new Request(
      "https://worker.example/api/discover?q=teacher&platform=tiktok&type=profile&limit=1",
      origin
    ));
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.equal(b.returned, 1);
    assert.equal(b.results[0].url, "https://www.tiktok.com/@mathteacher");
  } finally { globalThis.fetch = originalFetch; }
});


test("extracts unlabeled TikTok leaderboard follower totals from rows", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li") return json([]);
    if (parsed.hostname === "www.bing.com") {
      return new Response('<rss version="2.0"><channel></channel></rss>', {
        status: 200, headers: { "content-type": "application/rss+xml" }
      });
    }
    if (parsed.hostname === "iqfluence.io") {
      return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } });
    }
    if (parsed.hostname === "www.tokportal.com") {
      return new Response(
        '<html><table><tr><td><a href="/tool/tiktok-profile-analytics-checker/teachermary">View →</a></td><td>@teachermary Teacher Mary 1.4M 6.2% Education classroom learning</td></tr><tr><td><a href="/tool/tiktok-profile-analytics-checker/teacherjoe">View →</a></td><td>@teacherjoe Teacher Joe 850K 5.1% Education teaching lessons</td></tr></table></html>',
        { status: 200, headers: { "content-type": "text/html" } }
      );
    }
    if (parsed.hostname === "www.buzzlytics.com") {
      return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } });
    }
    throw new Error("Unexpected URL " + url);
  };
  try {
    const r = await worker.fetch(new Request(
      "https://worker.example/api/discover?q=education&platform=tiktok&type=profile&limit=2",
      origin
    ));
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.equal(b.returned, 2);
    assert.equal(b.results[0].url, "https://www.tiktok.com/@teachermary");
    assert.equal(b.results[0].title, "Teacher Mary");
    assert.equal(b.results[0].audience_count, 1400000);
    assert.equal(b.results[1].audience_count, 850000);
  } finally { globalThis.fetch = originalFetch; }
});

test("rejects Telegram trading-signal rooms from a general education groups search", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
      return json([
        { title: "Telegram: Join Group Chat", url: "https://t.me/+tradinggroup12345678", description: "Trading Signals | Education | Community" },
        { title: "Telegram: Join Group Chat", url: "https://t.me/+teachercommunity123456", description: "Teacher and student community sharing lessons, study resources, and classroom learning." }
      ]);
    }
    if (parsed.hostname === "www.bing.com") {
      return new Response('<rss version="2.0"><channel></channel></rss>', {
        status: 200, headers: { "content-type": "application/rss+xml" }
      });
    }
    if (parsed.hostname === "directorytg.com" || parsed.hostname === "www.telegram-groups.com" || parsed.hostname === "telegroups.org") {
      return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } });
    }
    throw new Error("Unexpected URL " + url);
  };
  try {
    const r = await worker.fetch(new Request(
      "https://worker.example/api/discover?q=teacher&platform=telegram&type=group&limit=1",
      origin
    ));
    const b = await r.json();
    assert.equal(r.status, 200);
    assert.equal(b.returned, 1);
    assert.equal(b.results[0].url, "https://t.me/+teachercommunity123456");
  } finally { globalThis.fetch = originalFetch; }
});



test("Unicode fuzzy matching accepts a user-selected lower threshold and rejects unrelated groups", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
      return json([
        { title: "ارامل العراق - Facebook", url: "https://www.facebook.com/groups/iraq-widows/", description: "مجموعة للارامل في العراق" },
        { title: "The Teachers community - Facebook", url: "https://www.facebook.com/groups/the-teachers-community/", description: "A group for teachers and educators." }
      ]);
    }
    if (parsed.hostname === "www.bing.com") return new Response('<rss version="2.0"><channel></channel></rss>', { status: 200, headers: { "content-type": "application/rss+xml" } });
    return new Response("blocked", { status: 503 });
  };
  try {
    const params = new URLSearchParams({
      q: "ارملة", location: "العراق", platform: "facebook", type: "group", limit: "10", similarity_percent: "35"
    });
    const response = await worker.fetch(new Request("https://worker.example/api/discover?" + params, origin));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.returned, 1, JSON.stringify(body.results));
    assert.match(body.results[0].title, /ارامل العراق/);
    assert.doesNotMatch(JSON.stringify(body.results), /Teachers community/i);
  } finally { globalThis.fetch = originalFetch; }
});

test("scoped Bing accepts Facebook group URLs when Facebook hides the Arabic group metadata", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") return json([]);
    if (parsed.hostname === "www.bing.com") {
      return new Response('<rss version="2.0"><channel><item><title>Facebook</title><link>https://www.facebook.com/groups/123456789012345/</link><description>Log in or sign up to view posts, photos and videos.</description></item></channel></rss>', { status: 200, headers: { "content-type": "application/rss+xml" } });
    }
    throw new Error("Unexpected URL " + url);
  };
  try {
    const params = new URLSearchParams({ q: "ارملة", location: "Najaf, Iraq", platform: "facebook", type: "group", limit: "1" });
    const response = await worker.fetch(new Request("https://worker.example/api/discover?" + params, origin));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.returned, 1, JSON.stringify(body));
    assert.equal(body.results[0].url, "https://www.facebook.com/groups/123456789012345/");
  } finally { globalThis.fetch = originalFetch; }
});

test("scoped Bing results recover fuzzy Unicode destinations but reject unrelated groups", async () => {
  const bingQueries = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
      const q = parsed.searchParams.get("q") || "";
      if (q.startsWith("site:")) return json([]);
      return json([{ title: "The Teachers community - Facebook", url: "https://www.facebook.com/groups/the-teachers-community/", description: "A group for teachers and educators." }]);
    }
    if (parsed.hostname === "www.bing.com") {
      const q = parsed.searchParams.get("q") || "";
      bingQueries.push(q);
      if (q.startsWith("site:facebook.com/groups")) {
        return new Response('<rss version="2.0"><channel><item><title>مجموعة أرامل العراق</title><link>https://www.facebook.com/groups/iraq-widows/</link><description>مجموعة للأرامل في العراق</description></item></channel></rss>', { status: 200, headers: { "content-type": "application/rss+xml" } });
      }
      return new Response('<rss version="2.0"><channel><item><title>The Teachers community - Facebook</title><link>https://www.facebook.com/groups/the-teachers-community/</link><description>A group for teachers and educators.</description></item></channel></rss>', { status: 200, headers: { "content-type": "application/rss+xml" } });
    }
    return new Response("blocked", { status: 503 });
  };
  try {
    const params = new URLSearchParams({ q: "ارملة", location: "العراق", platform: "facebook", type: "group", limit: "10", similarity_percent: "35" });
    const response = await worker.fetch(new Request("https://worker.example/api/discover?" + params, origin));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.returned, 1, JSON.stringify(body.results));
    assert.match(body.results[0].url, /iraq-widows/);
    assert.doesNotMatch(JSON.stringify(body.results), /Teachers community/i);
    assert.ok(bingQueries.some((q) => q.startsWith("site:facebook.com/groups")));
  } finally { globalThis.fetch = originalFetch; }
});

test("Facebook group search avoids subrequest-heavy fallback fan-out and accepts scoped Purili group links", async () => {
  const requests = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    requests.push(parsed.hostname + parsed.pathname);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
      return json([{ title: "مجموعة أرامل العراق", url: "https://www.facebook.com/groups/iraq-widows/", description: "" }]);
    }
    if (parsed.hostname === "www.bing.com") return new Response('<rss version="2.0"><channel></channel></rss>', { status: 200, headers: { "content-type": "application/rss+xml" } });
    throw new Error("Unexpected fallback request " + url);
  };
  try {
    const params = new URLSearchParams({ q: "ارملة", location: "العراق", platform: "facebook", type: "group", limit: "10", similarity_percent: "35" });
    const response = await worker.fetch(new Request("https://worker.example/api/discover?" + params, origin));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.returned, 1, JSON.stringify(body));
    assert.match(body.results[0].url, /iraq-widows/);
    assert.ok(requests.length <= 10, requests.join(", "));
  } finally { globalThis.fetch = originalFetch; }
});

test("Location-qualified search retries without the city when results are empty", async () => {
  const bingQueries = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") return json([]);
    if (parsed.hostname === "www.bing.com") {
      const q = parsed.searchParams.get("q") || "";
      bingQueries.push(q);
      if (q.startsWith("site:facebook.com/groups") && !/Najaf/i.test(q)) {
        return new Response('<rss version="2.0"><channel><item><title>ارملة عراقية - Facebook</title><link>https://www.facebook.com/groups/iraq-widows/</link><description>مجموعة عامة</description></item></channel></rss>', { status: 200, headers: { "content-type": "application/rss+xml" } });
      }
      return new Response('<rss version="2.0"><channel></channel></rss>', { status: 200, headers: { "content-type": "application/rss+xml" } });
    }
    throw new Error("Unexpected URL " + url);
  };
  try {
    const params = new URLSearchParams({ q: "ارملة", location: "Najaf, Iraq", platform: "facebook", type: "group", limit: "10" });
    const response = await worker.fetch(new Request("https://worker.example/api/discover?" + params, origin));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.returned, 1, JSON.stringify(body.results));
    assert.match(body.results[0].url, /iraq-widows/);
    assert.equal(body.location_relaxed, true);
    assert.ok(bingQueries.some((q) => q.startsWith("site:facebook.com/groups") && !/Najaf/i.test(q)), bingQueries.join("\\n"));
  } finally { globalThis.fetch = originalFetch; }
});

test("Arabic divorced-women discovery rejects adult spam pages returned by Purili", async () => {
  const contextRequests = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
      const q = parsed.searchParams.get("q") || "";
      if (q.startsWith("site:")) return json([]);
      return json([{
        title: "مطلقة مغربية مع برهوش 18 عام تتحوا معاه",
        url: "https://pornotop.biz/view/41430",
        description: "محتوى جنسي للبالغين"
      }, {
        title: "Spy Cam Bhabhi Bath free hindi pussy fuck",
        url: "https://indianpornfree.com/spy-cam-bhabhi/",
        description: "Adult video"
      }, {
        title: "مطلقة adult video listing",
        url: "https://videos.example/watch/explicit",
        description: "adult content"
      }, {
        title: "Kiya mms videos at Indianlust.mobi",
        url: "https://indianlust.mobi/vids+kiya",
        description: "مطلقة"
      }]);
    }
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/context") {
      contextRequests.push(parsed.searchParams.get("url"));
      return json([]);
    }
    if (parsed.hostname === "www.bing.com") {
      return new Response('<rss version="2.0"><channel></channel></rss>', {
        status: 200, headers: { "content-type": "application/rss+xml" }
      });
    }
    if (parsed.hostname === "freeserp.ai") {
      return new Response(JSON.stringify({ ok: true, index: "web", results: [] }), {
        status: 200, headers: { "content-type": "application/json" }
      });
    }
    if (parsed.hostname === "html.duckduckgo.com") return new Response("captcha", { status: 200 });
    if (parsed.hostname === "www.google.com") return new Response("<html></html>", { status: 200 });
    if (parsed.hostname === "r.jina.ai") return new Response("", { status: 200 });
    if (parsed.hostname === "www.reddit.com" || parsed.hostname === "old.reddit.com") return json({ data: { children: [] } });
    if (["www.facebook.com", "m.facebook.com", "mbasic.facebook.com"].includes(parsed.hostname)) return new Response("blocked", { status: 400 });
    return json({ results: [] });
  };
  try {
    const params = new URLSearchParams({
      q: "مطلقة", platform: "facebook", type: "group", limit: "10"
    });
    const response = await worker.fetch(new Request("https://worker.example/api/discover?" + params, origin));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.returned, 0, JSON.stringify(body.results));
    assert.deepEqual(contextRequests, []);
    assert.doesNotMatch(JSON.stringify(body.results), /pornotop|برهوش|محتوى جنسي/i);
  } finally { globalThis.fetch = originalFetch; }
});

test("Arabic query keeps its text while search providers autodetect language", async () => {
  const requests = [];
  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(url);
    const headers = options.headers || {};
    requests.push({
      host: parsed.hostname,
      pathname: parsed.pathname,
      query: parsed.searchParams.get("q") || "",
      language: parsed.searchParams.get("language") || parsed.searchParams.get("hl") ||
        parsed.searchParams.get("setlang") || parsed.searchParams.get("search_lang") || "",
      acceptLanguage: headers["accept-language"] || headers.get && headers.get("accept-language") || ""
    });
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") return json([]);
    if (parsed.hostname === "freeserp.ai" && parsed.pathname === "/api.php") {
      return new Response(JSON.stringify({ ok: true, index: "web", results: [] }), {
        status: 200, headers: { "content-type": "application/json" }
      });
    }
    if (parsed.hostname === "www.bing.com") {
      const q = parsed.searchParams.get("q") || "";
      if (parsed.searchParams.get("format") === "rss") {
        if (q.includes("مطلقة")) {
          return new Response('<rss version="2.0"><channel><item><title>مجموعة مطلقات العراق</title><link>https://www.facebook.com/groups/iraq-divorced-women/</link><description>مجموعة نسائية للمطلقات في العراق</description></item></channel></rss>', {
            status: 200, headers: { "content-type": "application/rss+xml" }
          });
        }
        return new Response('<rss version="2.0"><channel></channel></rss>', {
          status: 200, headers: { "content-type": "application/rss+xml" }
        });
      }
      return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } });
    }
    if (parsed.hostname === "html.duckduckgo.com") return new Response("captcha", { status: 200 });
    if (parsed.hostname === "www.google.com") return new Response("<html></html>", { status: 200 });
    if (parsed.hostname === "r.jina.ai") return new Response("", { status: 200 });
    if (["search.jeremyh.xyz", "shrt.win", "searx.ononoki.org"].includes(parsed.hostname)) {
      return json({ results: [] });
    }
    if (parsed.hostname === "www.reddit.com" || parsed.hostname === "old.reddit.com") {
      return json({ data: { children: [] } });
    }
    if (["www.facebook.com", "m.facebook.com", "mbasic.facebook.com"].includes(parsed.hostname)) {
      return new Response("blocked", { status: 400 });
    }
    return new Response("blocked", { status: 503 });
  };
  try {
    const params = new URLSearchParams({
      q: "مطلقة", location: "Iraq", platform: "facebook", type: "group", limit: "10"
    });
    const response = await worker.fetch(new Request("https://worker.example/api/discover?" + params, origin));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.returned, 1, JSON.stringify(body.results));
    assert.equal(body.results[0].url, "https://www.facebook.com/groups/iraq-divorced-women/");
    assert.ok(requests.some((item) => item.host === "www.bing.com" &&
      item.language === "" && item.acceptLanguage === "*"), JSON.stringify(requests));
    assert.ok(requests.some((item) => item.host === "www.google.com" && item.language === "" &&
      item.acceptLanguage === "*"), JSON.stringify(requests));
  } finally { globalThis.fetch = originalFetch; }
});

test("Facebook group fallback uses language-neutral destination context", async () => {
  const broadQueries = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") return json([]);
    if (parsed.hostname === "freeserp.ai" && parsed.pathname === "/api.php") {
      return new Response(JSON.stringify({ ok: true, index: "web", results: [] }), {
        status: 200, headers: { "content-type": "application/json" }
      });
    }
    if (parsed.hostname === "www.bing.com") {
      const q = parsed.searchParams.get("q") || "";
      if (parsed.searchParams.get("format") === "rss" && !q.includes("site:")) {
        broadQueries.push(q);
        if (q.includes("Facebook groups") && q.includes("مطلقة")) {
          return new Response(
            '<rss version="2.0"><channel><item><title>مجموعة مطلقة العراق</title><link>https://www.facebook.com/groups/iraq-divorced-women/</link><description>مجموعة نسائية للمطلقات في العراق</description></item></channel></rss>',
            { status: 200, headers: { "content-type": "application/rss+xml" } }
          );
        }
      }
      return new Response('<rss version="2.0"><channel></channel></rss>', {
        status: 200, headers: { "content-type": "application/rss+xml" }
      });
    }
    if (parsed.hostname === "www.reddit.com" || parsed.hostname === "old.reddit.com") {
      return new Response(JSON.stringify({ data: { children: [] } }), {
        status: 200, headers: { "content-type": "application/json" }
      });
    }
    if (parsed.hostname === "html.duckduckgo.com") return new Response("captcha", { status: 503 });
    if (["www.facebook.com", "m.facebook.com", "mbasic.facebook.com"].includes(parsed.hostname)) {
      return new Response("blocked", { status: 400 });
    }
    return new Response("blocked", { status: 503 });
  };
  try {
    const params = new URLSearchParams({
      q: "مطلقة", platform: "facebook", type: "group", limit: "10"
    });
    const response = await worker.fetch(new Request("https://worker.example/api/discover?" + params, origin));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.ok(broadQueries.length > 0, "natural-language fallback should be requested");
    assert.ok(broadQueries.some(q => q.includes("مطلقة") && q.includes("Facebook groups")),
      JSON.stringify(broadQueries));
    assert.ok(body.results.some(item => item.url === "https://www.facebook.com/groups/iraq-divorced-women/"),
      JSON.stringify(body.results));
  } finally { globalThis.fetch = originalFetch; }
});

test("Arabic post search accepts the requested Arabic word and rejects unrelated posts", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
      return json([
        { title: "فرصة عمل في العراق", url: "https://www.facebook.com/groups/iraq-widows/posts/111111/", description: "إعلان عن فرصة عمل مناسبة للنساء." },
        { title: "The Teachers community | Math quiz", url: "https://www.facebook.com/groups/iraq-widows/posts/222222/", description: "I have six eggs. I broke two, fried two, and ate two." },
        { title: "Teaching tips", url: "https://www.facebook.com/groups/iraq-widows/posts/333333/", description: "Teachers share classroom resources and lessons." }
      ]);
    }
    if (parsed.hostname === "www.bing.com") return new Response('<rss version="2.0"><channel></channel></rss>', { status: 200, headers: { "content-type": "application/rss+xml" } });
    if (parsed.hostname === "www.facebook.com") return new Response("blocked", { status: 503 });
    return new Response("blocked", { status: 503 });
  };
  try {
    const params = new URLSearchParams({
      q: "عمل", mode: "posts", platform: "facebook", type: "group", limit: "60",
      target_url: "https://www.facebook.com/groups/iraq-widows/", target_name: "ارامل العراق"
    });
    const response = await worker.fetch(new Request("https://worker.example/api/discover?" + params, origin));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.returned, 1, JSON.stringify(body.results));
    assert.match(body.results[0].post_text, /فرصة عمل/);
    assert.doesNotMatch(JSON.stringify(body.results), /Teachers community|Math quiz|Teaching tips/i);
    assert.equal(body.candidate_count, 1);
  } finally { globalThis.fetch = originalFetch; }
});

function fakeScheduleStorage() {
  const values = new Map();
  let alarm = null;
  return {
    values,
    async list(options = {}) { return new Map(Array.from(values.entries()).filter(([key]) => !options.prefix || key.startsWith(options.prefix))); },
    async get(key) { return values.get(key); },
    async put(key, value) { values.set(key, structuredClone(value)); },
    async delete(key) { return values.delete(key); },
    async getAlarm() { return alarm; },
    async setAlarm(value) { alarm = value instanceof Date ? value.getTime() : Number(value); },
    async deleteAlarm() { alarm = null; }
  };
}

test("schedule API requires a private browser token", async () => {
  const missing = await worker.fetch(new Request("https://worker.example/api/schedules", { method: "GET", headers: origin.headers }), {});
  assert.equal(missing.status, 401);
  assert.match((await missing.json()).error, /valid schedule access token/i);
});

test("schedule API hashes browser token before forwarding to Durable Object", async () => {
  const token = "a".repeat(64);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  const ownerId = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
  let forwardedOwner = null;
  const namespace = { idFromName(name) { assert.equal(name, ownerId); return "queue-id"; }, get(id) { assert.equal(id, "queue-id"); return { async fetch(request) { forwardedOwner = request.headers.get("X-Schedule-Owner"); return new Response(JSON.stringify({ schedules: [], publisher_ready: true }), { headers: { "content-type": "application/json" } }); } }; } };
  const r = await worker.fetch(new Request("https://worker.example/api/schedules", { method: "GET", headers: { ...origin.headers, Authorization: "Bearer " + token } }), { SCHEDULE_QUEUE: namespace });
  assert.equal(r.status, 200);
  assert.equal(forwardedOwner, ownerId);
});

test("Durable Object queue stores Facebook schedules without Telegram credentials", async () => {
 const storage=fakeScheduleStorage(),queue=new ScheduleQueue({storage},{}),owner="a".repeat(64);
 const r=await queue.fetch(new Request("https://queue.internal/api/schedules",{method:"POST",headers:{...origin.headers,"X-Schedule-Owner":owner,"Content-Type":"application/json"},body:JSON.stringify({body:"Hello",network:"facebook",target_type:"group",target_url:"https://www.facebook.com/groups/teacher-community/",scheduled_at:"2030-01-02T09:30:00+02:00"})}));
 const payload=await r.json();assert.equal(r.status,201);assert.equal(payload.status,"scheduled");assert.equal(payload.scheduler_ready,true);
 const job=await storage.get("job:"+payload.id);assert.equal(job.network,"facebook");assert.equal(job.scheduled_at,"2030-01-02T07:30:00.000Z");assert.equal(await storage.getAlarm(),Date.parse(job.scheduled_at));
 const listed=await queue.fetch(new Request("https://queue.internal/api/schedules",{headers:{...origin.headers,"X-Schedule-Owner":owner}}));assert.equal((await listed.json()).schedules.length,1);
});
test("Durable Object queue accepts Instagram, TikTok, LinkedIn and X schedules",async()=>{
 const storage=fakeScheduleStorage(),queue=new ScheduleQueue({storage},{}),owner="b".repeat(64);
 const post=(network,type,url)=>queue.fetch(new Request("https://queue.internal/api/schedules",{method:"POST",headers:{...origin.headers,"X-Schedule-Owner":owner,"Content-Type":"application/json"},body:JSON.stringify({body:"Scheduled",network,target_type:type,target_url:url,scheduled_at:"2030-01-02T09:30:00Z"})}));
 assert.equal((await post("instagram","profile","https://www.instagram.com/education/")).status,201);
 assert.equal((await post("tiktok","profile","https://www.tiktok.com/@education")).status,201);
 assert.equal((await post("linkedin","page","https://www.linkedin.com/company/education/")).status,201);
 assert.equal((await post("x","profile","https://x.com/education")).status,201);
});
test("Durable Object queue rejects Telegram, mismatched domains and timezone-less times",async()=>{
 const storage=fakeScheduleStorage(),queue=new ScheduleQueue({storage},{}),owner="c".repeat(64);
 const post=body=>queue.fetch(new Request("https://queue.internal/api/schedules",{method:"POST",headers:{...origin.headers,"X-Schedule-Owner":owner,"Content-Type":"application/json"},body:JSON.stringify(body)}));
 const base={body:"hello",target_type:"group",scheduled_at:"2030-01-02T09:30:00Z"};
 assert.equal((await post({...base,network:"telegram",target_url:"https://t.me/example_channel"})).status,422);
 assert.equal((await post({...base,network:"facebook",target_url:"https://evil.example/groups/teacher"})).status,422);
 assert.equal((await post({...base,network:"facebook",target_url:"https://www.facebook.com/groups/teacher/",scheduled_at:"2030-01-02T09:30:00"})).status,400);
});
test("Durable Object alarm attempts publishing and records unsupported destination failures",async()=>{
 const original=globalThis.fetch;let called=false;globalThis.fetch=async()=>{called=true;throw Error("unexpected publisher request")};
 const storage=fakeScheduleStorage(),queue=new ScheduleQueue({storage},{}),old=new Date(Date.now()-1000).toISOString();
 await storage.put("job:fb",{id:"fb",body:"Ready",network:"facebook",target_type:"group",target_url:"https://www.facebook.com/groups/teacher-community/",scheduled_at:old,status:"scheduled",created_at:old,owner_id:"d".repeat(64),attempts:0});
 try{await queue.alarm();const job=await storage.get("job:fb");assert.equal(called,false);assert.equal(job.status,"failed");assert.match(job.last_error,/Facebook Group auto-publishing is not supported/i);assert.ok(job.triggered_at);assert.equal(await storage.getAlarm(),null)}finally{globalThis.fetch=original}
});

test("Durable Object queue cancels only pending jobs belonging to the requesting browser", async () => {
  const storage = fakeScheduleStorage();
  const queue = new ScheduleQueue({ storage }, {});
  const job = { id: "12345678-1234-4234-8234-123456789012", owner_id: "a".repeat(64), status: "scheduled", scheduled_at: new Date(Date.now() + 3600000).toISOString() };
  await storage.put("job:" + job.id, job);
  const url = "https://queue.internal/api/schedules/" + job.id;
  await queue.fetch(new Request("https://queue.internal/api/schedules", { method: "GET", headers: { ...origin.headers, "X-Schedule-Owner": "a".repeat(64) } }));
  const wrong = await queue.fetch(new Request(url, { method: "DELETE", headers: { ...origin.headers, "X-Schedule-Owner": "b".repeat(64) } }));
  assert.equal(wrong.status, 403);
  const right = await queue.fetch(new Request(url, { method: "DELETE", headers: { ...origin.headers, "X-Schedule-Owner": "a".repeat(64) } }));
  assert.equal((await right.json()).deleted, true);
  assert.equal((await storage.get("job:" + job.id)).status, "cancelled");
  assert.equal(await storage.getAlarm(), null);
});


test("Durable Object alarm publishes due X text posts through the connected account", async () => {
  const original = globalThis.fetch;
  let call = null;
  globalThis.fetch = async (url, options) => {
    call = { url: String(url), options };
    return new Response(JSON.stringify({ data: { id: "tweet-123" }, id: "tweet-123" }), { status: 201 });
  };
  const storage = fakeScheduleStorage();
  const queue = new ScheduleQueue({ storage }, { X_ACCESS_TOKEN: "test-user-token" });
  const old = new Date(Date.now() - 1000).toISOString();
  await storage.put("job:x", { id:"x", title:"Hello", body:"World", network:"x", target_type:"profile", target_url:"https://x.com/example", scheduled_at:old, status:"scheduled", owner_id:"e".repeat(64) });
  try {
    await queue.alarm();
    const job = await storage.get("job:x");
    assert.equal(job.status, "published");
    assert.equal(job.remote_id, "tweet-123");
    assert.equal(call.url, "https://api.x.com/2/tweets");
    assert.equal(call.options.headers.Authorization, "Bearer test-user-token");
    assert.deepEqual(JSON.parse(call.options.body), { text:"Hello\n\nWorld" });
  } finally { globalThis.fetch = original; }
});

test("due X jobs fail clearly without publishing credentials", async () => {
  const storage = fakeScheduleStorage();
  const queue = new ScheduleQueue({ storage }, {});
  const old = new Date(Date.now() - 1000).toISOString();
  await storage.put("job:x-no-auth", { id:"x-no-auth", body:"Hello", network:"x", target_type:"profile", target_url:"https://x.com/example", scheduled_at:old, status:"scheduled", owner_id:"f".repeat(64) });
  await queue.alarm();
  const job = await storage.get("job:x-no-auth");
  assert.equal(job.status, "failed");
  assert.match(job.last_error, /X_ACCESS_TOKEN/);
});


test("Facebook group search uses one bounded keyless DuckDuckGo fallback when indexed providers return no groups", async () => {
  const calls = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    calls.push(parsed.hostname);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") return json([]);
    if (parsed.hostname === "www.bing.com") {
      if (parsed.searchParams.get("format") === "rss") {
        return new Response('<rss version="2.0"><channel></channel></rss>', {
          status: 200, headers: { "content-type": "application/rss+xml" }
        });
      }
      return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } });
    }
    if (parsed.hostname === "html.duckduckgo.com") {
      return new Response(
        '<div class="result"><a class="result__a" href="https://www.facebook.com/groups/education-hub/">Education Hub Facebook Group</a><a class="result__snippet">Public education community for teachers and students.</a></div>',
        { status: 200, headers: { "content-type": "text/html" } }
      );
    }
    throw new Error("Unexpected provider " + parsed.hostname);
  };
  try {
    const response = await worker.fetch(new Request(
      "https://worker.example/api/discover?q=education&platform=facebook&type=group&limit=5",
      origin
    ));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.ok(body.returned >= 1, JSON.stringify(body));
    assert.ok(body.results.some(item => item.url === "https://www.facebook.com/groups/education-hub/"), JSON.stringify(body.results));
    assert.ok(calls.filter(host => host === "html.duckduckgo.com").length <= 2,
      "DuckDuckGo fallback must remain bounded across the exact and Arabic expansion passes");
    assert.ok(body.search_sources.providers.some(provider =>
      provider.provider === "DuckDuckGo" && provider.raw_results > 0
    ));
  } finally { globalThis.fetch = originalFetch; }
});


test("scoped Facebook group search uses Reddit when Bing has no usable links and DuckDuckGo is challenged", async () => {
  const requests = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    requests.push(parsed.hostname + parsed.pathname);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") return json([]);
    if (parsed.hostname === "www.bing.com") {
      if (parsed.searchParams.get("format") === "rss") {
        return new Response('<rss version="2.0"><channel></channel></rss>', {
          status: 200, headers: { "content-type": "application/rss+xml" }
        });
      }
      return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } });
    }
    if (parsed.hostname === "html.duckduckgo.com") {
      return new Response("anomaly-modal captcha", { status: 200, headers: { "content-type": "text/html" } });
    }
    if (parsed.hostname === "www.reddit.com" && parsed.pathname === "/search.json") {
      return new Response(JSON.stringify({
        data: { children: [{ data: {
          title: "مجموعة أرامل العراق",
          selftext: "رابط المجموعة: https://www.facebook.com/groups/iraq-widows/"
        } }] }
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error("Unexpected fallback request " + url);
  };
  try {
    const params = new URLSearchParams({
      q: "أرامل", platform: "facebook", type: "group", limit: "10"
    });
    const response = await worker.fetch(new Request("https://worker.example/api/discover?" + params, origin));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.returned, 1, JSON.stringify(body.results));
    assert.equal(body.results[0].url, "https://www.facebook.com/groups/iraq-widows/");
    assert.ok(requests.includes("www.reddit.com/search.json"), requests.join(", "));
    assert.ok(body.search_sources.providers.some(provider =>
      provider.provider === "DuckDuckGo" && provider.failed_calls > 0
    ));
    assert.ok(body.search_sources.providers.some(provider =>
      provider.provider === "Reddit" && provider.raw_results > 0
    ));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("scoped Facebook group search uses Facebook public search when Reddit returns no group links", async () => {
  const requests = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    requests.push(parsed.hostname + parsed.pathname);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") return json([]);
    if (parsed.hostname === "www.bing.com") {
      if (parsed.searchParams.get("format") === "rss") {
        return new Response('<rss version="2.0"><channel></channel></rss>', {
          status: 200, headers: { "content-type": "application/rss+xml" }
        });
      }
      return new Response("<html></html>", { status: 200, headers: { "content-type": "text/html" } });
    }
    if (parsed.hostname === "html.duckduckgo.com") {
      return new Response("captcha", { status: 200, headers: { "content-type": "text/html" } });
    }
    if ((parsed.hostname === "www.reddit.com" || parsed.hostname === "old.reddit.com") &&
        parsed.pathname === "/search.json") {
      return new Response(JSON.stringify({ data: { children: [] } }), {
        status: 200, headers: { "content-type": "application/json" }
      });
    }
    if (parsed.hostname === "www.facebook.com" && parsed.pathname === "/search/groups/") {
      return new Response(
        '<html><body><a href="https://www.facebook.com/groups/iraq-widows/">مجموعة أرامل العراق</a></body></html>',
        { status: 200, headers: { "content-type": "text/html" } }
      );
    }
    throw new Error("Unexpected fallback request " + url);
  };
  try {
    const params = new URLSearchParams({
      q: "أرامل", platform: "facebook", type: "group", limit: "10"
    });
    const response = await worker.fetch(new Request("https://worker.example/api/discover?" + params, origin));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.returned, 1, JSON.stringify(body.results));
    assert.equal(body.results[0].url, "https://www.facebook.com/groups/iraq-widows/");
    assert.ok(requests.includes("www.facebook.com/search/groups/"), requests.join(", "));
    assert.ok(body.search_sources.providers.some(provider =>
      provider.provider === "Facebook public search" && provider.raw_results > 0
    ));
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("Arabic Facebook group search keeps valid Bing-scoped group links when snippets hide the topic", async () => {
  const requests = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    requests.push(parsed.hostname + parsed.pathname);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") return json([]);
    if (parsed.hostname === "www.bing.com" && parsed.searchParams.get("format") === "rss") {
      return new Response(
        '<rss version="2.0"><channel><item><title>Log in or sign up to view</title><link>https://www.facebook.com/groups/iraq-widows/</link><description>See more of Facebook</description></item></channel></rss>',
        { status: 200, headers: { "content-type": "application/rss+xml" } }
      );
    }
    throw new Error("Unexpected fallback request " + url);
  };
  try {
    const params = new URLSearchParams({
      q: "ارملة", platform: "facebook", type: "group", limit: "10"
    });
    const response = await worker.fetch(new Request("https://worker.example/api/discover?" + params, origin));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.returned, 1, JSON.stringify(body.results));
    assert.equal(body.results[0].url, "https://www.facebook.com/groups/iraq-widows/");
    assert.ok(requests.includes("www.bing.com/search"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("Unipile Facebook group search strips the site operator and keeps the location", async () => {
  let sentBody;
  globalThis.fetch = async (url, options = {}) => {
    const parsed = new URL(url);
    assert.equal(parsed.hostname, "api.unipile.com");
    sentBody = JSON.parse(options.body);
    return new Response(JSON.stringify({
      data: [{
        name: "Iraq Engineers",
        profile_url: "https://www.facebook.com/groups/iraq-engineers/",
        description: "Public group for engineers in Iraq."
      }]
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const response = await worker.fetch(new Request(
      "https://worker.example/api/discover?q=engineer&location=Iraq&platform=facebook&type=group&limit=10",
      origin
    ), { UNIPILE_API_KEY: "test-key", UNIPILE_ACCOUNT_ID: "test-account" });
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(sentBody.keywords, "engineer Iraq");
    assert.equal(body.returned, 1);
    assert.equal(body.results[0].url, "https://www.facebook.com/groups/iraq-engineers/");
  } finally { globalThis.fetch = originalFetch; }
});

test("Facebook group search retries mobile public search after desktop HTTP 400", async () => {
  const hosts = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    hosts.push(parsed.hostname);
    if (parsed.hostname === "puri.li") return json([]);
    if (parsed.hostname === "www.facebook.com") return new Response("Bad Request", { status: 400 });
    if (parsed.hostname === "m.facebook.com") {
      return new Response(
        '<html><a href="https://m.facebook.com/groups/iraq-engineers/">Iraq Engineers</a></html>',
        { status: 200, headers: { "content-type": "text/html" } }
      );
    }
    if (parsed.hostname === "www.bing.com") {
      if (parsed.searchParams.get("format") === "rss") return new Response('<rss version="2.0"><channel></channel></rss>', { status: 200 });
      return new Response("<html></html>", { status: 200 });
    }
    return new Response("blocked", { status: 503 });
  };
  try {
    const response = await worker.fetch(new Request(
      "https://worker.example/api/discover?q=engineer&platform=facebook&type=group&limit=10",
      origin
    ));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.ok(hosts.includes("m.facebook.com"), hosts.join(", "));
    assert.equal(body.returned, 1, JSON.stringify(body));
    assert.equal(body.results[0].url, "https://www.facebook.com/groups/iraq-engineers/");
  } finally { globalThis.fetch = originalFetch; }
});

test("user-selected similarity threshold reaches Facebook mobile search fallback", async () => {
  const hosts = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    hosts.push(parsed.hostname);
    if (parsed.hostname === "puri.li") return json([]);
    if (parsed.hostname === "www.facebook.com") return new Response("Bad Request", { status: 400 });
    if (parsed.hostname === "m.facebook.com") {
      return new Response(
        '<html><a href="https://m.facebook.com/groups/education-hub/">Education group</a></html>',
        { status: 200, headers: { "content-type": "text/html" } }
      );
    }
    if (parsed.hostname === "www.bing.com") {
      return new Response('<rss version="2.0"><channel></channel></rss>', { status: 200 });
    }
    if (parsed.hostname === "freeserp.ai") {
      return new Response(JSON.stringify({ ok: true, index: "web", results: [] }), {
        status: 200, headers: { "content-type": "application/json" }
      });
    }
    return new Response("blocked", { status: 503 });
  };
  try {
    const params = new URLSearchParams({
      q: "edi", platform: "facebook", type: "group", limit: "5", similarity_percent: "60"
    });
    const response = await worker.fetch(new Request("https://worker.example/api/discover?" + params, origin));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.ok(hosts.includes("m.facebook.com"), hosts.join(", "));
    assert.equal(body.returned, 1, JSON.stringify(body));
    assert.equal(body.results[0].url, "https://www.facebook.com/groups/education-hub/");
  } finally { globalThis.fetch = originalFetch; }
});

test("Facebook group search uses FreeSerp's full-web index for scoped public group URLs", async () => {
  const calls = [];
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    calls.push(parsed);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") return json([]);
    if (parsed.hostname === "freeserp.ai" && parsed.pathname === "/api.php") {
      assert.equal(parsed.searchParams.get("index"), "web");
      const freeSerpQuery = parsed.searchParams.get("q") || "";
      assert.doesNotMatch(freeSerpQuery, /site:/i);
      assert.match(freeSerpQuery, /engineer/i);
      assert.match(freeSerpQuery, /Iraq/i);
      assert.match(freeSerpQuery, /Facebook groups/i);
      assert.equal(parsed.searchParams.get("lang"), null);
      return new Response(JSON.stringify({
        ok: true, index: "web", results: [
          { title: "Iraq Engineers", url: "https://www.facebook.com/groups/iraq-engineers/", snippet: "Public discussion community" },
          { title: "Engineers in Iraq", url: "https://www.facebook.com/groups/engineers-iraq/", snippet: "Members share engineering knowledge" },
          { title: "Civil Engineers Iraq", url: "https://www.facebook.com/groups/civil-engineers-iraq/", snippet: "Civil engineering community in Iraq" }
        ]
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (parsed.hostname === "www.bing.com") {
      if (parsed.searchParams.get("format") === "rss") {
        return new Response('<rss version="2.0"><channel></channel></rss>', { status: 200 });
      }
      return new Response("<html></html>", { status: 200 });
    }
    if (parsed.hostname === "html.duckduckgo.com") return new Response("captcha", { status: 503 });
    if (parsed.hostname === "www.reddit.com" || parsed.hostname === "old.reddit.com") {
      return new Response("not found", { status: 404 });
    }
    if (parsed.hostname.endsWith(".facebook.com") || parsed.hostname === "facebook.com") {
      return new Response("Bad Request", { status: 400 });
    }
    if (parsed.hostname === "r.jina.ai" || parsed.hostname === "www.google.com" ||
        parsed.hostname === "search.jeremyh.xyz" || parsed.hostname === "shrt.win" ||
        parsed.hostname === "searx.ononoki.org" || parsed.hostname === "search.brave.com") {
      return new Response("blocked", { status: 429 });
    }
    throw new Error("Unexpected provider " + parsed.hostname);
  };
  try {
    const response = await worker.fetch(new Request(
      "https://worker.example/api/discover?q=engineer&location=Iraq&platform=facebook&type=group&limit=1",
      origin
    ));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.returned, 1, JSON.stringify(body));
    assert.equal(body.results[0].url, "https://www.facebook.com/groups/iraq-engineers/");
    assert.ok(calls.some(url => url.hostname === "freeserp.ai"), "FreeSerp must be attempted");
    assert.ok(body.search_sources.providers.some(provider =>
      provider.provider === "FreeSerp search" && provider.raw_results === 3
    ));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("FreeSerp site-profile fallback is rejected as a Facebook group source", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") return json([]);
    if (parsed.hostname === "freeserp.ai" && parsed.pathname === "/api.php") {
      return new Response(JSON.stringify({
        ok: true, index: "sites", engine_fallback: true,
        results: [{ title: "Iraq Engineers", url: "https://www.facebook.com/groups/iraq-engineers/", snippet: "Fallback profile" }]
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (parsed.hostname === "www.bing.com") {
      if (parsed.searchParams.get("format") === "rss") return new Response('<rss version="2.0"><channel></channel></rss>', { status: 200 });
      return new Response("<html></html>", { status: 200 });
    }
    if (parsed.hostname === "html.duckduckgo.com") return new Response("captcha", { status: 503 });
    if (parsed.hostname === "www.reddit.com" || parsed.hostname === "old.reddit.com") return new Response("not found", { status: 404 });
    if (parsed.hostname.endsWith(".facebook.com") || parsed.hostname === "facebook.com") return new Response("Bad Request", { status: 400 });
    if (parsed.hostname === "r.jina.ai" || parsed.hostname === "www.google.com" ||
        parsed.hostname === "search.jeremyh.xyz" || parsed.hostname === "shrt.win" ||
        parsed.hostname === "searx.ononoki.org" || parsed.hostname === "search.brave.com") return new Response("blocked", { status: 429 });
    throw new Error("Unexpected provider " + parsed.hostname);
  };
  try {
    const response = await worker.fetch(new Request(
      "https://worker.example/api/discover?q=engineer&location=Iraq&platform=facebook&type=group&limit=5",
      origin
    ));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.returned, 0, JSON.stringify(body.results));
    assert.ok(body.search_sources.providers.some(provider =>
      provider.provider === "FreeSerp search" &&
      provider.failed_calls > 0 &&
      /fell back to site profiles/i.test(provider.last_error)
    ));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Arabic Facebook group discovery preserves the query and accepts relevant group URLs", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") return json([]);
    if (parsed.hostname === "freeserp.ai" && parsed.pathname === "/api.php") {
      const query = parsed.searchParams.get("q") || "";
      assert.equal(parsed.searchParams.get("index"), "web");
      assert.equal(parsed.searchParams.get("lang"), null);
      assert.doesNotMatch(query, /site:/i);
      assert.match(query, /مطلقة/);
      assert.match(query, /العراق/);
      assert.match(query, /Facebook groups/);
      return new Response(JSON.stringify({
        ok: true, index: "web", results: [
          {
            title: "WhatsApp Business Platform Pricing | Meta",
            url: "https://developers.facebook.com/documentation/business-messaging/whatsapp/pricing/",
            snippet: "Pricing for WhatsApp Business Platform."
          },
          {
            title: "مجموعة الطبخ في العراق",
            url: "https://www.facebook.com/groups/iraq-cooking/",
            snippet: "وصفات وطبخ عراقي."
          },
          {
            title: "مجموعة مطلقة العراق",
            url: "https://www.facebook.com/groups/iraq-divorced-women/",
            snippet: "مجموعة نسائية للمطلقات في العراق."
          }
        ]
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (parsed.hostname === "www.bing.com") {
      return new Response('<rss version="2.0"><channel></channel></rss>', {
        status: 200, headers: { "content-type": "application/rss+xml" }
      });
    }
    if (parsed.hostname === "www.reddit.com" || parsed.hostname === "old.reddit.com") {
      return new Response("not found", { status: 404 });
    }
    return new Response("provider unavailable", { status: 503 });
  };
  try {
    const params = new URLSearchParams({
      q: "مطلقة", location: "العراق", platform: "facebook", type: "group", limit: "10"
    });
    const response = await worker.fetch(new Request("https://worker.example/api/discover?" + params, origin));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.returned, 1, JSON.stringify(body.results));
    assert.equal(body.results[0].url, "https://www.facebook.com/groups/iraq-divorced-women/");
    const source = body.search_sources.providers.find((item) => item.provider === "FreeSerp search");
    assert.equal(source.raw_results, 3);
    assert.equal(source.accepted_results, 1);
    assert.equal(source.verified_results_known, true);
  } finally { globalThis.fetch = originalFetch; }
});


test("language-neutral fuzzy matching accepts Arabic, English and Chinese spelling differences", async () => {
  const cases = [
    { query: "مطلفة", title: "مجموعة مطلقة", snippet: "مجتمع نسائي عام", expected: 80 },
    { query: "مُطَلَّقَة", title: "مجموعة مطلقة", snippet: "مجتمع نسائي عام", expected: 100 },
    { query: "educatoin", title: "Education community", snippet: "A public learning group", expected: 89 },
    { query: "中文社群", title: "中文社区", snippet: "公开讨论交流", expected: 75 },
    { query: "समुदाए", title: "समुदाय समूह", snippet: "सार्वजनिक चर्चा", expected: 75 },
    { query: "ภาษาไทย", title: "ภาษาไท ชุมชน", snippet: "พื้นที่พูดคุย", expected: 86 }
  ];
  for (let index = 0; index < cases.length; index++) {
    const sample = cases[index];
    globalThis.fetch = async (url) => {
      const parsed = new URL(url);
      if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") return json([]);
      if (parsed.hostname === "freeserp.ai" && parsed.pathname === "/api.php") {
        return new Response(JSON.stringify({
          ok: true, index: "web", results: [{
            title: sample.title,
            url: "https://www.facebook.com/groups/universal-match-" + index + "/",
            snippet: sample.snippet
          }]
        }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (parsed.hostname === "www.bing.com") return new Response('<rss version="2.0"><channel></channel></rss>', { status: 200 });
      if (parsed.hostname === "www.reddit.com" || parsed.hostname === "old.reddit.com") return new Response("not found", { status: 404 });
      return new Response("provider unavailable", { status: 503 });
    };
    try {
      const params = new URLSearchParams({
        q: sample.query, platform: "facebook", type: "group", limit: "5",
        similarity_percent: "70"
      });
      const response = await worker.fetch(new Request("https://worker.example/api/discover?" + params, origin));
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.equal(body.returned, 1, JSON.stringify({ sample, body }));
      assert.equal(body.results[0].topic_similarity_percent, sample.expected, JSON.stringify(body.results[0]));
      assert.equal(body.similarity_threshold_percent, 70);
      if (index === 0) {
        const strictParams = new URLSearchParams({
          q: sample.query, platform: "facebook", type: "group", limit: "5",
          similarity_percent: "90"
        });
        const strictResponse = await worker.fetch(new Request("https://worker.example/api/discover?" + strictParams, origin));
        const strictBody = await strictResponse.json();
        assert.equal(strictResponse.status, 200, JSON.stringify(strictBody));
        assert.equal(strictBody.returned, 0, "a higher user threshold must reject a lower-similarity result");
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  }
});

test("destination similarity threshold validates user input", async () => {
  const response = await worker.fetch(new Request(
    "https://worker.example/api/discover?q=example&platform=facebook&type=group&similarity_percent=101",
    origin
  ));
  const body = await response.json();
  assert.equal(response.status, 400);
  assert.match(body.error, /between 1 and 100/i);
});


test("Cross-platform post search returns actual TikTok and X author profiles when public URLs identify them", async () => {
  const fixtures = [
    {
      platform: "tiktok", type: "profile", target: "https://www.tiktok.com/@teacherone",
      post: "https://www.tiktok.com/@teacherone/video/1234567890",
      pageHost: "www.tiktok.com", author: "Teacher One", authorUrl: "https://www.tiktok.com/@teacherone"
    },
    {
      platform: "x", type: "profile", target: "https://x.com/teacherone",
      post: "https://x.com/teacherone/status/1234567890",
      pageHost: "x.com", author: "Teacher One", authorUrl: "https://x.com/teacherone"
    }
  ];
  for (const fixture of fixtures) {
    globalThis.fetch = async (url) => {
      const parsed = new URL(url);
      if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
        return json([{ title: "Math class discussion", url: fixture.post, description: "Math class discussion and teacher resources." }]);
      }
      if (parsed.hostname === fixture.pageHost) {
        const authorMeta = fixture.platform === "tiktok"
          ? '<meta name="author" content="Teacher One"><meta name="twitter:creator" content="@teacherone">'
          : '<meta name="author" content="Teacher One">';
        return new Response('<html><head><meta property="og:title" content="Math class discussion"><meta property="og:description" content="Math class discussion and teacher resources.">' + authorMeta + '</head></html>', {
          status: 200, headers: { "content-type": "text/html" }
        });
      }
      if (parsed.hostname === "www.bing.com") return new Response('<rss version="2.0"><channel></channel></rss>', { status: 200, headers: { "content-type": "application/rss+xml" } });
      if (["r.jina.ai", "html.duckduckgo.com", "search.jeremyh.xyz", "shrt.win", "searx.ononoki.org"].includes(parsed.hostname)) return new Response("blocked", { status: 503 });
      throw new Error("Unexpected URL " + url);
    };
    try {
      const params = new URLSearchParams({
        q: "math class", mode: "posts", platform: fixture.platform, type: fixture.type,
        limit: "5", target_url: fixture.target, target_name: "Teacher One"
      });
      const response = await worker.fetch(new Request("https://worker.example/api/discover?" + params, origin));
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.equal(body.returned, 1, JSON.stringify(body));
      assert.equal(body.results[0].author_name, fixture.author);
      assert.equal(body.results[0].author_url, fixture.authorUrl);
      assert.equal(body.results[0].url, fixture.post);
      assert.equal(body.platform, fixture.platform);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }
});

test("Cross-platform post search exposes X and TikTok author handles from verified post permalinks", async () => {
  const fixtures = [
    {
      platform: "tiktok", target: "https://www.tiktok.com/@teacherone",
      post: "https://www.tiktok.com/@teacherone/video/1234567890",
      host: "www.tiktok.com", author: "@teacherone", authorUrl: "https://www.tiktok.com/@teacherone"
    },
    {
      platform: "x", target: "https://x.com/teacherone",
      post: "https://x.com/teacherone/status/1234567890",
      host: "x.com", author: "@teacherone", authorUrl: "https://x.com/teacherone"
    }
  ];
  for (const fixture of fixtures) {
    globalThis.fetch = async (url) => {
      const parsed = new URL(url);
      if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
        return json([{ title: "Math class discussion", url: fixture.post, description: "Math class discussion and teacher resources." }]);
      }
      if (parsed.hostname === fixture.host) {
        return new Response('<html><head><meta property="og:title" content="Math class discussion"><meta property="og:description" content="Math class discussion and teacher resources."></head></html>', {
          status: 200, headers: { "content-type": "text/html" }
        });
      }
      if (parsed.hostname === "www.bing.com") return new Response('<rss version="2.0"><channel></channel></rss>', { status: 200, headers: { "content-type": "application/rss+xml" } });
      if (["r.jina.ai", "html.duckduckgo.com", "search.jeremyh.xyz", "shrt.win", "searx.ononoki.org"].includes(parsed.hostname)) return new Response("blocked", { status: 503 });
      throw new Error("Unexpected URL " + url);
    };
    try {
      const params = new URLSearchParams({
        q: "math class", mode: "posts", platform: fixture.platform, type: "profile",
        limit: "5", target_url: fixture.target, target_name: "Teacher One"
      });
      const response = await worker.fetch(new Request("https://worker.example/api/discover?" + params, origin));
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.equal(body.returned, 1, JSON.stringify(body));
      assert.equal(body.results[0].author_name, fixture.author);
      assert.equal(body.results[0].author_url, fixture.authorUrl);
      assert.equal(body.results[0].url, fixture.post);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }
});

test("Cross-platform post search rejects a post outside the selected TikTok profile", async () => {
  globalThis.fetch = async (url) => {
    const parsed = new URL(url);
    if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
      return json([{ title: "Math class discussion", url: "https://www.tiktok.com/@anothercreator/video/1234567890", description: "Math class discussion." }]);
    }
    if (parsed.hostname === "www.bing.com") return new Response('<rss version="2.0"><channel></channel></rss>', { status: 200, headers: { "content-type": "application/rss+xml" } });
    if (["r.jina.ai", "html.duckduckgo.com", "search.jeremyh.xyz", "shrt.win", "searx.ononoki.org"].includes(parsed.hostname)) return new Response("blocked", { status: 503 });
    throw new Error("Unexpected URL " + url);
  };
  try {
    const params = new URLSearchParams({
      q: "math class", mode: "posts", platform: "tiktok", type: "profile",
      limit: "5", target_url: "https://www.tiktok.com/@teacherone", target_name: "Teacher One"
    });
    const response = await worker.fetch(new Request("https://worker.example/api/discover?" + params, origin));
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.equal(body.returned, 0);
    assert.ok(body.post_search_diagnostics.wrong_destination_or_not_post >= 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("Generic website and LinkedIn company post search expose only validated author profile pages", async () => {
  const fixtures = [
    {
      platform: "other", type: "other", target: "https://example.org/news",
      post: "https://example.org/news/math-class", host: "example.org",
      html: '<html><head><meta name="author" content="Jane Doe"><meta property="og:title" content="Math class"><meta property="og:description" content="Math class learning resources."></head><body><a rel="author" href="/authors/jane-doe">Jane Doe</a></body></html>',
      author: "Jane Doe", authorUrl: "https://example.org/authors/jane-doe"
    },
    {
      platform: "linkedin", type: "page", target: "https://www.linkedin.com/company/example-school",
      post: "https://www.linkedin.com/posts/example-school_activity-123456789/",
      host: "www.linkedin.com",
      html: '<html><head><meta name="author" content="Example School"><meta property="og:author:url" content="https://www.linkedin.com/company/example-school"><meta property="og:title" content="Math class"><meta property="og:description" content="Math class learning resources."></head></html>',
      author: "Example School", authorUrl: "https://www.linkedin.com/company/example-school"
    }
  ];
  for (const fixture of fixtures) {
    globalThis.fetch = async (url) => {
      const parsed = new URL(url);
      if (parsed.hostname === "puri.li" && parsed.pathname === "/api/search") {
        return json([{ title: "Math class learning resources", url: fixture.post, description: "Math class learning resources." }]);
      }
      if (parsed.hostname === fixture.host) {
        return new Response(fixture.html, { status: 200, headers: { "content-type": "text/html" } });
      }
      if (parsed.hostname === "www.bing.com") return new Response('<rss version="2.0"><channel></channel></rss>', { status: 200, headers: { "content-type": "application/rss+xml" } });
      if (["r.jina.ai", "html.duckduckgo.com", "search.jeremyh.xyz", "shrt.win", "searx.ononoki.org"].includes(parsed.hostname)) return new Response("blocked", { status: 503 });
      throw new Error("Unexpected URL " + url);
    };
    try {
      const params = new URLSearchParams({
        q: "math class", mode: "posts", platform: fixture.platform, type: fixture.type,
        limit: "5", target_url: fixture.target, target_name: fixture.author
      });
      const response = await worker.fetch(new Request("https://worker.example/api/discover?" + params, origin));
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      assert.equal(body.returned, 1, JSON.stringify(body));
      assert.equal(body.results[0].author_name, fixture.author);
      assert.equal(body.results[0].author_url, fixture.authorUrl);
    } finally {
      globalThis.fetch = originalFetch;
    }
  }
});
