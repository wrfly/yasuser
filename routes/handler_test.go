package routes

import (
	"bytes"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/gin-gonic/gin"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/wrfly/yasuser/config"
	"github.com/wrfly/yasuser/filter"
	"github.com/wrfly/yasuser/shortener"
)

func init() {
	gin.SetMode(gin.TestMode)
}

func newTestEngine(t *testing.T, domain string) (*gin.Engine, io.Closer) {
	t.Helper()
	dbPath := filepath.Join(t.TempDir(), "routes.db")
	st := shortener.New(config.StoreConfig{
		DBPath: dbPath,
		DBType: "bolt",
	})
	flt := filter.New(config.Filter{
		Domain: struct {
			WhiteList []string
			BlackList []string
		}{
			WhiteList: []string{"example.com", "kfd.me"},
		},
	})
	srv := newServer(config.SrvConfig{
		Domain: domain,
		Port:   8084,
		Limit:  1000,
	}, st, flt)

	e := gin.New()
	e.GET("/", srv.handleIndex())
	e.POST("/", srv.shortenURL())
	e.GET("/:code", srv.restoreShortLink())
	return e, st.(io.Closer)
}

func TestShortenAndRestoreFixes(t *testing.T) {
	e, closer := newTestEngine(t, "http://localhost:8084")
	defer closer.Close()

	// 1. Same-host check must catch port and trailing dot
	for _, bad := range []string{
		"http://localhost:8084/abc",
		"http://localhost./abc",
	} {
		req := httptest.NewRequest(http.MethodPost, "/", strings.NewReader(bad))
		w := httptest.NewRecorder()
		e.ServeHTTP(w, req)
		assert.Equal(t, http.StatusBadRequest, w.Code, bad)
	}

	// 2. Reserved custom names (Redis stats keys) rejected
	req := httptest.NewRequest(http.MethodPost, "/", strings.NewReader("https://example.com/a"))
	req.Header.Set("CUSTOM", "KEY_NUMS")
	w := httptest.NewRecorder()
	e.ServeHTTP(w, req)
	assert.Equal(t, http.StatusBadRequest, w.Code)

	// 3. Normal shorten + restore returns 302 Found without live outbound HEAD check
	req = httptest.NewRequest(http.MethodPost, "/", strings.NewReader("https://example.com/hello"))
	w = httptest.NewRecorder()
	e.ServeHTTP(w, req)
	require.Equal(t, http.StatusOK, w.Code)
	shortURL := strings.TrimSpace(w.Body.String())
	code := shortURL[strings.LastIndex(shortURL, "/")+1:]

	req = httptest.NewRequest(http.MethodGet, "/"+code, nil)
	w = httptest.NewRecorder()
	e.ServeHTTP(w, req)
	assert.Equal(t, http.StatusFound, w.Code)
	assert.Equal(t, "https://example.com/hello", w.Header().Get("Location"))

	// 4. User-Agent "Mercury" must NOT be mistaken for curl
	req = httptest.NewRequest(http.MethodGet, "/", nil)
	req.Header.Set("User-Agent", "curl/8.5.0")
	w = httptest.NewRecorder()
	e.ServeHTTP(w, req)
	assert.Contains(t, w.Body.String(), "curl http://localhost:8084 -d")

	// 5. Concurrent POST / requests must not panic on rate limiter map
	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			body := bytes.NewBufferString("https://example.com/concurrent")
			r := httptest.NewRequest(http.MethodPost, "/", body)
			r.RemoteAddr = "10.0.0.1:12345"
			rec := httptest.NewRecorder()
			e.ServeHTTP(rec, r)
			assert.Equal(t, http.StatusOK, rec.Code)
		}(i)
	}
	wg.Wait()
}
