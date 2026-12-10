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
        await this.deleteExpiredById(existingCustom.id, nowMs);
      }
    }

    // 2. Deduplicate by SHA-256 hash (also verify original URL to prevent any hash collision issue).
    const existingByHash = await this.findByHash(hash);
    if (existingByHash) {
      if (!isExpired(existingByHash, nowMs) && existingByHash.original === longURL) {
        return existingByHash;
      }
      if (isExpired(existingByHash, nowMs)) {
        await this.deleteExpiredById(existingByHash.id, nowMs);
      }
    }

    // 3. Insert custom short URL atomically (retry once if racing with an expired row).
    if (opts.custom) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const inserted = await this.db
            .prepare(
              `INSERT INTO urls (short, hash, original, is_custom, expire_at, created_at)
               VALUES (?, ?, ?, 1, ?, ?)
               RETURNING id, short, hash, original, is_custom, expire_at, created_at`,
            )
            .bind(opts.custom, hash, longURL, expireAt, nowMs)
            .first<URLRecord>();

          if (!inserted) {
            throw new HttpError(500, "failed to store custom short URL");
          }
          await this.adjustShortened(1);
          return inserted;
        } catch (err) {
          if (err instanceof HttpError) throw err;
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes("UNIQUE")) {
            const racedByShort = await this.findByShort(opts.custom);
            if (racedByShort) {
              if (!isExpired(racedByShort, nowMs)) {
                if (racedByShort.original === longURL && racedByShort.hash === hash) {
                  return racedByShort;
                }
                throw new HttpError(400, "custom URL already exist");
              }
              await this.deleteExpiredById(racedByShort.id, nowMs);
              continue;
            }
            const racedByHash = await this.findByHash(hash);
            if (racedByHash && isExpired(racedByHash, nowMs)) {
              await this.deleteExpiredById(racedByHash.id, nowMs);
              continue;
            }
          }
          throw err;
        }
      }
      throw new HttpError(400, "custom URL already exist");
    }

    // 4. Generate obfuscated Base62 code from atomic D1 sequence, retrying on short collision or expired hash race.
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

        if (!inserted) {
          throw new HttpError(500, "failed to store short URL");
        }
        await this.adjustShortened(1);
        return inserted;
      } catch (err) {
        if (err instanceof HttpError) throw err;
        const msg = err instanceof Error ? err.message : String(err);
        if (msg.includes("UNIQUE")) {
          const racedByHash = await this.findByHash(hash);
          if (racedByHash) {
            if (!isExpired(racedByHash, nowMs) && racedByHash.original === longURL) {
              return racedByHash;
            }
            if (isExpired(racedByHash, nowMs)) {
              await this.deleteExpiredById(racedByHash.id, nowMs);
            }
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
      .prepare(
        "INSERT INTO stats (key, value) VALUES ('visited', 1) ON CONFLICT(key) DO UPDATE SET value = value + 1",
      )
      .run();
  }

  /**
   * Reads pre-aggregated counters from the stats table (2 rows read total, avoiding full-table COUNT(*)).
   */
  async getStats(): Promise<ServiceStats> {
    const result = await this.db
      .prepare("SELECT key, value FROM stats WHERE key IN ('shortened', 'visited')")
      .all<{ key: string; value: number }>();

    let shortened = 0;
    let visited = 0;
    for (const row of result.results ?? []) {
      if (row.key === "shortened") shortened = Number(row.value ?? 0);
      if (row.key === "visited") visited = Number(row.value ?? 0);
    }
    return { shortened, visited };
  }

  private async adjustShortened(delta: number): Promise<void> {
    if (delta > 0) {
      await this.db
        .prepare(
          "INSERT INTO stats (key, value) VALUES ('shortened', ?) ON CONFLICT(key) DO UPDATE SET value = value + ?",
        )
        .bind(delta, delta)
        .run();
    } else if (delta < 0) {
      await this.db
        .prepare(
          "UPDATE stats SET value = MAX(0, value + ?) WHERE key = 'shortened'",
        )
        .bind(delta)
        .run();
    }
  }

  private async deleteExpiredById(id: number, nowMs: number): Promise<void> {
    const res = await this.db
      .prepare("DELETE FROM urls WHERE id = ? AND expire_at IS NOT NULL AND expire_at <= ?")
      .bind(id, nowMs)
      .run();
    const changes = Number((res.meta as { changes?: number } | undefined)?.changes ?? 0);
    if (changes > 0) {
      await this.adjustShortened(-changes);
    }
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
