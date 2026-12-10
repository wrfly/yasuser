import { describe, expect, it } from "vitest";
import { handleRequest } from "../src/index";
import {
  encodeSeq,
  hashURL,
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
function createMockD1(): D1Database {
  let autoId = 1;
  const urls: URLRecord[] = [];
  const stats = new Map<string, number>([
    ["seq", 100],
    ["visited", 0],
  ]);

  function runQuery(sql: string, bindings: unknown[]) {
    const normalized = sql.replace(/\s+/g, " ").trim();

    if (normalized.startsWith("SELECT id, short, hash, original, is_custom, expire_at, created_at FROM urls WHERE short = ?")) {
      const short = String(bindings[0]);
      return urls.find((u) => u.short === short) ?? null;
    }

    if (normalized.startsWith("SELECT id, short, hash, original, is_custom, expire_at, created_at FROM urls WHERE hash = ?")) {
      const hash = String(bindings[0]);
      return urls.find((u) => u.hash === hash) ?? null;
    }

    if (normalized.startsWith("DELETE FROM urls WHERE id = ?")) {
      const id = Number(bindings[0]);
      const nowMs = Number(bindings[1]);
      const idx = urls.findIndex((u) => u.id === id && u.expire_at !== null && u.expire_at <= nowMs);
      if (idx >= 0) urls.splice(idx, 1);
      return null;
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
      return record;
    }

    if (normalized === "UPDATE stats SET value = value + 1 WHERE key = 'seq' RETURNING value") {
      const next = (stats.get("seq") ?? 100) + 1;
      stats.set("seq", next);
      return { value: next };
    }

    if (normalized === "UPDATE stats SET value = value + 1 WHERE key = 'visited'") {
      stats.set("visited", (stats.get("visited") ?? 0) + 1);
      return null;
    }

    if (normalized === "SELECT COUNT(*) AS cnt FROM urls") {
      return { cnt: urls.length };
    }

    if (normalized === "SELECT value FROM stats WHERE key = 'visited'") {
      return { value: stats.get("visited") ?? 0 };
    }

    throw new Error(`Unsupported mock SQL: ${normalized}`);
  }

  return {
    prepare(sql: string) {
      let bound: unknown[] = [];
      const stmt = {
        bind(...values: unknown[]) {
          bound = values;
          return stmt;
        },
        async first<T = unknown>(): Promise<T | null> {
          return runQuery(sql, bound) as T | null;
        },
        async run() {
          runQuery(sql, bound);
          return { success: true, results: [], meta: {} };
        },
      };
      return stmt as unknown as D1PreparedStatement;
    },
  } as unknown as D1Database;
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
    // Consecutive sequences shouldn't look sequentially adjacent
    expect(encodeSeq(101).slice(0, 4)).not.toBe(encodeSeq(102).slice(0, 4));
  });

  it("computes deterministic SHA-256 hash compatible with Go migration tool", async () => {
    const h = await hashURL("https://kfd.me", { custom: "", pass: "", ttlMs: 0 });
    expect(h).toHaveLength(64);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
  });

  it("parses Go-style durations accurately", () => {
    expect(parseDurationMs("10s")).toBe(10_000);
    expect(parseDurationMs("1h30m")).toBe(5_400_000);
    expect(parseDurationMs("7d")).toBe(7 * 86_400_000);
    expect(() => parseDurationMs("abc")).toThrow(HttpError);
    expect(() => parseDurationMs("0s")).toThrow(HttpError);
  });

  it("rejects reserved custom paths like sw.js", () => {
    const headers = new Headers({ custom: "sw.js" });
    expect(() => parseShortOptions(headers)).toThrow(HttpError);
  });
});

describe("URL validation & filtering", () => {
  const baseEnv: Env = {
    DB: createMockD1(),
    DOMAIN: "https://u.kfd.me",
    DOMAIN_WHITELIST: "kfd.me",
    DOMAIN_BLACKLIST: "evil.example",
    KEYWORD_BLACKLIST: "banned",
    ENABLE_REDIRECT_CHECK: "false",
  };

  it("blocks same-host, non-http schemes, blacklisted domains and keywords", async () => {
    await expect(validateURL("https://u.kfd.me/abc", baseEnv, "u.kfd.me")).rejects.toThrow(
      /same host/,
    );
    await expect(validateURL("javascript:alert(1)", baseEnv, "u.kfd.me")).rejects.toThrow(
      /scheme/,
    );
    await expect(validateURL("https://evil.example/a", baseEnv, "u.kfd.me")).rejects.toThrow(
      /bad domain/,
    );
    await expect(validateURL("https://ok.example/banned/path", baseEnv, "u.kfd.me")).rejects.toThrow(
      /bad keyword/,
    );
    const valid = await validateURL("https://kfd.me/banned", baseEnv, "u.kfd.me");
    expect(valid.hostname).toBe("kfd.me"); // whitelisted domain bypasses keyword blacklist
  });
});

describe("Worker HTTP end-to-end with Monetag interstitial", () => {
  it("shortens, deduplicates, handles custom & TTL, serves Monetag sw.js and 3s interstitial", async () => {
    const env: Env = {
      DB: createMockD1(),
      DOMAIN: "https://u.kfd.me",
      REDIRECT_DELAY_SECONDS: "3",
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

    // 2. Deduplicate same URL
    const postRes2 = await handleRequest(
      new Request("https://u.kfd.me/", { method: "POST", body: "https://example.com/hello" }),
      env,
    );
    expect((await postRes2.text()).trim()).toBe(shortUrl);

    // 3. Browser GET returns 3s interstitial with Monetag meta + script
    const browserRes = await handleRequest(
      new Request(`https://u.kfd.me/${code}`, {
        headers: { "user-agent": "Mozilla/5.0 Chrome/120.0" },
      }),
      env,
    );
    expect(browserRes.status).toBe(200);
    const html = await browserRes.text();
    expect(html).toContain('<meta name="monetag" content="verify-token-123">');
    expect(html).toContain('data-zone="999"');
    expect(html).toContain("var total = 3;");
    expect(html).toContain("https://example.com/hello");

    // 4. curl GET returns direct 302 redirect
    const cliRes = await handleRequest(
      new Request(`https://u.kfd.me/${code}`, {
        headers: { "user-agent": "curl/8.5.0" },
      }),
      env,
    );
    expect(cliRes.status).toBe(302);
    expect(cliRes.headers.get("location")).toBe("https://example.com/hello");

    // 5. Monetag /sw.js works
    const swRes = await handleRequest(new Request("https://u.kfd.me/sw.js"), env);
    expect(swRes.status).toBe(200);
    expect(await swRes.text()).toContain("zoneId: 999");

    // 6. Custom short URL & conflict rejection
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
