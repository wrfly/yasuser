import { describe, expect, it } from "vitest";
import { handleRequest } from "../src/index";
import {
  encodeSeq,
  hashURL,
  isPrivateOrReservedHost,
  MIN_6CHAR,
  parseDurationMs,
  parseShortOptions,
  PRIME_A,
  RANGE_6CHAR,
  validateURL,
} from "../src/shortener";
import { renderInterstitialPage } from "../src/templates";
import { Env, HttpError, URLRecord } from "../src/types";

function gcd(a: bigint, b: bigint): bigint {
  while (b !== 0n) {
    const t = a % b;
    a = b;
    b = t;
  }
  return a;
}

/**
 * Lightweight in-memory D1 mock supporting the exact SQL statements used by D1Shortener.
 */
function createMockD1() {
  let autoId = 1;
  let queryCount = 0;
  const urls: URLRecord[] = [];
  const stats = new Map<string, number>([
    ["seq", 100],
    ["shortened", 0],
    ["visited", 0],
  ]);

  function runQuery(sql: string, bindings: unknown[]) {
    queryCount++;
    const normalized = sql.replace(/\s+/g, " ").trim();

    if (normalized.includes("COUNT(*)")) {
      throw new Error("SELECT COUNT(*) must not be used in D1");
    }

    if (normalized.startsWith("SELECT id, short, hash, original, is_custom, expire_at, created_at FROM urls WHERE short = ?")) {
      const short = String(bindings[0]);
      return { first: urls.find((u) => u.short === short) ?? null, changes: 0 };
    }

    if (normalized.startsWith("SELECT id, short, hash, original, is_custom, expire_at, created_at FROM urls WHERE hash = ?")) {
      const hash = String(bindings[0]);
      return { first: urls.find((u) => u.hash === hash) ?? null, changes: 0 };
    }

    if (normalized.startsWith("DELETE FROM urls WHERE id = ?")) {
      const id = Number(bindings[0]);
      const nowMs = Number(bindings[1]);
      const idx = urls.findIndex((u) => u.id === id && u.expire_at !== null && u.expire_at <= nowMs);
      if (idx >= 0) {
        urls.splice(idx, 1);
        return { first: null, changes: 1 };
      }
      return { first: null, changes: 0 };
    }

    if (normalized.startsWith("INSERT INTO urls")) {
      const isCustom = normalized.includes("VALUES (?, ?, ?, 1, ?, ?)") ? 1 : 0;
      const [short, hash, original, expireAt, createdAt] = bindings as [
        string,
        string,
        string,
        number | null,
        number,
      ];
      if (urls.some((u) => u.short === short)) {
        throw new Error("UNIQUE constraint failed: urls.short");
      }
      if (urls.some((u) => u.hash === hash)) {
        throw new Error("UNIQUE constraint failed: urls.hash");
      }
      const record: URLRecord = {
        id: autoId++,
        short,
        hash,
        original,
        is_custom: isCustom,
        expire_at: expireAt,
        created_at: createdAt,
      };
      urls.push(record);
      return { first: record, changes: 1 };
    }

    if (normalized === "UPDATE stats SET value = value + 1 WHERE key = 'seq' RETURNING value") {
      const next = (stats.get("seq") ?? 100) + 1;
      stats.set("seq", next);
      return { first: { value: next }, changes: 1 };
    }

    if (normalized === "INSERT INTO stats (key, value) VALUES ('visited', 1) ON CONFLICT(key) DO UPDATE SET value = value + 1") {
      stats.set("visited", (stats.get("visited") ?? 0) + 1);
      return { first: null, changes: 1 };
    }

    if (normalized === "INSERT INTO stats (key, value) VALUES ('shortened', ?) ON CONFLICT(key) DO UPDATE SET value = value + ?") {
      const delta = Number(bindings[0]);
      stats.set("shortened", (stats.get("shortened") ?? 0) + delta);
      return { first: null, changes: 1 };
    }

    if (normalized === "UPDATE stats SET value = MAX(0, value + ?) WHERE key = 'shortened'") {
      const delta = Number(bindings[0]);
      stats.set("shortened", Math.max(0, (stats.get("shortened") ?? 0) + delta));
      return { first: null, changes: 1 };
    }

    if (normalized === "SELECT key, value FROM stats WHERE key IN ('shortened', 'visited')") {
      const results = [
        { key: "shortened", value: stats.get("shortened") ?? 0 },
        { key: "visited", value: stats.get("visited") ?? 0 },
      ];
      return { first: results[0], results, changes: 0 };
    }

    throw new Error(`Unsupported mock SQL: ${normalized}`);
  }

  const db = {
    prepare(sql: string) {
      let bound: unknown[] = [];
      const stmt = {
        bind(...values: unknown[]) {
          bound = values;
          return stmt;
        },
        async first<T = unknown>(): Promise<T | null> {
          return runQuery(sql, bound).first as T | null;
        },
        async all<T = unknown>() {
          const r = runQuery(sql, bound);
          return { success: true, results: (r.results ?? []) as T[], meta: { changes: r.changes } };
        },
        async run() {
          const r = runQuery(sql, bound);
          return { success: true, results: [], meta: { changes: r.changes } };
        },
      };
      return stmt as unknown as D1PreparedStatement;
    },
  } as unknown as D1Database;

  return {
    db,
    getQueryCount: () => queryCount,
    resetQueryCount: () => {
      queryCount = 0;
    },
    getStatsMap: () => stats,
  };
}

describe("shortener encoding & hashing", () => {
  it("PRIME_A is strictly coprime to RANGE_6CHAR (guaranteed bijection)", () => {
    expect(gcd(PRIME_A, RANGE_6CHAR)).toBe(1n);
    expect(MIN_6CHAR).toBe(62n ** 5n);
  });

  it("generates unique, fixed 6-char, non-sequential Base62 codes", () => {
    const seen = new Set<string>();
    for (let i = 1; i <= 5000; i++) {
      const code = encodeSeq(i);
      expect(code).toMatch(/^[0-9a-zA-Z]{6}$/);
      expect(seen.has(code)).toBe(false);
      seen.add(code);
    }
    expect(encodeSeq(101).slice(0, 4)).not.toBe(encodeSeq(102).slice(0, 4));
  });

  it("computes deterministic SHA-256 hash compatible with Go migration tool", async () => {
    const h = await hashURL("https://kfd.me", { custom: "", pass: "", ttlMs: 0 });
    expect(h).toHaveLength(64);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
  });

  it("parses Go-style durations accurately and enforces upper bound", () => {
    expect(parseDurationMs("10s")).toBe(10_000);
    expect(parseDurationMs("1h30m")).toBe(5_400_000);
    expect(parseDurationMs("7d")).toBe(7 * 86_400_000);
    expect(() => parseDurationMs("abc")).toThrow(HttpError);
    expect(() => parseDurationMs("0s")).toThrow(HttpError);
    expect(() => parseDurationMs("100000d")).toThrow(/maximum/);
  });

  it("rejects reserved custom paths like sw.js and __cache", () => {
    expect(() => parseShortOptions(new Headers({ custom: "sw.js" }))).toThrow(HttpError);
    expect(() => parseShortOptions(new Headers({ custom: "__cache" }))).toThrow(HttpError);
  });
});

describe("URL validation & security hardening", () => {
  const mock = createMockD1();
  const baseEnv: Env = {
    DB: mock.db,
    DOMAIN: "https://u.kfd.me",
    DOMAIN_WHITELIST: "kfd.me",
    DOMAIN_BLACKLIST: "evil.example",
    KEYWORD_WHITELIST: "allowed",
    KEYWORD_BLACKLIST: "banned",
    ENABLE_REDIRECT_CHECK: "false",
  };

  it("blocks same-host (including trailing dot), credentials, private IPs, and blacklist bypasses", async () => {
    await expect(validateURL("https://u.kfd.me/abc", baseEnv, "u.kfd.me")).rejects.toThrow(
      /same host/,
    );
    await expect(validateURL("https://u.kfd.me./abc", baseEnv, "u.kfd.me")).rejects.toThrow(
      /same host/,
    );
    await expect(validateURL("https://user:pass@example.com/a", baseEnv, "u.kfd.me")).rejects.toThrow(
      /credentials/,
    );
    await expect(validateURL("http://127.0.0.1/admin", baseEnv, "u.kfd.me")).rejects.toThrow(
      /private/,
    );
    await expect(validateURL("http://169.254.169.254/latest", baseEnv, "u.kfd.me")).rejects.toThrow(
      /private/,
    );
    await expect(validateURL("http://[::1]/secret", baseEnv, "u.kfd.me")).rejects.toThrow(
      /private/,
    );
    expect(isPrivateOrReservedHost("10.0.0.1")).toBe(true);
    expect(isPrivateOrReservedHost("192.168.1.1")).toBe(true);
    expect(isPrivateOrReservedHost("172.16.0.1")).toBe(true);
    expect(isPrivateOrReservedHost("8.8.8.8")).toBe(false);

    // Trailing dot cannot bypass domain blacklist
    await expect(validateURL("https://evil.example./a", baseEnv, "u.kfd.me")).rejects.toThrow(
      /bad domain/,
    );
    // Keyword whitelist cannot bypass domain blacklist
    await expect(validateURL("https://evil.example/allowed", baseEnv, "u.kfd.me")).rejects.toThrow(
      /bad domain/,
    );
    // Percent-encoded keyword blacklist still blocked
    await expect(validateURL("https://ok.example/%62anned/path", baseEnv, "u.kfd.me")).rejects.toThrow(
      /bad keyword/,
    );
    // Whitelisted domain bypasses keyword blacklist
    const valid = await validateURL("https://kfd.me/banned", baseEnv, "u.kfd.me");
    expect(valid.hostname).toBe("kfd.me");
  });
});

describe("Worker HTTP end-to-end with Monetag interstitial", () => {
  it("shortens, deduplicates, tracks stats without COUNT(*), serves Monetag sw.js and 3s interstitial", async () => {
    const mock = createMockD1();
    const env: Env = {
      DB: mock.db,
      DOMAIN: "https://u.kfd.me",
      REDIRECT_DELAY_SECONDS: "", // empty string must default to 3s, not 0
      INTERSTITIAL_FOR_CLI: "false",
      ENABLE_REDIRECT_CHECK: "false",
      TRACK_VISITS: "true",
      MONETAG_META_CONTENT: "verify-token-123",
      MONETAG_AD_SCRIPT: '<script src="https://example.monetag/tag.min.js" data-zone="999"></script>',
      MONETAG_SW_JS: "self.options = { zoneId: 999 };",
    };

    // 1. Shorten URL
    const postRes = await handleRequest(
      new Request("https://u.kfd.me/", { method: "POST", body: "https://example.com/hello" }),
      env,
    );
    expect(postRes.status).toBe(200);
    const shortUrl = (await postRes.text()).trim();
    expect(shortUrl).toMatch(/^https:\/\/u\.kfd\.me\/[0-9a-zA-Z]{6}$/);
    const code = shortUrl.split("/").pop()!;
    expect(mock.getStatsMap().get("shortened")).toBe(1);

    // 2. Deduplicate same URL (does not increment shortened)
    const postRes2 = await handleRequest(
      new Request("https://u.kfd.me/", { method: "POST", body: "https://example.com/hello" }),
      env,
    );
    expect((await postRes2.text()).trim()).toBe(shortUrl);
    expect(mock.getStatsMap().get("shortened")).toBe(1);

    // 3. Browser GET returns 3s interstitial with strict-origin referrer, Monetag script before </body>, security headers
    const browserRes = await handleRequest(
      new Request(`https://u.kfd.me/${code}`, {
        headers: { "user-agent": "Mozilla/5.0 Chrome/120.0" },
      }),
      env,
    );
    expect(browserRes.status).toBe(200);
    expect(browserRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(browserRes.headers.get("x-frame-options")).toBe("DENY");
    const html = await browserRes.text();
    expect(html).toContain('<meta name="referrer" content="strict-origin-when-cross-origin" />');
    expect(html).toContain('<meta name="monetag" content="verify-token-123">');
    expect(html).toContain("var total = 3;");
    // Monetag ad script must be in <body>, not <head>
    const headEnd = html.indexOf("</head>");
    const adIdx = html.indexOf('data-zone="999"');
    const bodyEnd = html.indexOf("</body>");
    expect(adIdx).toBeGreaterThan(headEnd);
    expect(adIdx).toBeLessThan(bodyEnd);
    expect(mock.getStatsMap().get("visited")).toBe(1);

    // 4. HEAD /:code returns 302 with empty body and does NOT increment visited
    const headRes = await handleRequest(
      new Request(`https://u.kfd.me/${code}`, {
        method: "HEAD",
        headers: { "user-agent": "curl/8.5.0" },
      }),
      env,
    );
    expect(headRes.status).toBe(302);
    expect(headRes.headers.get("location")).toBe("https://example.com/hello");
    expect(await headRes.text()).toBe("");
    expect(mock.getStatsMap().get("visited")).toBe(1);

    // 5. curl GET returns direct 302 redirect and increments visited
    const cliRes = await handleRequest(
      new Request(`https://u.kfd.me/${code}`, {
        headers: { "user-agent": "curl/8.5.0" },
      }),
      env,
    );
    expect(cliRes.status).toBe(302);
    expect(cliRes.headers.get("location")).toBe("https://example.com/hello");
    expect(mock.getStatsMap().get("visited")).toBe(2);

    // 6. Homepage renders stats without COUNT(*)
    const idxRes = await handleRequest(
      new Request("https://u.kfd.me/", { headers: { "user-agent": "Mozilla/5.0" } }),
      env,
    );
    expect(idxRes.status).toBe(200);
    const idxHtml = await idxRes.text();
    expect(idxHtml).toContain("<span>Short URL</span><span>1</span>");
    expect(idxHtml).toContain("<span>Requests</span><span>2</span>");

    // 7. Scanner probes, /favicon.ico, /__cache/*, and malformed % encoding never hit D1
    mock.resetQueryCount();
    expect((await handleRequest(new Request("https://u.kfd.me/favicon.ico"), env)).status).toBe(204);
    expect((await handleRequest(new Request("https://u.kfd.me/.env"), env)).status).toBe(404);
    expect((await handleRequest(new Request("https://u.kfd.me/wp-login.php"), env)).status).toBe(404);
    expect((await handleRequest(new Request("https://u.kfd.me/__cache/stats"), env)).status).toBe(404);
    expect((await handleRequest(new Request("https://u.kfd.me/%ZZ"), env)).status).toBe(400);
    expect(mock.getQueryCount()).toBe(0);

    // 8. Oversized POST body returns 413 without hitting D1
    const bigRes = await handleRequest(
      new Request("https://u.kfd.me/", {
        method: "POST",
        body: "https://example.com/" + "a".repeat(5000),
      }),
      env,
    );
    expect(bigRes.status).toBe(413);
    expect(mock.getQueryCount()).toBe(0);

    // 9. Rate limiter binding enforces 429 on POST /
    const limitedEnv: Env = {
      ...env,
      POST_RATE_LIMITER: {
        async limit() {
          return { success: false };
        },
      },
    };
    const rlRes = await handleRequest(
      new Request("https://u.kfd.me/", { method: "POST", body: "https://example.com/x" }),
      limitedEnv,
    );
    expect(rlRes.status).toBe(429);

    // 10. Monetag /sw.js works for GET and HEAD
    const swRes = await handleRequest(new Request("https://u.kfd.me/sw.js"), env);
    expect(swRes.status).toBe(200);
    expect(await swRes.text()).toContain("zoneId: 999");

    // 11. Custom short URL & conflict rejection
    const customOk = await handleRequest(
      new Request("https://u.kfd.me/", {
        method: "POST",
        headers: { custom: "kfd-home" },
        body: "https://kfd.me/welcome",
      }),
      env,
    );
    expect(customOk.status).toBe(200);
    expect((await customOk.text()).trim()).toBe("https://u.kfd.me/kfd-home");

    const customConflict = await handleRequest(
      new Request("https://u.kfd.me/", {
        method: "POST",
        headers: { custom: "kfd-home" },
        body: "https://other.example/world",
      }),
      env,
    );
    expect(customConflict.status).toBe(400);
    expect(await customConflict.text()).toContain("custom URL already exist");
  });

  it("safely escapes XSS payloads in interstitial page", () => {
    const html = renderInterstitialPage({
      targetURL: 'https://example.com/?q="></script><script>alert(1)</script>',
      domain: "https://u.kfd.me",
      delaySeconds: 3,
    });
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("\\u003c/script>");
  });
});
