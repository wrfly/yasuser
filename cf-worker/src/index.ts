import { D1Shortener } from "./db";
import {
  getPublicDomain,
  getSelfHost,
  isExpired,
  parseShortOptions,
  validateURL,
} from "./shortener";
import { renderIndexPage, renderInterstitialPage } from "./templates";
import { Env, HttpError, URLRecord } from "./types";

const BING_DAILY_URL =
  "https://www.bing.com/HPImageArchive.aspx?format=js&idx=0&n=1&mkt=zh-CN";

const CLI_UA_RE = /(curl|wget|httpie|python-requests|go-http-client)/i;

function isCliClient(request: Request): boolean {
  const ua = request.headers.get("user-agent") ?? "";
  return CLI_UA_RE.test(ua);
}

async function getBingDailyImage(ctx?: ExecutionContext): Promise<string> {
  const cacheKey = new Request("https://yasuser.internal/cache/bing-daily");
  const cache = typeof caches !== "undefined" ? caches.default : undefined;

  if (cache) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      return await cached.text();
    }
  }

  try {
    const resp = await fetch(BING_DAILY_URL);
    if (!resp.ok) return "";
    const data = (await resp.json()) as { images?: Array<{ url?: string }> };
    const urlPath = data.images?.[0]?.url;
    if (!urlPath) return "";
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
  }
}

async function lookupWithEdgeCache(
  short: string,
  shortener: D1Shortener,
  ctx?: ExecutionContext,
): Promise<URLRecord | null> {
  const cacheKey = new Request(`https://yasuser.internal/cache/short/${encodeURIComponent(short)}`);
  const cache = typeof caches !== "undefined" ? caches.default : undefined;

  if (cache) {
    const cached = await cache.match(cacheKey);
    if (cached) {
      const record = (await cached.json()) as URLRecord;
      if (!isExpired(record)) {
        return record;
      }
      // Expired cached entry: evict and fall through to D1 in case it was reclaimed.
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

export async function handleRequest(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname;
  const domain = getPublicDomain(env, request.url);
  const selfHost = getSelfHost(env, request.url);
  const shortener = new D1Shortener(env.DB);

  try {
    // Health check
    if (request.method === "GET" && path === "/health") {
      return new Response("ok\n", { status: 200 });
    }

    // Monetag Service Worker (/sw.js) for site verification & push notifications
    if (request.method === "GET" && path === "/sw.js") {
      if (env.MONETAG_SW_JS && env.MONETAG_SW_JS.trim() !== "") {
        return new Response(env.MONETAG_SW_JS, {
          status: 200,
          headers: {
            "content-type": "application/javascript; charset=utf-8",
            "service-worker-allowed": "/",
            "cache-control": "public, max-age=3600",
          },
        });
      }
      return new Response("not found\n", { status: 404 });
    }

    if (request.method === "GET" && path === "/robots.txt") {
      return new Response("User-agent: *\nAllow: /$\nDisallow: /\n", {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    // Index page
    if (request.method === "GET" && path === "/") {
      if (isCliClient(request)) {
        return new Response(
          `curl ${domain} -d "https://longlonglong.com/long/long/long?a=1&b=2"\n`,
          { status: 200, headers: { "content-type": "text/plain; charset=utf-8" } },
        );
      }

      const [stats, bgLink] = await Promise.all([
        shortener.getStats(),
        getBingDailyImage(ctx),
      ]);

      const html = renderIndexPage({
        domain,
        stats,
        bgLink,
        gaId: env.GA_ID,
        monetagMeta: env.MONETAG_META_CONTENT,
        monetagIndexScript: env.MONETAG_INDEX_SCRIPT,
      });

      return new Response(html, {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    }

    // Shorten URL
    if (request.method === "POST" && path === "/") {
      const rawBody = (await request.text()).trim();
      await validateURL(rawBody, env, selfHost);
      const opts = parseShortOptions(request.headers);
      const record = await shortener.shorten(rawBody, opts);

      // Invalidate edge cache for this short code in case an expired code was just reclaimed.
      if (typeof caches !== "undefined" && caches.default) {
        const cacheKey = new Request(
          `https://yasuser.internal/cache/short/${encodeURIComponent(record.short)}`,
        );
        if (ctx) {
          ctx.waitUntil(caches.default.delete(cacheKey));
        } else {
          await caches.default.delete(cacheKey);
        }
      }

      return new Response(`${domain}/${record.short}\n`, {
        status: 200,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }

    // Restore / redirect short link: GET /:code
    if (request.method === "GET" && path.length > 1) {
      const code = decodeURIComponent(path.slice(1));
      if (!code || code.includes("/")) {
        return new Response("not found\n", { status: 404 });
      }

      const record = await lookupWithEdgeCache(code, shortener, ctx);
      if (!record) {
        return new Response("not found\n", { status: 404 });
      }
      if (isExpired(record)) {
        return new Response("URL expired\n", { status: 404 });
      }

      // Re-validate stored target URL (skip external HEAD check on read path for speed)
      await validateURL(record.original, env, selfHost, { checkRedirect: false });

      // Async visit tracking so redirect latency is unaffected
      if ((env.TRACK_VISITS ?? "true").toLowerCase() === "true") {
        const trackPromise = shortener.incrementVisited().catch(() => {});
        if (ctx) {
          ctx.waitUntil(trackPromise);
        } else {
          await trackPromise;
        }
      }

      const delaySec = Number(env.REDIRECT_DELAY_SECONDS ?? "3");
      const interstitialForCli = (env.INTERSTITIAL_FOR_CLI ?? "false").toLowerCase() === "true";

      const useInterstitial =
        Number.isFinite(delaySec) &&
        delaySec > 0 &&
        (interstitialForCli || !isCliClient(request));

      if (!useInterstitial) {
        return Response.redirect(record.original, 302);
      }

      const html = renderInterstitialPage({
        targetURL: record.original,
        domain,
        delaySeconds: delaySec,
        gaId: env.GA_ID,
        monetagMeta: env.MONETAG_META_CONTENT,
        monetagAdScript: env.MONETAG_AD_SCRIPT,
      });

      return new Response(html, {
        status: 200,
        headers: {
          "content-type": "text/html; charset=utf-8",
          "cache-control": "no-store",
        },
      });
    }

    return new Response("method not allowed\n", { status: 405 });
  } catch (err) {
    if (err instanceof HttpError) {
      return new Response(`${err.message}\n`, {
        status: err.status,
        headers: { "content-type": "text/plain; charset=utf-8" },
      });
    }
    console.error("Unhandled worker error:", err);
    return new Response("internal server error\n", { status: 500 });
  }
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handleRequest(request, env, ctx);
  },
};
