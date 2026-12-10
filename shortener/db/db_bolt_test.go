package db

import (
	"fmt"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/wrfly/yasuser/types"
)

func TestBoltDB(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "test.db")

	u := &types.URL{
		Short:    "_1B",
		Original: "http://kfd.me",
		Hash:     "5d41402abc4b2a76b9719d911017c592",
	}

	db, err := newBoltDB(dbPath)
	require.NoError(t, err)
	defer db.Close()

	require.NoError(t, db.Store(u))

	uShort, err := db.GetShort(u.Hash)
	require.NoError(t, err)
	assert.Equal(t, uShort.Bytes(), u.Bytes())

	uLong, err := db.GetLong(u.Short)
	require.NoError(t, err)
	assert.Equal(t, uLong.Bytes(), u.Bytes())

	_, err = db.GetShort("nonono")
	assert.Equal(t, types.ErrNotFound, err)

	_, err = db.GetLong("nonono")
	assert.Equal(t, types.ErrNotFound, err)
}

func TestBoltDBLenAndPersistence(t *testing.T) {
	dbPath := filepath.Join(t.TempDir(), "len.db")
	initialSkip := skipKeyNum

	db, err := newBoltDB(dbPath)
	require.NoError(t, err)

	count := 10
	for index := 0; index < count; index++ {
		u := &types.URL{
			Short:    fmt.Sprintf("s%d", index),
			Original: fmt.Sprintf("http://u.kfd.me/index-%d", index),
			Hash:     fmt.Sprintf("h%d", index),
		}
		_, err := db.IncKey()
		require.NoError(t, err)
		require.NoError(t, db.Store(u))
	}

	_, err = db.IncVisited()
	require.NoError(t, err)
	_, err = db.IncVisited()
	require.NoError(t, err)

	k, err := db.IncKey()
	require.NoError(t, err)
	assert.Equal(t, int64(count)+initialSkip, k)
	// Package global skipKeyNum must never be mutated
	assert.Equal(t, initialSkip, skipKeyNum)

	require.NoError(t, db.Close())

	// Reopen and verify key_nums & visited counters persisted cleanly
	db2, err := newBoltDB(dbPath)
	require.NoError(t, err)
	defer db2.Close()

	keysAfterReopen, err := db2.Keys()
	require.NoError(t, err)
	assert.GreaterOrEqual(t, keysAfterReopen, k+1)

	visitedAfterReopen, err := db2.Visited()
	require.NoError(t, err)
	assert.Equal(t, int64(2), visitedAfterReopen)
}
