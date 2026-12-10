package bg

import (
	"encoding/json"
	"io"
	"net/http"
	"sync"
	"time"

	"github.com/sirupsen/logrus"
)

const bingDailyURL = "https://www.bing.com/HPImageArchive.aspx?format=js&idx=0&n=1&mkt=zh-CN"

type bingDaily struct {
	Images []struct {
		URL     string `json:"url"`
		URLBase string `json:"urlbase"`
	} `json:"images"`
}

var (
	mu   sync.RWMutex
	link string
	last time.Time

	httpClient = &http.Client{
		Timeout: 3 * time.Second,
	}
)

func Image() string {
	mu.RLock()
	if time.Since(last) < time.Minute*10 && link != "" {
		cached := link
		mu.RUnlock()
		return cached
	}
	fallback := link
	mu.RUnlock()

	resp, err := httpClient.Get(bingDailyURL)
	if err != nil {
		logrus.Errorf("get image link error: %s", err)
		return fallback
	}
	defer resp.Body.Close()

	bs, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		logrus.Errorf("read body error: %s", err)
		return fallback
	}
	r := new(bingDaily)
	if err := json.Unmarshal(bs, r); err != nil {
		logrus.Errorf("unmarshal json error: %s", err)
		return fallback
	}

	if len(r.Images) >= 1 && r.Images[0].URL != "" {
		newLink := "https://www.bing.com" + r.Images[0].URL
		mu.Lock()
		link = newLink
		last = time.Now()
		mu.Unlock()
		return newLink
	}
	logrus.Error("no images")
	return fallback
}
