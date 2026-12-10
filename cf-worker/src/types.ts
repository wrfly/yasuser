export interface RateLimiterBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env {
  DB: D1Database;
  POST_RATE_LIMITER?: RateLimiterBinding;

  // Core config
  DOMAIN?: string;
  REDIRECT_DELAY_SECONDS?: string;
  INTERSTITIAL_FOR_CLI?: string;
  TRACK_VISITS?: string;
  ENABLE_REDIRECT_CHECK?: string;
  GA_ID?: string;

  // Monetag integration
  MONETAG_META_CONTENT?: string;
  MONETAG_AD_SCRIPT?: string;
  MONETAG_INDEX_SCRIPT?: string;
  MONETAG_SW_JS?: string;

  // Filter rules (comma-separated)
  DOMAIN_WHITELIST?: string;
  DOMAIN_BLACKLIST?: string;
  KEYWORD_WHITELIST?: string;
  KEYWORD_BLACKLIST?: string;
}

export interface URLRecord {
  id: number;
  short: string;
  hash: string;
  original: string;
  is_custom: number;
  expire_at: number | null;
  created_at: number;
}

export interface ShortOptions {
  custom: string;
  ttlMs: number; // 0 means never expires
  pass: string;
}

export interface ServiceStats {
  shortened: number;
  visited: number;
}

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}
