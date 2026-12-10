package main

import (
	"crypto/sha256"
	"encoding/hex"
	"flag"
	"fmt"
	"io"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/boltdb/bolt"
	"github.com/go-redis/redis"
	"github.com/wrfly/yasuser/types"
)

type exportResult struct {
	URLs    []*types.URL
	Visited int64
	KeyNums int64
}

func main() {
	dbType := flag.String("dbtype", "bolt", "source database type: bolt or redis")
	dbPath := flag.String("dbpath", "./yasuser.db", "path to BoltDB file (when -dbtype=bolt)")
	redisURL := flag.String("redis", "redis://localhost:6379", "Redis URL (when -dbtype=redis)")
	outPath := flag.String("out", "./migrate.sql", "output SQL file path for Cloudflare D1")
	skipExpired := flag.Bool("skip-expired", true, "skip URLs that are already expired")
	batchSize := flag.Int("batch-size", 50, "rows per INSERT statement (D1 friendly)")
	flag.Parse()

	var (
		res *exportResult
		err error
	)

	switch strings.ToLower(*dbType) {
	case "bolt":
		res, err = readBoltDB(*dbPath)
	case "redis":
		res, err = readRedisDB(*redisURL)
	default:
		fmt.Fprintf(os.Stderr, "unsupported dbtype %q (expected bolt or redis)\n", *dbType)
		os.Exit(1)
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "export error: %v\n", err)
		os.Exit(1)
	}

	f, err := os.Create(*outPath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "create output file error: %v\n", err)
		os.Exit(1)
	}
	defer f.Close()

	exported, skipped, err := writeD1SQL(f, res, *skipExpired, *batchSize, time.Now())
	if err != nil {
		fmt.Fprintf(os.Stderr, "write SQL error: %v\n", err)
		os.Exit(1)
	}

	fmt.Printf("Export completed -> %s\n", *outPath)
	fmt.Printf("  Exported URLs: %d (skipped expired/invalid: %d)\n", exported, skipped)
	fmt.Printf("  Visited count: %d\n", res.Visited)
	fmt.Printf("  Next seq seed: %d\n", maxInt64(100, res.KeyNums))
	fmt.Println("\nImport into Cloudflare D1 with:")
	fmt.Printf("  cd cf-worker && npx wrangler d1 execute yasuser-db --remote --file=%s\n", *outPath)
}

func readBoltDB(path string) (*exportResult, error) {
	db, err := bolt.Open(path, 0400, &bolt.Options{ReadOnly: true, Timeout: 3 * time.Second})
	if err != nil {
		if err == bolt.ErrTimeout {
			return nil, fmt.Errorf("open bolt db %q: %w (hint: stop yasuser first or copy the file via `cp %s %s.bak` and run on the copy)", path, err, path, path)
		}
		return nil, fmt.Errorf("open bolt db %q: %w", path, err)
	}
	defer db.Close()

	res := &exportResult{}
	err = db.View(func(tx *bolt.Tx) error {
		longBkt := tx.Bucket([]byte("l"))
		if longBkt != nil {
			if err := longBkt.ForEach(func(k, v []byte) error {
				if len(v) == 0 {
					return nil
				}
				u := new(types.URL).Decode(v)
				if u.Short == "" {
					u.Short = string(k)
				}
				if u.Short == "" || u.Original == "" {
					return nil
				}
				res.URLs = append(res.URLs, u)
				return nil
			}); err != nil {
				return err
			}
		}

		if shortBkt := tx.Bucket([]byte("s")); shortBkt != nil {
			res.KeyNums = int64(shortBkt.Stats().KeyN) + 99
		}
		if int64(len(res.URLs))+99 > res.KeyNums {
			res.KeyNums = int64(len(res.URLs)) + 99
		}

		if statsBkt := tx.Bucket([]byte("st")); statsBkt != nil {
			if raw := string(statsBkt.Get([]byte("visited"))); raw != "" {
				if v, err := strconv.ParseInt(raw, 10, 64); err == nil {
					res.Visited = v
				}
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return res, nil
}

func readRedisDB(redisAddr string) (*exportResult, error) {
	opts, err := redis.ParseURL(redisAddr)
	if err != nil {
		return nil, fmt.Errorf("parse redis url: %w", err)
	}
	cli := redis.NewClient(opts)
	defer cli.Close()

	if err := cli.Ping().Err(); err != nil {
		return nil, fmt.Errorf("ping redis: %w", err)
	}

	res := &exportResult{}
	if k, err := cli.Get("KEY_NUMS").Int64(); err == nil {
		res.KeyNums = k
	}
	if v, err := cli.Get("VISITED").Int64(); err == nil {
		res.Visited = v
	}

	byShort := make(map[string]*types.URL)
	var cursor uint64
	for {
		keys, nextCursor, err := cli.Scan(cursor, "*", 500).Result()
		if err != nil {
			return nil, fmt.Errorf("scan redis: %w", err)
		}
		for _, key := range keys {
			if key == "KEY_NUMS" || key == "VISITED" {
				continue
			}
			bs, err := cli.Get(key).Bytes()
			if err != nil || len(bs) == 0 {
				continue
			}
			u := new(types.URL).Decode(bs)
			if u.Short == "" || u.Original == "" {
				continue
			}
			// Prefer TTL from Redis if Expire wasn't populated
			if u.Expire == nil {
				if ttl, err := cli.TTL(key).Result(); err == nil && ttl > 0 {
					exp := time.Now().Add(ttl)
					u.Expire = &exp
				}
			}
			if _, exists := byShort[u.Short]; !exists {
				byShort[u.Short] = u
			}
		}
		cursor = nextCursor
		if cursor == 0 {
			break
		}
	}

	res.URLs = make([]*types.URL, 0, len(byShort))
	for _, u := range byShort {
		res.URLs = append(res.URLs, u)
	}
	return res, nil
}

// canonicalPermanentHash matches cf-worker/src/shortener.ts hashURL(original, { custom: "", pass: "", ttlMs: 0 }).
func canonicalPermanentHash(original string) string {
	sum := sha256.Sum256([]byte(original + "\x00\x00\x000"))
	return hex.EncodeToString(sum[:])
}

func legacyUniqueHash(short, original string) string {
	sum := sha256.Sum256([]byte("legacy:" + short + "\x00" + original))
	return hex.EncodeToString(sum[:])
}

func sqlQuote(s string) string {
	clean := strings.ReplaceAll(s, "\x00", "")
	return "'" + strings.ReplaceAll(clean, "'", "''") + "'"
}

func writeD1SQL(w io.Writer, res *exportResult, skipExpired bool, batchSize int, now time.Time) (exported int, skipped int, err error) {
	if batchSize <= 0 {
		batchSize = 50
	}

	// Deterministic output ordering
	urls := make([]*types.URL, len(res.URLs))
	copy(urls, res.URLs)
	sort.Slice(urls, func(i, j int) bool {
		return urls[i].Short < urls[j].Short
	})

	nowMs := now.UnixMilli()
	// Note: Do NOT include BEGIN TRANSACTION / COMMIT because wrangler d1 execute --remote rejects explicit transactions.
	if _, err = fmt.Fprintf(w, "-- Generated by yasuser migrate-d1 at %s\n", now.UTC().Format(time.RFC3339)); err != nil {
		return 0, 0, err
	}
	if _, err = fmt.Fprintln(w, "-- Import with: npx wrangler d1 execute yasuser-db --remote --file=./migrate.sql"); err != nil {
		return 0, 0, err
	}

	seenPermanentOriginal := make(map[string]bool)
	seenShort := make(map[string]bool)
	batch := make([]string, 0, batchSize)

	flush := func() error {
		if len(batch) == 0 {
			return nil
		}
		_, err := fmt.Fprintf(
			w,
			"INSERT OR IGNORE INTO urls (short, hash, original, is_custom, expire_at, created_at) VALUES\n  %s;\n",
			strings.Join(batch, ",\n  "),
		)
		batch = batch[:0]
		return err
	}

	for _, u := range urls {
		if u == nil || u.Short == "" || u.Original == "" {
			skipped++
			continue
		}
		if seenShort[u.Short] {
			skipped++
			continue
		}
		if skipExpired && u.Expire != nil && !u.Expire.After(now) {
			skipped++
			continue
		}
		seenShort[u.Short] = true

		expireSQL := "NULL"
		if u.Expire != nil && !u.Expire.IsZero() {
			expireSQL = strconv.FormatInt(u.Expire.UnixMilli(), 10)
		}

		// Assign canonical permanent hash to the first permanent record for each original URL
		// so future POST / requests in CF Workers deduplicate against migrated links.
		// Any duplicate original or expiring record gets a guaranteed-unique legacy hash.
		var hash string
		if u.Expire == nil && !seenPermanentOriginal[u.Original] {
			hash = canonicalPermanentHash(u.Original)
			seenPermanentOriginal[u.Original] = true
		} else {
			hash = legacyUniqueHash(u.Short, u.Original)
		}

		row := fmt.Sprintf(
			"(%s, %s, %s, 0, %s, %d)",
			sqlQuote(u.Short),
			sqlQuote(hash),
			sqlQuote(u.Original),
			expireSQL,
			nowMs,
		)
		batch = append(batch, row)
		exported++

		if len(batch) >= batchSize {
			if err = flush(); err != nil {
				return exported, skipped, err
			}
		}
	}

	if err = flush(); err != nil {
		return exported, skipped, err
	}

	seqSeed := maxInt64(100, res.KeyNums)
	if _, err = fmt.Fprintf(
		w,
		"UPDATE stats SET value = MAX(value, %d) WHERE key = 'seq';\n",
		seqSeed,
	); err != nil {
		return exported, skipped, err
	}
	if _, err = fmt.Fprintf(
		w,
		"UPDATE stats SET value = MAX(value, %d) WHERE key = 'visited';\n",
		maxInt64(0, res.Visited),
	); err != nil {
		return exported, skipped, err
	}

	return exported, skipped, nil
}

func maxInt64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}
