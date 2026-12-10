import { Env, HttpError, ShortOptions } from "./types";

export const MAX_URL_LENGTH = 2048;
export const MAX_CUSTOM_LENGTH = 60;
export const MAX_PASSWORD_LENGTH = 60;

const VALID_CUSTOM_RE = /^[a-zA-Z0-9][a-zA-Z0-9_+-]+$/;

export const RESERVED_PATHS = new Set([
  "sw.js",
  "favicon.ico",
  "main.css",
  "main.js",
  "robots.txt",
  "ads.txt",
  "health",
  "api",
]);

const CODE62 = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
const BASE = 62n;
// 6-char Base62 space: [62^5, 62^6 - 1] => 55,884,102,752 unique codes.
// Keeping generated codes at 6 chars also avoids colliding with short 2-4 char migrated legacy IDs.
export const MIN_6CHAR = BASE ** 5n; // 916,132,832
export const RANGE_6CHAR = BASE ** 6n - MIN_6CHAR; // 55,884,102,752 = 2^5 * 31^5 * 61
// PRIME_A is coprime to 2, 31, and 61 => guaranteed bijection over RANGE_6CHAR.
export const PRIME_A = 34538471147n;
export const OFFSET_B = 19283746573n;

export function encodeBase62(num: bigint): string {
  if (num === 0n) return "0";
  let n = num;
  const chars: string[] = [];
  while (n > 0n) {
    const rem = Number(n % BASE);
    chars.push(CODE62[rem]);
    n /= BASE;
  }
  return chars.reverse().join("");
}

/**
 * Bijectively maps a monotonic sequence number to an obfuscated 6-character Base62 code.
 */
export function encodeSeq(seq: number | bigint): string {
  const s = BigInt(seq);
  const permuted = ((s * PRIME_A + OFFSET_B) % RANGE_6CHAR + RANGE_6CHAR) % RANGE_6CHAR;
  return encodeBase62(MIN_6CHAR + permuted);
}

/**
 * Computes canonical SHA-256 hex digest for deduplication.
 * Must match the Go migration tool's hash formula for permanent URLs:
 *   sha256(`${original}\0${custom}\0${pass}\0${ttlMs}`)
 */
export async function hashURL(original: string, opts: ShortOptions): Promise<string> {
  const input = `${original}\0${opts.custom}\0${opts.pass}\0${opts.ttlMs}`;
  const data = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Parses Go-style duration strings (e.g. "10s", "5m", "1h30m", "7d") into milliseconds.
 */
export function parseDurationMs(raw: string): number {
  const trimmed = raw.trim();
  if (!trimmed) return 0;

  const re = /(\d+(?:\.\d+)?)(ms|s|m|h|d)/gi;
  let totalMs = 0;
  let matchedLen = 0;
  let match: RegExpExecArray | null;

  while ((match = re.exec(trimmed)) !== null) {
    if (match.index !== matchedLen) {
      throw new HttpError(400, `invalid duration: ${raw}`);
    }
    matchedLen += match[0].length;
    const val = Number(match[1]);
    const unit = match[2].toLowerCase();
    switch (unit) {
      case "ms":
        totalMs += val;
        break;
      case "s":
        totalMs += val * 1000;
        break;
      case "m":
        totalMs += val * 60_000;
        break;
      case "h":
        totalMs += val * 3_600_000;
        break;
      case "d":
        totalMs += val * 86_400_000;
        break;
    }
  }

  if (matchedLen !== trimmed.length || totalMs <= 0 || !Number.isFinite(totalMs)) {
    throw new HttpError(400, `invalid duration: ${raw}`);
  }
  return Math.floor(totalMs);
}

export function parseShortOptions(headers: Headers): ShortOptions {
  const custom = (headers.get("custom") ?? "").trim();
  const pass = headers.get("pass") ?? "";
  const ttlRaw = (headers.get("ttl") ?? "").trim();

  let ttlMs = 0;
  if (ttlRaw !== "") {
    ttlMs = parseDurationMs(ttlRaw);
  }

  if (pass.length > MAX_PASSWORD_LENGTH) {
    throw new HttpError(400, `password length exceeded, max ${MAX_PASSWORD_LENGTH}`);
  }

  if (custom !== "") {
    if (custom.length > MAX_CUSTOM_LENGTH) {
      throw new HttpError(400, `custom URI length exceeded, max ${MAX_CUSTOM_LENGTH}`);
    }
    if (!VALID_CUSTOM_RE.test(custom)) {
      throw new HttpError(400, `invalid custom URI, must match ${VALID_CUSTOM_RE.source}`);
    }
    if (RESERVED_PATHS.has(custom.toLowerCase())) {
      throw new HttpError(400, "custom URI is reserved");
    }
  }

  return { custom, ttlMs, pass };
}

function parseList(csv?: string): Set<string> {
  const set = new Set<string>();
  if (!csv) return set;
  for (const item of csv.split(",")) {
    const trimmed = item.trim().toLowerCase();
    if (trimmed) set.add(trimmed);
  }
  return set;
}

export function getSelfHost(env: Env, requestUrl: string): string {
  try {
    return new URL(env.DOMAIN || requestUrl).hostname.toLowerCase();
  } catch {
    return new URL(requestUrl).hostname.toLowerCase();
  }
}

export function getPublicDomain(env: Env, requestUrl: string): string {
  const raw = (env.DOMAIN || new URL(requestUrl).origin).trim();
  return raw.replace(/\/+$/, "");
}

/**
 * Validates URL syntax, length, protocol, same-host loop, and domain/keyword filters.
 */
export async function validateURL(
  rawURL: string,
  env: Env,
  selfHost: string,
  options?: { checkRedirect?: boolean; fetchImpl?: typeof fetch },
): Promise<URL> {
  if (!rawURL) {
    throw new HttpError(400, "empty URL");
  }
  if (new TextEncoder().encode(rawURL).byteLength > MAX_URL_LENGTH) {
    throw new HttpError(400, "URL too long");
  }

  let parsed: URL;
  try {
    parsed = new URL(rawURL);
  } catch {
    throw new HttpError(400, "invalid URL");
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new HttpError(400, "invalid scheme, only http and https are supported");
  }

  const host = parsed.hostname.toLowerCase();
  if (host === selfHost) {
    throw new HttpError(400, "cannot shorten URL from the same host");
  }

  const domainWhite = parseList(env.DOMAIN_WHITELIST);
  const domainBlack = parseList(env.DOMAIN_BLACKLIST);
  const kwWhite = parseList(env.KEYWORD_WHITELIST);
  const kwBlack = parseList(env.KEYWORD_BLACKLIST);

  if (domainWhite.has(host)) {
    return parsed;
  }

  const lowerPath = parsed.pathname.toLowerCase();
  for (const kw of kwWhite) {
    if (lowerPath.includes(kw)) {
      return parsed;
    }
  }

  if (domainBlack.has(host)) {
    throw new HttpError(400, "bad domain");
  }

  for (const kw of kwBlack) {
    if (lowerPath.includes(kw)) {
      throw new HttpError(400, "bad keyword");
    }
  }

  const shouldCheckRedirect =
    options?.checkRedirect ?? (env.ENABLE_REDIRECT_CHECK ?? "true").toLowerCase() === "true";

  if (shouldCheckRedirect) {
    const fetchFn = options?.fetchImpl ?? fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3000);
    try {
      const resp = await fetchFn(parsed.toString(), {
        method: "HEAD",
        redirect: "manual",
        signal: controller.signal,
      });
      if (resp.status >= 300 && resp.status < 400) {
        throw new HttpError(400, "3xx redirect URL is not allowed");
      }
    } catch (err) {
      if (err instanceof HttpError) throw err;
      // Ignore upstream timeout/network flakiness so valid URLs aren't blocked by strict firewalls
    } finally {
      clearTimeout(timer);
    }
  }

  return parsed;
}

export function isExpired(record: Pick< { expire_at: number | null }, "expire_at" >, nowMs = Date.now()): boolean {
  return record.expire_at !== null && record.expire_at <= nowMs;
}
