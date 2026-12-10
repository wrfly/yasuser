package db

import (
	"fmt"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/boltdb/bolt"
	"github.com/sirupsen/logrus"
	"github.com/wrfly/yasuser/types"
)

const (
	shortBucket = "s"
	longBucket  = "l"
	statsBucket = "st"
)

var (
	visitedKey = []byte("visited")
	keyNumsKey = []byte("key_nums")
)

type boltDB struct {
	db      *bolt.DB
	length  *int64
	visited *int64

	dirtyVisited int32
	stopCh       chan struct{}
	closeOnce    sync.Once
	wg           sync.WaitGroup
}

func newBoltDB(path string) (*boltDB, error) {
	db, err := bolt.Open(path, 0600, &bolt.Options{Timeout: 3 * time.Second})
	if err != nil {
		return nil, err
	}
	if db == nil {
		return nil, fmt.Errorf("db is nil")
	}

	initialLen := skipKeyNum
	visited := int64(0)
	b := &boltDB{
		db:      db,
		length:  &initialLen,
		visited: &visited,
		stopCh:  make(chan struct{}),
	}
	if err := b.createBucket(longBucket); err != nil {
		db.Close()
		return nil, err
	}
	if err := b.createBucket(shortBucket); err != nil {
		db.Close()
		return nil, err
	}
	if err := b.createBucket(statsBucket); err != nil {
		db.Close()
		return nil, err
	}

	err = b.db.View(func(tx *bolt.Tx) error {
		bkt := tx.Bucket([]byte(shortBucket))
		fromKeys := skipKeyNum + int64(bkt.Stats().KeyN)

		statsBkt := tx.Bucket([]byte(statsBucket))
		if rawKeyNums := string(statsBkt.Get(keyNumsKey)); rawKeyNums != "" {
			if stored, err := strconv.ParseInt(rawKeyNums, 10, 64); err == nil && stored > fromKeys {
				fromKeys = stored
			}
		}
		atomic.StoreInt64(b.length, fromKeys)

		v := string(statsBkt.Get(visitedKey))
		if v != "" {
			i, err := strconv.ParseInt(v, 10, 64)
			if err != nil {
				return err
			}
			atomic.StoreInt64(b.visited, i)
		}
		return nil
	})
	if err != nil {
		db.Close()
		return nil, err
	}

	b.wg.Add(1)
	go b.flushLoop()

	return b, nil
}

func (b *boltDB) flushLoop() {
	defer b.wg.Done()
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ticker.C:
			if atomic.SwapInt32(&b.dirtyVisited, 0) == 1 {
				_ = b.flushStats()
			}
		case <-b.stopCh:
			_ = b.flushStats()
			return
		}
	}
}

func (b *boltDB) flushStats() error {
	return b.db.Update(func(tx *bolt.Tx) error {
		statsBkt := tx.Bucket([]byte(statsBucket))
		if err := statsBkt.Put(visitedKey, []byte(strconv.FormatInt(atomic.LoadInt64(b.visited), 10))); err != nil {
			return err
		}
		return statsBkt.Put(keyNumsKey, []byte(strconv.FormatInt(atomic.LoadInt64(b.length), 10)))
	})
}

func (b *boltDB) createBucket(bucketName string) error {
	return b.db.Update(func(tx *bolt.Tx) error {
		_, err := tx.CreateBucketIfNotExists([]byte(bucketName))
		if err != nil {
			return fmt.Errorf("create bucket: %s", err)
		}
		return nil
	})
}

func (b *boltDB) Close() error {
	var err error
	b.closeOnce.Do(func() {
		close(b.stopCh)
		b.wg.Wait()
		err = b.db.Close()
	})
	return err
}

func (b *boltDB) Store(URL *types.URL) error {
	logrus.Debugf("store %v", URL)

	return b.db.Update(func(tx *bolt.Tx) error {
		if err := tx.Bucket([]byte(shortBucket)).Put(URL.HashSum(), URL.Bytes()); err != nil {
			return err
		}
		if err := tx.Bucket([]byte(longBucket)).Put(URL.ShortURL(), URL.Bytes()); err != nil {
			return err
		}
		return tx.Bucket([]byte(statsBucket)).Put(
			keyNumsKey,
			[]byte(strconv.FormatInt(atomic.LoadInt64(b.length), 10)),
		)
	})
}

func (b *boltDB) GetShort(hashSum string) (*types.URL, error) {
	return b.get(shortBucket, hashSum)
}

// Keys returns the current key counter value.
func (b *boltDB) Keys() (int64, error) {
	return atomic.LoadInt64(b.length), nil
}

// IncKey returns the current length of keys, and +1
// use atomic for concurrency conflict handling
func (b *boltDB) IncKey() (int64, error) {
	return atomic.AddInt64(b.length, 1) - 1, nil
}

func (b *boltDB) Visited() (int64, error) {
	return atomic.LoadInt64(b.visited), nil
}

func (b *boltDB) IncVisited() (int64, error) {
	v := atomic.AddInt64(b.visited, 1)
	atomic.StoreInt32(&b.dirtyVisited, 1)
	return v, nil
}

func (b *boltDB) GetLong(shortURL string) (*types.URL, error) {
	return b.get(longBucket, shortURL)
}

func (b *boltDB) get(bkName, key string) (*types.URL, error) {
	u := new(types.URL)
	err := b.db.View(func(tx *bolt.Tx) error {
		b := tx.Bucket([]byte(bkName))
		v := b.Get([]byte(key))
		if len(v) == 0 {
			return types.ErrNotFound
		}
		if err := u.DecodeBytes(v); err != nil {
			return types.ErrNotFound
		}
		if u.Short == "" {
			u.Short = key
		}
		if u.Original == "" {
			return types.ErrNotFound
		}
		return nil
	})
	logrus.Debugf("bolt get [%s]: %s=%v", bkName, key, u)

	return u, err
}
