package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/gob"
	"encoding/hex"
	"flag"
	"fmt"
	"io"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/boltdb/bolt"
	"github.com/go-redis/redis"
	"github.com/wrfly/yasuser/types"
	"github.com/wrfly/yasuser/utils"
)

const maxSQLStatementBytes = 64 * 1024 // Keep well below D1's 100 KB single-statement limit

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
	batchSize := flag.Int("batch-size", 50, "max rows per INSERT statement (also capped at 64KB per statement)")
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

	exported, skipped, warnings, err := writeD1SQL(f, res, *skipExpired, *batchSize, time.Now())
	if err != nil {
		fmt.Fprintf(os.Stderr, "write SQL error: %v\n", err)
		os.Exit(1)
	}

	fmt.Printf("Export completed -> %s\n", *outPath)
	fmt.Printf("  Exported URLs: %d (skipped expired/invalid: %d)\n", exported, skipped)
	fmt.Printf("  Visited count: %d\n", res.Visited)
	fmt.Printf("  Next seq seed: %d\n", maxInt64(100, res.KeyNums))
	if warnings > 0 {
		fmt.Fprintf(os.Stderr, "  Warnings: %d migrated URLs have non-http(s) scheme or exceed 2048 bytes\n", warnings)
	}
	fmt.Println("\nImport into Cloudflare D1 with:")
	fmt.Printf("  cd cf-worker && npx wrangler d1 execute yasuser-db --remote --file=%s\n", *outPath)
}

func decodeURL(raw []byte) (*types.URL, error) {
	u := new(types.URL)
	if err := gob.NewDecoder(bytes.NewReader(raw)).Decode(u); err != nil {
		return nil, err
	}
	return u, nil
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
				u, err := decodeURL(v)
				if err != nil {
					fmt.Fprintf(os.Stderr, "warning: skip corrupt bolt entry key=%q: %v\n", string(k), err)
					return nil
				}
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
	fromShortKey := make(map[string]bool)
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
			u, err := decodeURL(bs)
			if err != nil {
				fmt.Fprintf(os.Stderr, "warning: skip corrupt redis entry key=%q: %v\n", key, err)
				continue
			}
			if u.Short == "" || u.Original == "" {
				continue
			}
			isAuthoritativeShortKey := key == u.Short
			// Authoritative short-key entries always win over stale hash-key entries.
			if !isAuthoritativeShortKey && (fromShortKey[u.Short] || byShort[u.Short] != nil) {
				continue
			}
			if u.Expire == nil || u.Expire.IsZero() {
				if ttl, err := cli.TTL(key).Result(); err == nil && ttl > 0 {
					exp := time.Now().Add(ttl)
					u.Expire = &exp
				}
			}
			byShort[u.Short] = u
			if isAuthoritativeShortKey {
				fromShortKey[u.Short] = true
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

// isCustomLegacyURL checks whether the original xxHash matches the legacy custom hash formula
// in utils/hash.go: XXHash(fmt.Sprintf("%s:%s:%s", url, opts.Custom, opts.Pass)).
func isCustomLegacyURL(u *types.URL) bool {
	if u.Hash == "" || u.Short == "" {
		return false
	}
	expectedCustomHash := utils.XXHash(fmt.Sprintf("%s:%s:%s", u.Original, u.Short, u.Password))
	return u.Hash == expectedCustomHash
}

// canonicalHash matches cf-worker/src/shortener.ts hashURL(original, { custom, pass, ttlMs }).
func canonicalHash(original, custom, pass string, ttlMs int64) string {
	input := fmt.Sprintf("%s\x00%s\x00%s\x00%d", original, custom, pass, ttlMs)
	sum := sha256.Sum256([]byte(input))
	return hex.EncodeToString(sum[:])
}

func canonicalPermanentHash(original string) string {
	return canonicalHash(original, "", "", 0)
}

func legacyUniqueHash(short, original string) string {
	sum := sha256.Sum256([]byte("legacy:" + short + "\x00" + original))
	return hex.EncodeToString(sum[:])
}

func sqlQuote(s string) string {
	clean := strings.ReplaceAll(s, "\x00", "")
	return "'" + strings.ReplaceAll(clean, "'", "''") + "'"
}

func isWorkerCompatibleURL(raw string) bool {
	if len(raw) > 2048 {
		return false
	}
	u, err := url.Parse(raw)
	if err != nil {
		return false
	}
	return u.Scheme == "http" || u.Scheme == "https"
}

func writeD1SQL(w io.Writer, res *exportResult, skipExpired bool, batchSize int, now time.Time) (exported int, skipped int, warnings int, err error) {
	if batchSize <= 0 {
		batchSize = 50
	}

	urls := make([]*types.URL, len(res.URLs))
	copy(urls, res.URLs)
	// Sort non-custom URLs before custom URLs, then by short code for deterministic output.
	sort.Slice(urls, func(i, j int) bool {
		ci, cj := isCustomLegacyURL(urls[i]), isCustomLegacyURL(urls[j])
		if ci != cj {
			return !ci && cj
		}
		return urls[i].Short < urls[j].Short
	})

	nowMs := now.UnixMilli()
	// Note: Do NOT include BEGIN TRANSACTION / COMMIT because wrangler d1 execute --remote rejects explicit transactions.
	if _, err = fmt.Fprintf(w, "-- Generated by yasuser migrate-d1 at %s\n", now.UTC().Format(time.RFC3339)); err != nil {
		return 0, 0, 0, err
	}
	if _, err = fmt.Fprintln(w, "-- Import with: npx wrangler d1 execute yasuser-db --remote --file=./migrate.sql"); err != nil {
		return 0, 0, 0, err
	}

	seenPermanentOriginal := make(map[string]bool)
	seenHash := make(map[string]bool)
	seenShort := make(map[string]bool)

	const insertPrefix = "INSERT OR IGNORE INTO urls (short, hash, original, is_custom, expire_at, created_at) VALUES\n  "
	batch := make([]string, 0, batchSize)
	batchBytes := len(insertPrefix)

	flush := func() error {
		if len(batch) == 0 {
			return nil
		}
		_, err := fmt.Fprintf(w, "%s%s;\n", insertPrefix, strings.Join(batch, ",\n  "))
		batch = batch[:0]
		batchBytes = len(insertPrefix)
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

		hasExpiry := u.Expire != nil && !u.Expire.IsZero()
		if skipExpired && hasExpiry && !u.Expire.After(now) {
			skipped++
			continue
		}
		seenShort[u.Short] = true

		if !isWorkerCompatibleURL(u.Original) {
			warnings++
		}

		expireSQL := "NULL"
		if hasExpiry {
			expireSQL = strconv.FormatInt(u.Expire.UnixMilli(), 10)
		}

		isCustom := isCustomLegacyURL(u)
		isCustomInt := 0
		if isCustom {
			isCustomInt = 1
		}

		var hash string
		if !hasExpiry && !isCustom && !seenPermanentOriginal[u.Original] {
			hash = canonicalPermanentHash(u.Original)
			seenPermanentOriginal[u.Original] = true
		} else if !hasExpiry && isCustom {
			candidate := canonicalHash(u.Original, u.Short, u.Password, 0)
			if !seenHash[candidate] {
				hash = candidate
			} else {
				hash = legacyUniqueHash(u.Short, u.Original)
			}
		} else {
			hash = legacyUniqueHash(u.Short, u.Original)
		}
		seenHash[hash] = true

		row := fmt.Sprintf(
			"(%s, %s, %s, %d, %s, %d)",
			sqlQuote(u.Short),
			sqlQuote(hash),
			sqlQuote(u.Original),
			isCustomInt,
			expireSQL,
			nowMs,
		)

		if len(batch) > 0 && (len(batch) >= batchSize || batchBytes+len(row)+4 > maxSQLStatementBytes) {
			if err = flush(); err != nil {
				return exported, skipped, warnings, err
			}
		}
		batch = append(batch, row)
		batchBytes += len(row) + 4
		exported++
	}

	if err = flush(); err != nil {
		return exported, skipped, warnings, err
	}

	seqSeed := maxInt64(100, res.KeyNums)
	if _, err = fmt.Fprintf(
		w,
		"INSERT INTO stats (key, value) VALUES ('seq', %d) ON CONFLICT(key) DO UPDATE SET value = MAX(value, excluded.value);\n",
		seqSeed,
	); err != nil {
		return exported, skipped, warnings, err
	}
	if _, err = fmt.Fprintf(
		w,
		"INSERT INTO stats (key, value) VALUES ('shortened', %d) ON CONFLICT(key) DO UPDATE SET value = MAX(value, excluded.value);\n",
		exported,
	); err != nil {
		return exported, skipped, warnings, err
	}
	if _, err = fmt.Fprintf(
		w,
		"INSERT INTO stats (key, value) VALUES ('visited', %d) ON CONFLICT(key) DO UPDATE SET value = MAX(value, excluded.value);\n",
		maxInt64(0, res.Visited),
	); err != nil {
		return exported, skipped, warnings, err
	}

	return exported, skipped, warnings, nil
}

func maxInt64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}
