package routes

import (
	"fmt"
	"html/template"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/gin-gonic/gin"
	"github.com/sirupsen/logrus"
	"github.com/wrfly/testing-kit/util/tokenbucket"

	"github.com/wrfly/yasuser/bg"
	"github.com/wrfly/yasuser/config"
	"github.com/wrfly/yasuser/filter"
	"github.com/wrfly/yasuser/routes/asset"
	s "github.com/wrfly/yasuser/shortener"
	"github.com/wrfly/yasuser/types"
)

const (
	maxPasswordLength = 60
	maxCustomLength   = 60
	maxTrackedIPs     = 10000
)

var (
	validCustomURI *regexp.Regexp
	indexTemplate  *template.Template
	reservedCustom = map[string]bool{
		"key_nums": true,
		"visited":  true,
		"debug":    true,
	}
)

func init() {
	validURI, err := regexp.Compile("^[a-zA-Z0-9][a-zA-Z0-9_+-]+$")
	if err != nil {
		panic(err)
	}
	validCustomURI = validURI

	a, err := asset.Find("/index.html")
	if err != nil {
		panic(err)
	}
	indexTemplate = a.Template()
}

type ipRateLimiter struct {
	mu      sync.Mutex
	limit   int64
	buckets map[string]tokenbucket.Bucket
}

func newIPRateLimiter(limit int64) *ipRateLimiter {
	if limit <= 0 {
		limit = 10
	}
	return &ipRateLimiter{
		limit:   limit,
		buckets: make(map[string]tokenbucket.Bucket),
	}
}

func (rl *ipRateLimiter) allow(ip string) bool {
	rl.mu.Lock()
	defer rl.mu.Unlock()

	if len(rl.buckets) >= maxTrackedIPs {
		// Prevent unbounded memory growth from IP churn.
		rl.buckets = make(map[string]tokenbucket.Bucket)
	}
	tb, ok := rl.buckets[ip]
	if !ok {
		tb = tokenbucket.New(rl.limit, time.Second)
		rl.buckets[ip] = tb
	}
	return tb.TakeOne()
}

type server struct {
	domain string
	gaID   string
	limit  int64

	handler    s.Shortener
	assetFiles map[string]bool
	assetNames map[string]bool
	filter     filter.Filter

	host string
	rl   *ipRateLimiter
}

func newServer(conf config.SrvConfig,
	shortener s.Shortener, filter filter.Filter) server {

	u, err := url.Parse(conf.Domain)
	if err != nil {
		panic(err)
	}

	srv := server{
		domain:     strings.TrimRight(conf.Domain, "/"),
		host:       strings.TrimRight(strings.ToLower(u.Hostname()), "."),
		handler:    shortener,
		gaID:       conf.GAID,
		limit:      conf.Limit,
		assetFiles: make(map[string]bool),
		assetNames: make(map[string]bool),
		rl:         newIPRateLimiter(conf.Limit),
		filter:     filter,
	}
	for _, a := range asset.List() {
		name := a.Name()
		srv.assetFiles[name] = true
		trimmed := strings.TrimPrefix(strings.ToLower(name), "/")
		if trimmed != "" {
			srv.assetNames[trimmed] = true
		}
	}

	return srv
}

func (s *server) handleIndex() gin.HandlerFunc {
	return func(c *gin.Context) {
		if strings.Contains(strings.ToLower(c.Request.UserAgent()), "curl") {
			// query from curl
			c.String(200, fmt.Sprintf("curl %s -d \"%s\"\n",
				s.domain, "http://longlonglong.com/long/long/long?a=1&b=2"))
		} else {
			shortened, requests := s.handler.Status()
			// visit from a web browser
			indexTemplate.Execute(c.Writer, map[string]interface{}{
				"domain":    s.domain,
				"gaID":      s.gaID,
				"shortened": shortened,
				"requests":  requests,
				"bglink":    bg.Image(),
			})
		}
	}
}

func (s *server) restoreShortLink() gin.HandlerFunc {
	return func(c *gin.Context) {
		logrus.Debugf("request code: %s", c.Request.RequestURI)

		code := c.Param("code")
		if code == "" {
			c.String(404, "not found")
			return
		}
		if s.assetFiles["/"+code] {
			asset.Handler(c.Writer, c.Request)
			return
		}

		shortURL, err := s.handler.Restore(code)
		if err != nil {
			if err == types.ErrNotFound {
				c.String(http.StatusNotFound, err.Error())
			} else {
				c.String(http.StatusInternalServerError, err.Error())
			}
			return
		}

		if shortURL.Expired() {
			c.String(http.StatusNotFound, "URL expired")
			return
		}

		// Use static validation on read path so redirects don't hang on live outbound HEAD requests.
		if err := s.invalidURL(shortURL.Original, false); err != nil {
			c.String(http.StatusBadRequest, err.Error())
		} else {
			c.Redirect(http.StatusFound, shortURL.Original)
		}
	}
}

func (s *server) shortenURL() gin.HandlerFunc {
	return func(c *gin.Context) {
		// thread-safe per-IP rate limit
		if !s.rl.allow(c.ClientIP()) {
			badRequest(c, fmt.Errorf("rate exceeded"))
			return
		}

		bs, err := io.ReadAll(io.LimitReader(c.Request.Body, _MaxURLLength+1))
		if err != nil {
			badRequest(c, err)
			return
		}
		if len(bs) > _MaxURLLength {
			badRequest(c, types.ErrURLTooLong)
			return
		}

		longURL := strings.TrimSpace(string(bs))
		if err := s.invalidURL(longURL, true); err != nil {
			badRequest(c, err)
			return
		}

		opts, err := s.generateOptions(c.Request.Header)
		if err != nil {
			badRequest(c, err)
			return
		}
		shortURL, err := s.handler.Shorten(longURL, opts)
		if err != nil {
			badRequest(c, err)
			return
		}

		c.String(200, fmt.Sprintf("%s/%s\n", s.domain, shortURL.Short))
	}
}

func badRequest(c *gin.Context, err error) {
	c.String(http.StatusBadRequest, fmt.Sprintln(err.Error()))
}

func (s *server) generateOptions(h http.Header) (*types.ShortOptions, error) {
	var (
		duration time.Duration = -1
		err      error
	)

	customURI := strings.TrimSpace(h.Get("CUSTOM"))
	passWord := h.Get("PASS")
	ttl := strings.TrimSpace(h.Get("TTL"))
	if ttl != "" {
		duration, err = time.ParseDuration(ttl)
		if err != nil {
			return nil, err
		}
	}

	if len(passWord) > maxPasswordLength {
		return nil, fmt.Errorf("password length exceeded, max %d",
			maxPasswordLength)
	}

	if customURI != "" {
		if len(customURI) > maxCustomLength {
			return nil, fmt.Errorf("custom URI length exceeded, max %d",
				maxCustomLength)
		}
		if !validCustomURI.MatchString(customURI) {
			return nil, fmt.Errorf("invalid custom URI, must match %s",
				validCustomURI.String())
		}
		lowerCustom := strings.ToLower(customURI)
		if s.assetNames[lowerCustom] || reservedCustom[lowerCustom] {
			return nil, fmt.Errorf("custom URI %q is reserved", customURI)
		}
	}

	return &types.ShortOptions{
		Custom: customURI,
		TTL:    duration,
		Pass:   passWord,
	}, nil
}

func (s *server) invalidURL(URL string, checkRedirect bool) error {
	if URL == "" {
		return types.ErrScheme
	}
	u, err := url.Parse(URL)
	if err != nil {
		return err
	}

	host := strings.TrimRight(strings.ToLower(u.Hostname()), ".")
	if host == s.host {
		return types.ErrSameHost
	}
	switch u.Scheme {
	case "http", "https", "ftp", "tcp":
	default:
		return types.ErrScheme
	}

	if checkRedirect {
		return s.filter.OK(u)
	}
	return s.filter.CheckStatic(u)
}
