package filter

import (
	"net/url"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/wrfly/yasuser/config"
)

func TestFilterCheckStatic(t *testing.T) {
	f := New(config.Filter{
		Domain: struct {
			WhiteList []string
			BlackList []string
		}{
			WhiteList: []string{"kfd.me"},
			BlackList: []string{"evil.com"},
		},
		Keyword: struct {
			WhiteList []string
			BlackList []string
		}{
			WhiteList: []string{"yasuser"},
			BlackList: []string{"banned"},
		},
	})

	// Domain blacklist cannot be bypassed by trailing dot, uppercase, or keyword whitelist
	for _, raw := range []string{
		"https://evil.com/ok",
		"https://EVIL.COM./ok",
		"https://evil.com/yasuser",
	} {
		u, err := url.Parse(raw)
		require.NoError(t, err)
		assert.Equal(t, ErrBadDomain, f.CheckStatic(u), raw)
	}

	// Whitelisted domain bypasses keyword blacklist
	u, err := url.Parse("https://kfd.me/banned")
	require.NoError(t, err)
	assert.NoError(t, f.CheckStatic(u))

	// Keyword blacklist blocks path & query
	u, err = url.Parse("https://example.com/a?x=banned")
	require.NoError(t, err)
	assert.Equal(t, ErrBadKeyword, f.CheckStatic(u))

	// Normal URL passes static check without any network call
	u, err = url.Parse("https://nonexistent.invalid/ok")
	require.NoError(t, err)
	assert.NoError(t, f.CheckStatic(u))
}
