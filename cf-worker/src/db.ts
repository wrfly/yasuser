import { encodeSeq, hashURL, isExpired } from "./shortener";
import { HttpError, ServiceStats, ShortOptions, URLRecord } from "./types";

const MAX_COLLISION_RETRIES = 8;

export class D1Shortener {
  constructor(private readonly db: D1Database) {}

  async shorten(longURL: string, opts: ShortOptions, nowMs = Date.now()): Promise<URLRecord> {
    const hash = await hashURL(longURL, opts);
    const expireAt = opts.ttlMs > 0 ? nowMs + opts.ttlMs : null;

    // 1. If custom short code is requested, verify availability first.
    if (opts.custom) {
      const existingCustom = await this.findByShort(opts.custom);
      if (existingCustom) {
        if (!isExpired(existingCustom, nowMs)) {
          if (existingCustom.original === longURL && existingCustom.hash === hash) {
            return existingCustom;
          }
          throw new HttpError(400, "custom URL already exist");
        }
        // Expired custom link can be reclaimed safely.
        await this.db
          .prepare("DELETE FROM urls WHERE id = ? AND expire_at IS NOT NULL AND expire_at <= ?")
          .bind(existingCustom.id, nowMs)
          .run();
      }
    }

    // 2. Deduplicate by SHA-256 hash (also verify original URL to prevent any hash collision issue).
    const existingByHash = await this.findByHash(hash);
    if (existingByHash) {
      if (!isExpired(existingByHash, nowMs) && existingByHash.original === longURL) {
        return existingByHash;
      }
      if (isExpired(existingByHash, nowMs)) {
        await this.db
          .prepare("DELETE FROM urls WHERE id = ? AND expire_at IS NOT NULL AND expire_at <= ?")
          .bind(existingByHash.id, nowMs)
          .run();
      }
    }

    // 3. Insert custom short URL atomically.
    if (opts.custom) {
      try {
        const inserted = await this.db
          .prepare(
            `INSERT INTO urls (short, hash, original, is_custom, expire_at, created_at)
             VALUES (?, ?, ?, 1, ?, ?)
             RETURNING id, short, hash, original, is_custom, expire_at, created_at`,
          )
          .bind(opts.custom, hash, longURL, expireAt, nowMs)
          .first<URLRecord>();

        if (inserted) return inserted;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("UNIQUE")) {
          // Concurrent insert race: check if same URL won or another URL claimed the custom code.
          const raced = await this.findByShort(opts.custom);
          if (raced && !isExpired(raced, nowMs)) {
            if (raced.original === longURL && raced.hash === hash) {
              return raced;
            }
            throw new HttpError(400, "custom URL already exist");
          }
        }
        throw err;
      }
    }

    // 4. Generate obfuscated Base62 code from atomic D1 sequence, retrying if a custom code occupies it.
    for (let attempt = 0; attempt < MAX_COLLISION_RETRIES; attempt++) {
      const seq = await this.nextSeq();
      const short = encodeSeq(seq);
      try {
        const inserted = await this.db
          .prepare(
            `INSERT INTO urls (short, hash, original, is_custom, expire_at, created_at)
             VALUES (?, ?, ?, 0, ?, ?)
             RETURNING id, short, hash, original, is_custom, expire_at, created_at`,
          )
          .bind(short, hash, longURL, expireAt, nowMs)
          .first<URLRecord>();

        if (inserted) return inserted;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("UNIQUE")) {
          // Could be concurrent duplicate hash insert OR collision with an existing custom short code.
          const racedByHash = await this.findByHash(hash);
          if (racedByHash && !isExpired(racedByHash, nowMs) && racedByHash.original === longURL) {
            return racedByHash;
          }
          continue;
        }
        throw err;
      }
    }

    throw new HttpError(500, "failed to allocate unique short URL");
  }

  async restore(short: string): Promise<URLRecord | null> {
    return this.findByShort(short);
  }

  async incrementVisited(): Promise<void> {
    await this.db
      .prepare("UPDATE stats SET value = value + 1 WHERE key = 'visited'")
      .run();
  }

  async getStats(): Promise<ServiceStats> {
    const [countRow, visitedRow] = await Promise.all([
      this.db.prepare("SELECT COUNT(*) AS cnt FROM urls").first<{ cnt: number }>(),
      this.db
        .prepare("SELECT value FROM stats WHERE key = 'visited'")
        .first<{ value: number }>(),
    ]);

    return {
      shortened: Number(countRow?.cnt ?? 0),
      visited: Number(visitedRow?.value ?? 0),
    };
  }

  private async nextSeq(): Promise<number> {
    const row = await this.db
      .prepare("UPDATE stats SET value = value + 1 WHERE key = 'seq' RETURNING value")
      .first<{ value: number }>();

    if (!row) {
      await this.db
        .prepare("INSERT OR IGNORE INTO stats (key, value) VALUES ('seq', 100)")
        .run();
      const retry = await this.db
        .prepare("UPDATE stats SET value = value + 1 WHERE key = 'seq' RETURNING value")
        .first<{ value: number }>();
      if (!retry) {
        throw new HttpError(500, "sequence counter unavailable");
      }
      return Number(retry.value);
    }

    return Number(row.value);
  }

  private async findByShort(short: string): Promise<URLRecord | null> {
    return this.db
      .prepare(
        "SELECT id, short, hash, original, is_custom, expire_at, created_at FROM urls WHERE short = ?",
      )
      .bind(short)
      .first<URLRecord>();
  }

  private async findByHash(hash: string): Promise<URLRecord | null> {
    return this.db
      .prepare(
        "SELECT id, short, hash, original, is_custom, expire_at, created_at FROM urls WHERE hash = ?",
      )
      .bind(hash)
      .first<URLRecord>();
  }
}
