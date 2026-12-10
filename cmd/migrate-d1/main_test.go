package main

import (
	"bytes"
	"encoding/gob"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/boltdb/bolt"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/wrfly/yasuser/config"
	"github.com/wrfly/yasuser/shortener/db"
	"github.com/wrfly/yasuser/types"
	"github.com/wrfly/yasuser/utils"
)

func TestMigrateFromBoltDB(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "yasuser.db")

	store, err := db.New(config.StoreConfig{
		DBPath: dbPath,
		DBType: "bolt",
	})
	require.NoError(t, err)

	origURL := "https://kfd.me/post?a=1&b='quoted'"
	// Intentionally make the custom code ("aaa-custom") sort alphabetically BEFORE the auto code ("z9")
	// to verify non-custom URL still receives canonicalPermanentHash and custom URL gets is_custom=1.
	uAuto := &types.URL{
		Original: origURL,
		Short:    "z9",
		Hash:     utils.HashURL(origURL, &types.ShortOptions{}),
	}
	require.NoError(t, store.Store(uAuto))

	uCustom := &types.URL{
		Original: origURL,
		Short:    "aaa-custom",
		Hash:     utils.HashURL(origURL, &types.ShortOptions{Custom: "aaa-custom"}),
	}
	require.NoError(t, store.Store(uCustom))

	// Zero time.Time should be treated as permanent (NULL), not expired
	zeroTime := time.Time{}
	uZeroExp := &types.URL{
		Original: "https://example.com/zero-time",
		Short:    "1D",
		Hash:     utils.HashURL("https://example.com/zero-time", &types.ShortOptions{}),
		Expire:   &zeroTime,
	}
	require.NoError(t, store.Store(uZeroExp))

	expiredAt := time.Now().Add(-1 * time.Second)
	uExpired := &types.URL{
		Original: "https://expired.example/old",
		Short:    "old-link",
		Hash:     utils.HashURL("https://expired.example/old", &types.ShortOptions{Custom: "old-link", TTL: time.Second}),
		Expire:   &expiredAt,
	}
	require.NoError(t, store.Store(uExpired))

	// Legacy ftp URL should export with a warning
	uFTP := &types.URL{
		Original: "ftp://files.example.com/pub",
		Short:    "1E",
		Hash:     utils.HashURL("ftp://files.example.com/pub", &types.ShortOptions{}),
	}
	require.NoError(t, store.Store(uFTP))

	_, err = store.IncVisited()
	require.NoError(t, err)
	_, err = store.IncVisited()
	require.NoError(t, err)

	require.NoError(t, store.Close())

	res, err := readBoltDB(dbPath)
	require.NoError(t, err)
	assert.Equal(t, int64(2), res.Visited)
	assert.Len(t, res.URLs, 5)

	var buf bytes.Buffer
	exported, skipped, warnings, err := writeD1SQL(&buf, res, true, 50, time.Now())
	require.NoError(t, err)
	assert.Equal(t, 4, exported)
	assert.Equal(t, 1, skipped)
	assert.Equal(t, 1, warnings)

	sqlOut := buf.String()
	// Ensure no explicit transaction statements (incompatible with wrangler d1 execute --remote)
	assert.NotContains(t, sqlOut, "BEGIN TRANSACTION")
	assert.Contains(t, sqlOut, "'z9'")
	assert.Contains(t, sqlOut, "'aaa-custom'")
	assert.Contains(t, sqlOut, "'1D'")
	assert.NotContains(t, sqlOut, "'old-link'")
	// Single quote in URL must be SQL-escaped
	assert.Contains(t, sqlOut, "https://kfd.me/post?a=1&b=''quoted''")

	// Verify auto URL got canonicalPermanentHash with is_custom=0, while custom URL got custom hash with is_custom=1
	hAuto := canonicalPermanentHash(origURL)
	hCustom := canonicalHash(origURL, "aaa-custom", "", 0)
	assert.Contains(t, sqlOut, "('z9', '"+hAuto+"', 'https://kfd.me/post?a=1&b=''quoted''', 0, NULL,")
	assert.Contains(t, sqlOut, "('aaa-custom', '"+hCustom+"', 'https://kfd.me/post?a=1&b=''quoted''', 1, NULL,")

	// Must seed seq, shortened, and visited stats
	assert.Contains(t, sqlOut, "INSERT INTO stats (key, value) VALUES ('shortened', 4)")
	assert.Contains(t, sqlOut, "INSERT INTO stats (key, value) VALUES ('visited', 2)")
}

func TestWriteD1SQLRespectsStatementByteLimit(t *testing.T) {
	longPath := strings.Repeat("a", 1900)
	res := &exportResult{}
	for i := 0; i < 60; i++ {
		short := "s" + strings.Repeat("0", 3) + string(rune('A'+(i%26))) + string(rune('a'+(i/26)))
		orig := "https://example.com/" + short + "/" + longPath
		res.URLs = append(res.URLs, &types.URL{
			Short:    short,
			Original: orig,
			Hash:     utils.HashURL(orig, &types.ShortOptions{}),
		})
	}

	var buf bytes.Buffer
	exported, _, _, err := writeD1SQL(&buf, res, true, 50, time.Now())
	require.NoError(t, err)
	assert.Equal(t, 60, exported)

	// Every individual SQL statement must stay well under D1's 100 KB limit
	for _, stmt := range strings.Split(buf.String(), ";\n") {
		assert.LessOrEqual(t, len(stmt), 70*1024, "SQL statement exceeded safe D1 byte limit")
	}
}

func TestMigrateLegacyGobOriPassFromBoltDB(t *testing.T) {
	type legacyV016URL struct {
		Ori    string
		Pass   string
		Short  string
		Hash   string
		Expire *time.Time
	}

	dbPath := filepath.Join(t.TempDir(), "legacy.db")
	bdb, err := bolt.Open(dbPath, 0600, nil)
	require.NoError(t, err)

	oldRec := legacyV016URL{
		Ori:   "https://kfd.me/from-2019",
		Pass:  "p1",
		Short: "1C",
		Hash:  utils.HashURL("https://kfd.me/from-2019", &types.ShortOptions{Pass: "p1"}),
	}
	var raw bytes.Buffer
	require.NoError(t, gob.NewEncoder(&raw).Encode(&oldRec))

	require.NoError(t, bdb.Update(func(tx *bolt.Tx) error {
		lb, err := tx.CreateBucketIfNotExists([]byte("l"))
		if err != nil {
			return err
		}
		sb, err := tx.CreateBucketIfNotExists([]byte("s"))
		if err != nil {
			return err
		}
		if err := lb.Put([]byte("1C"), raw.Bytes()); err != nil {
			return err
		}
		return sb.Put([]byte(oldRec.Hash), raw.Bytes())
	}))
	require.NoError(t, bdb.Close())

	res, err := readBoltDB(dbPath)
	require.NoError(t, err)
	require.Len(t, res.URLs, 1)
	assert.Equal(t, "1C", res.URLs[0].Short)
	assert.Equal(t, "https://kfd.me/from-2019", res.URLs[0].Original)
	assert.Equal(t, "p1", res.URLs[0].Password)

	var sqlBuf bytes.Buffer
	exported, skipped, warnings, err := writeD1SQL(&sqlBuf, res, true, 50, time.Now())
	require.NoError(t, err)
	assert.Equal(t, 1, exported)
	assert.Equal(t, 0, skipped)
	assert.Equal(t, 0, warnings)
	assert.Contains(t, sqlBuf.String(), "https://kfd.me/from-2019")
}
