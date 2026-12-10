package main

import (
	"bytes"
	"path/filepath"
	"strings"
	"testing"
	"time"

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
	u1 := &types.URL{
		Original: origURL,
		Short:    "1C",
		Hash:     utils.HashURL(origURL, &types.ShortOptions{}),
	}
	require.NoError(t, store.Store(u1))

	u2 := &types.URL{
		Original: origURL,
		Short:    "my-post",
		Hash:     utils.HashURL(origURL, &types.ShortOptions{Custom: "my-post"}),
	}
	require.NoError(t, store.Store(u2))

	expiredAt := time.Now().Add(-1 * time.Second)
	u3 := &types.URL{
		Original: "https://expired.example/old",
		Short:    "old-link",
		Hash:     utils.HashURL("https://expired.example/old", &types.ShortOptions{Custom: "old-link", TTL: time.Second}),
		Expire:   &expiredAt,
	}
	require.NoError(t, store.Store(u3))

	_, err = store.IncVisited()
	require.NoError(t, err)
	_, err = store.IncVisited()
	require.NoError(t, err)

	require.NoError(t, store.Close())

	res, err := readBoltDB(dbPath)
	require.NoError(t, err)
	assert.Equal(t, int64(2), res.Visited)
	assert.Len(t, res.URLs, 3)

	var buf bytes.Buffer
	exported, skipped, err := writeD1SQL(&buf, res, true, 2, time.Now())
	require.NoError(t, err)
	assert.Equal(t, 2, exported)
	assert.Equal(t, 1, skipped)

	sqlOut := buf.String()
	// Ensure no explicit transaction statements (incompatible with wrangler d1 execute --remote)
	assert.NotContains(t, sqlOut, "BEGIN TRANSACTION")
	assert.Contains(t, sqlOut, "INSERT OR IGNORE INTO urls")
	assert.Contains(t, sqlOut, "'1C'")
	assert.Contains(t, sqlOut, "'my-post'")
	assert.NotContains(t, sqlOut, "'old-link'")
	// Single quote in URL must be SQL-escaped
	assert.Contains(t, sqlOut, "https://kfd.me/post?a=1&b=''quoted''")
	// Must preserve visited stats
	assert.Contains(t, sqlOut, "UPDATE stats SET value = MAX(value, 2) WHERE key = 'visited';")
	// Both URLs with identical Original must receive distinct hashes (no UNIQUE collision)
	h1 := canonicalPermanentHash(origURL)
	assert.Equal(t, 1, strings.Count(sqlOut, h1))
}
