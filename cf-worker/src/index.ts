import { D1Shortener } from "./db";
import {
  getPublicDomain,
  getSelfHosts,
  isExpired,
  parseShortOptions,
  RESERVED_PATHS,
  VALID_LOOKUP_CODE_RE,
  validateURL,
} from "./shortener";
import { renderIndexPage, renderInterstitialPage } from "./templates";
import { Env, HttpError, ServiceStats, URLRecord } from "./types";

const BING_DAILY_URL =
  "https://www.bing.com/HPImageArchive.aspx?format=js&idx=0&n=1&mkt=zh-CN";
const MAX_POST_BODY_BYTES = 4096;

const CLI_UA_RE = /(curl|wget|httpie|python-requests|go-http-client)/i;

const HTML_SECURITY_HEADERS: Record<string, string> = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
};

function isCliClient(request: Request): boolean {
  const ua = request.headers.get("user-agent") ?? "";
  return CLI_UA_RE.test(ua);
}

function getDefaultCache(): Cache | undefined {
  return typeof caches !== "undefined" ? caches.default : undefined;
}

/**
 * Builds an Edge Cache key scoped to the active zone/request origin so caches.default
 * actually caches entries on Cloudflare custom domains.
 */
function buildZoneCacheKey(requestUrl: string, cachePath: string): Request {
  const keyUrl = new URL(cachePath, requestUrl);
  return new Request(keyUrl.toString(), { method: "GET" });
}

function maybeStripBodyForHead(response: Response, method: string): Response {
  if (method !== "HEAD") return response;
  return new Response(null, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

async function readLimitedText(request: Request, maxBytes: number): Promise<string> {
  const contentLength = request.headers.get("content-length");
  if (contentLength !== null) {
    const parsedLen = Number(contentLength);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      throw new HttpError(413, "request body too large");
    }
  }

  if (!request.body) {
    return "";
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new HttpError(413, "request body too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

async function getBingDailyImage(requestUrl: string, ctx?: ExecutionContext): Promise<string> {
  const cacheKey = buildZoneCacheKey(requestUrl, "/__cache/bing-daily");
  const cache = getDefaultCache();

  if (cache) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      return await cached.text();
    }
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1500);
  try {
    const resp = await fetch(BING_DAILY_URL, { signal: controller.signal });
    if (!resp.ok) return "";
    const data = (await resp.json()) as { images?: Array<{ url?: string }> };
    const urlPath = data.images?.[0]?.url;
    if (!urlPath || !urlPath.startsWith("/")) return "";
    const fullUrl = `https://www.bing.com${urlPath}`;

    if (cache) {
      const toCache = new Response(fullUrl, {
        headers: { "cache-control": "public, max-age=3600" },
      });
      if (ctx) {
        ctx.waitUntil(cache.put(cacheKey, toCache));
      } else {
        await cache.put(cacheKey, toCache);
      }
    }
    return fullUrl;
  } catch {
    return "";
  } finally {
    clearTimeout(timer);
  }
}

async function getStatsWithEdgeCache(
  requestUrl: string,
  shortener: D1Shortener,
  ctx?: ExecutionContext,
): Promise<ServiceStats> {
  const cacheKey = buildZoneCacheKey(requestUrl, "/__cache/stats");
  const cache = getDefaultCache();

  if (cache) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      return (await cached.json()) as ServiceStats;
    }
  }

  const stats = await shortener.getStats();
  if (cache) {
    const toCache = new Response(JSON.stringify(stats), {
      headers: {
        "content-type": "application/json",
        "cache-control": "public, max-age=30",
      },
    });
    if (ctx) {
      ctx.waitUntil(cache.put(cacheKey, toCache));
    } else {
      await cache.put(cacheKey, toCache);
    }
  }
  return stats;
}

async function lookupWithEdgeCache(
  requestUrl: string,
  short: string,
  shortener: D1Shortener,
  ctx?: ExecutionContext,
): Promise<URLRecord | null> {
  const cacheKey = buildZoneCacheKey(requestUrl, `/__cache/short/${encodeURIComponent(short)}`);
  const cache = getDefaultCache();

  if (cache) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      const record = (await cached.json()) as URLRecord;
      if (!isExpired(record)) {
        return record;
      }
      if (ctx) {
        ctx.waitUntil(cache.delete(cacheKey));
      } else {
        await cache.delete(cacheKey);
      }
    }
  }

  const record = await shortener.restore(short);
  if (!record || isExpired(record)) {
    return record;
  }

  if (cache) {
    let maxAge = 300; // 5 minutes default edge cache
    if (record.expire_at !== null) {
      const remainingSec = Math.floor((record.expire_at - Date.now()) / 1000);
      maxAge = Math.max(0, Math.min(maxAge, remainingSec));
    }
    if (maxAge > 0) {
      const toCache = new Response(JSON.stringify(record), {
        headers: {
          "content-type": "application/json",
          "cache-control": `public, max-age=${maxAge}`,
        },
      });
      if (ctx) {
        ctx.waitUntil(cache.put(cacheKey, toCache));
      } else {
        await cache.put(cacheKey, toCache);
      }
    }
  }

  return record;
}

function parseRedirectDelaySeconds(raw?: string): number {
  const trimmed = (raw ?? "").trim();
  if (trimmed === "") return 3;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : 3;
}

export async function handleRequest(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  const isRead = method === "GET" || method === "HEAD";
  const domain = getPublicDomain(env, request.url);
  const selfHosts = getSelfHosts(env, request.url);
  const shortener = new D1Shortener(env.DB);

  try {
    // Never expose internal cache key prefix to external requests
    if (path === "/__cache" || path.startsWith("/__cache/")) {
      return maybeStripBodyForHead(new Response("not found\n", { status: 404 }), method);
    }

    // Health check
    if (isRead && path === "/health") {
      return maybeStripBodyForHead(new Response("ok\n", { status: 200 }), method);
    }

    // Short-circuit /favicon.ico so browser fallback requests never hit D1
    if (isRead && path === "/favicon.ico") {
      return new Response(null, {
        status: 204,
        headers: { "cache-control": "public, max-age=86400" },
      });
    }

    // Monetag Service Worker (/sw.js) for site verification & push notifications
    if (isRead && path === "/sw.js") {
      if (env.MONETAG_SW_JS && env.MONETAG_SW_JS.trim() !== "") {
        return maybeStripBodyForHead(
          new Response(env.MONETAG_SW_JS, {
            status: 200,
            headers: {
              "content-type": "application/javascript; charset=utf-8",
              "service-worker-allowed": "/",
              "cache-control": "public, max-age=3600",
            },
          }),
          method,
        );
      }
      return maybeStripBodyForHead(new Response("not found\n", { status: 404 }), method);
    }

    if (isRead && path === "/robots.txt") {
      return maybeStripBodyForHead(
        new Response("User-agent: *\nAllow: /$\nDisallow: /\n", {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8" },
        }),
        method,
      );
    }

    // Index page
    if (isRead && path === "/") {
      if (isCliClient(request)) {
        return maybeStripBodyForHead(
          new Response(
            `curl ${domain} -d "https://longlonglong.com/long/long/long?a=1&b=2"\n`,
            { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } },
          ),
          method,
        );
      }

      const [stats, bgLink] = await Promise.all([
        getStatsWithEdgeCache(request.url, shortener, ctx),
        getBingDailyImage(request.url, ctx),
      ]);

      const html = renderIndexPage({
        domain,
        stats,
        bgLink,
        gaId: env.GA_ID,
        monetagMeta: env.MONETAG_META_CONTENT,
        monetagIndexScript: env.MONETAG_INDEX_SCRIPT,
      });

      return maybeStripBodyForHead(
        new Response(html, {
          status: 200,
          headers: HTML_SECURITY_HEADERS,
        }),
        method,
      );
    }

    // Shorten URL
    if (method === "POST" && path === "/") {
      if (env.POST_RATE_LIMITER) {
        const clientIP = request.headers.get("cf-connecting-ip") ?? "unknown";
        const { success } = await env.POST_RATE_LIMITER.limit({ key: `post:${clientIP}` });
        if (!success) {
          throw new HttpError(429, "rate exceeded");
        }
      }

      const rawBody = (await readLimitedText(request, MAX_POST_BODY_BYTES)).trim();
      await validateURL(rawBody, env, selfHosts);
      const opts = parseShortOptions(request.headers);
      const record = await shortener.shorten(rawBody, opts);

      // Invalidate edge cache for this short code and stats in case an expired code was reclaimed.
      const cache = getDefaultCache();
      if (cache) {
        const shortKey = buildZoneCacheKey(
          request.url,
          `/__cache/short/${encodeURIComponent(record.short)}`,
        );
        const statsKey = buildZoneCacheKey(request.url, "/__cache/stats");
        const evict = Promise.all([cache.delete(shortKey), cache.delete(statsKey)]);
        if (ctx) {
          ctx.waitUntil(evict);
        } else {
          await evict;
        }
      }

      return new Response(`${domain}/${record.short}\n`, {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    // Restore / redirect short link: GET/HEAD /:code
    if (isRead && path.length > 1) {
      let code: string;
      try {
        code = decodeURIComponent(path.slice(1));
      } catch {
        return maybeStripBodyForHead(new Response("invalid path encoding\n", { status: 400 }), method);
      }

      // Reject reserved paths and scanner probes (e.g. /.env, /wp-login.php) before touching D1
      if (
        !code ||
        code.includes("/") ||
        RESERVED_PATHS.has(code.toLowerCase()) ||
        !VALID_LOOKUP_CODE_RE.test(code)
      ) {
        return maybeStripBodyForHead(new Response("not found\n", { status: 404 }), method);
      }

      const record = await lookupWithEdgeCache(request.url, code, shortener, ctx);
      if (!record) {
        return maybeStripBodyForHead(new Response("not found\n", { status: 404 }), method);
      }
      if (isExpired(record)) {
        return maybeStripBodyForHead(new Response("URL expired\n", { status: 404 }), method);
      }

      // Re-validate stored target URL (skip external HEAD check on read path for speed)
      await validateURL(record.original, env, selfHosts, { checkRedirect: false });

      // Async visit tracking on GET only (not HEAD) so redirect latency is unaffected
      if (method === "GET" && (env.TRACK_VISITS ?? "true").toLowerCase() === "true") {
        const trackPromise = shortener.incrementVisited().catch(() => {});
        if (ctx) {
          ctx.waitUntil(trackPromise);
        } else {
          await trackPromise;
        }
      }

      const delaySec = parseRedirectDelaySeconds(env.REDIRECT_DELAY_SECONDS);
      const interstitialForCli = (env.INTERSTITIAL_FOR_CLI ?? "false").toLowerCase() === "true";

      const useInterstitial =
        delaySec > 0 && (interstitialForCli || !isCliClient(request));

      if (!useInterstitial) {
        return maybeStripBodyForHead(Response.redirect(record.original, 302), method);
      }

      const html = renderInterstitialPage({
        targetURL: record.original,
        domain,
        delaySeconds: delaySec,
        gaId: env.GA_ID,
        monetagMeta: env.MONETAG_META_CONTENT,
        monetagAdScript: env.MONETAG_AD_SCRIPT,
      });

      return maybeStripBodyForHead(
        new Response(html, {
          status: 200,
          headers: HTML_SECURITY_HEADERS,
        }),
        method,
      );
    }

    return new Response("method not allowed\n", { status: 405 });
  } catch (err) {
    if (err instanceof HttpError) {
      return maybeStripBodyForHead(
        new Response(`${err.message}\n`, {
          status: err.status,
          headers: { "content-type": "text/plain; charset=utf-8" },
        }),
        method,
      );
    }
    console.error("Unhandled worker error:", err);
    return maybeStripBodyForHead(new Response("internal server error\n", { status: 500 }), method);
  }
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handleRequest(request, env, ctx);
  },
};
