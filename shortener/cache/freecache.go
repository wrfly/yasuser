package cache

import (
	"runtime/debug"
	"time"

	"github.com/coocood/freecache"
	"github.com/sirupsen/logrus"
	"github.com/wrfly/yasuser/types"
)

const (
	shortKeyPrefix = "s:"
	hashKeyPrefix  = "h:"
)

type Cacher struct {
	cache *freecache.Cache
}

func NewCacher(cacheSize int) Cacher {
	cache := freecache.NewCache(cacheSize)
	debug.SetGCPercent(20)
	return Cacher{cache: cache}
}

func (c Cacher) Store(u *types.URL) {
	exp := 0 // 0 means never expire in freecache
	if u.Expire != nil && !u.Expire.IsZero() {
		exp = int(time.Until(*u.Expire).Seconds())
		if exp <= 0 {
			// less than 1s
			return
		}
		logrus.Debugf("cache store %v with ttl %d", u, exp)
	}
	_ = c.cache.Set([]byte(shortKeyPrefix+u.Short), u.Bytes(), exp)
	_ = c.cache.Set([]byte(hashKeyPrefix+u.Hash), u.Bytes(), exp)
}

func (c Cacher) GetByShort(short string) (*types.URL, error) {
	return c.get(shortKeyPrefix + short)
}

func (c Cacher) GetByHash(hash string) (*types.URL, error) {
	return c.get(hashKeyPrefix + hash)
}

// Get retrieves a value by raw key (kept for compatibility).
func (c Cacher) Get(key string) (*types.URL, error) {
	return c.get(key)
}

func (c Cacher) get(key string) (*types.URL, error) {
	bVal, err := c.cache.Get([]byte(key))
	if err != nil {
		return nil, err
	}
	if len(bVal) == 0 {
		return nil, types.ErrNotFound
	}
	u := new(types.URL)
	u.Decode(bVal)
	return u, nil
}

func (c Cacher) Del(key string) bool {
	return c.cache.Del([]byte(key))
}
