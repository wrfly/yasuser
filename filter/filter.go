package filter

import (
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/wrfly/yasuser/config"
)

type Filter interface {
	OK(*url.URL) error
	// CheckStatic validates domain/keyword rules without making an outbound HTTP HEAD request.
	CheckStatic(*url.URL) error
}

type list struct {
	blacklist map[string]bool
	whitelist map[string]bool
}

type urlFilter struct {
	domain  list
	keyword list
}

var simpleHTTPClient = &http.Client{
	Timeout: 3 * time.Second,
	Transport: &http.Transport{
		DisableKeepAlives: true,
		ForceAttemptHTTP2: false,
	},
	CheckRedirect: func(req *http.Request, via []*http.Request) error {
		return http.ErrUseLastResponse
	},
}

func normalizeHost(h string) string {
	return strings.TrimRight(strings.ToLower(strings.TrimSpace(h)), ".")
}

func (f *urlFilter) CheckStatic(u *url.URL) error {
	host := normalizeHost(u.Hostname())

	// Domain blacklist always takes precedence over keyword whitelist.
	if f.domain.blacklist[host] {
		return ErrBadDomain
	}

	// Whitelisted domain bypasses keyword checks.
	if f.domain.whitelist[host] {
		return nil
	}

	target := strings.ToLower(u.Path + "?" + u.RawQuery)
	for x := range f.keyword.whitelist {
		if x != "" && strings.Contains(target, x) {
			return nil
		}
	}

	for x := range f.keyword.blacklist {
		if x != "" && strings.Contains(target, x) {
			return ErrBadKeyword
		}
	}

	return nil
}

func (f *urlFilter) OK(u *url.URL) error {
	if err := f.CheckStatic(u); err != nil {
		return err
	}

	// Whitelisted domain bypasses 3xx check.
	if f.domain.whitelist[normalizeHost(u.Hostname())] {
		return nil
	}

	// 3xx urls (only for http/https)
	if u.Scheme == "http" || u.Scheme == "https" {
		resp, err := simpleHTTPClient.Head(u.String())
		if err != nil {
			return err
		}
		defer resp.Body.Close()
		if resp.StatusCode/100 == 3 {
			return ErrRedirect
		}
	}

	return nil
}

func makeList(slice []string, isDomain bool) map[string]bool {
	x := make(map[string]bool, len(slice))
	for _, s := range slice {
		s = strings.ToLower(strings.TrimSpace(s))
		if isDomain {
			s = normalizeHost(s)
		}
		if s != "" {
			x[s] = true
		}
	}
	return x
}

// New filter
func New(conf config.Filter) Filter {
	return &urlFilter{
		domain: list{
			whitelist: makeList(conf.Domain.WhiteList, true),
			blacklist: makeList(conf.Domain.BlackList, true),
		},
		keyword: list{
			whitelist: makeList(conf.Keyword.WhiteList, false),
			blacklist: makeList(conf.Keyword.BlackList, false),
		},
	}
}
