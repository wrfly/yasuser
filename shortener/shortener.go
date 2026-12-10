package shortener

import (
	"fmt"
	"strings"
	"time"

	"github.com/sirupsen/logrus"

	"github.com/wrfly/yasuser/config"
	"github.com/wrfly/yasuser/shortener/cache"
	"github.com/wrfly/yasuser/shortener/db"
	"github.com/wrfly/yasuser/types"
	"github.com/wrfly/yasuser/utils"
)

const maxShortCollisionRetries = 16

type Shortener interface {
	// Shorten a long URL
	Shorten(long string, ops *types.ShortOptions) (*types.URL, error)
	// Restore a short URL
	Restore(short string) (*types.URL, error)
	// get status (total handled and visited)
	Status() (int64, int64)
}

type shortener struct {
	db     db.Database
	cacher cache.Cacher
}

func New(conf config.StoreConfig) Shortener {
	db, err := db.New(conf)
	if err != nil {
		logrus.Fatalf("Create Shortener error: %v", err)
	}

	return shortener{
		db:     db,
		cacher: cache.NewCacher(100 * 1024 * 1024),
	}
}

func (s shortener) Close() error {
	return s.db.Close()
}

// Shorten a long URL
func (s shortener) Shorten(long string, opts *types.ShortOptions) (*types.URL, error) {
	// check custom URL
	if opts == nil {
		opts = &types.ShortOptions{}
	} else if s.customURLAlreadyExist(opts.Custom, long) {
		return nil, types.ErrAlreadyExist
	}

	// a long URL and its opts made up the hashSum
	hashSum := utils.HashURL(long, opts)

	// get from mem-cache (verify original URL to guard against hash collisions)
	if cacheURL, err := s.cacher.GetByHash(hashSum); err == nil {
		if !cacheURL.Expired() && cacheURL.Original == long {
			logrus.Debugf("cache get %s=%s", long, cacheURL.Short)
			return cacheURL, nil
		}
	}

	// cache not found, check database
	if shortURL, err := s.db.GetShort(hashSum); err == nil {
		if !shortURL.Expired() && shortURL.Original == long {
			s.cacher.Store(shortURL)
			return shortURL, nil
		}
		logrus.Debugf("url expired or new customURL, re-create it")
	} else if err != types.ErrNotFound {
		logrus.Errorf("get shortURL from db error: %s", err)
		return nil, err
	}
	logrus.Debugf("url %s not found, create a new one", long)

	short := opts.Custom
	if short == "" {
		allocated, err := s.allocateShortCode()
		if err != nil {
			return nil, err
		}
		short = allocated
	}
	logrus.Debugf("short %s to %s", long, short)

	u := newURL(hashSum, short, long, opts)
	if err := s.db.Store(u); err != nil {
		return nil, err
	}

	s.cacher.Store(u)
	logrus.Debugf("shorten URL: [ %s ] -> [ %s ]; opts: %v", long, short, opts)

	return u, nil
}

func (s shortener) allocateShortCode() (string, error) {
	for i := 0; i < maxShortCollisionRetries; i++ {
		keyNum, err := s.db.IncKey()
		if err != nil {
			return "", err
		}
		candidate := strings.TrimLeft(utils.CalHash(keyNum), "0")
		if candidate == "" {
			candidate = "0"
		}
		// Never overwrite an active existing custom short URL.
		if existing, err := s.lookupByShort(candidate); err == nil && !existing.Expired() {
			continue
		}
		return candidate, nil
	}
	return "", fmt.Errorf("failed to allocate non-colliding short URL")
}

func newURL(hashSum, short, long string, opts *types.ShortOptions) *types.URL {
	u := new(types.URL)
	u.Hash = hashSum
	u.Short = short
	u.Original = long

	if opts.TTL.Seconds() > 0 {
		exp := time.Now().Add(opts.TTL)
		u.Expire = &exp
	}
	return u
}

func (s shortener) lookupByShort(short string) (*types.URL, error) {
	if url, err := s.cacher.GetByShort(short); err == nil {
		return url, nil
	}
	return s.db.GetLong(short)
}

// Restore a short URL
func (s shortener) Restore(short string) (*types.URL, error) {
	// found in cache
	if url, err := s.cacher.GetByShort(short); err == nil {
		logrus.Debugf("cache get %s=%s", short, url)
		s.db.IncVisited()
		return url, nil
	}

	url, err := s.db.GetLong(short)
	if err == types.ErrNotFound {
		return nil, err
	}
	if err != nil {
		logrus.Errorf("restore URL error: %s", err)
		return nil, err
	}

	s.cacher.Store(url)
	logrus.Debugf("restore url [ %s ] -> [ %s ]", short, url.Original)
	s.db.IncVisited()

	return url, nil
}

func (s shortener) customURLAlreadyExist(short, long string) bool {
	if short == "" {
		return false
	}
	// Use lookupByShort so conflict checking does NOT falsely increment visited stats.
	if url, err := s.lookupByShort(short); err == nil {
		if url.Expired() {
			return false
		}
		if url.Original != long {
			return true
		}
	}

	return false
}

func (s shortener) Status() (int64, int64) {
	k, _ := s.db.Keys()
	v, _ := s.db.Visited()
	return k, v
}
