package types

import (
	"bytes"
	"encoding/gob"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestURL(t *testing.T) {
	n := time.Now()
	u := &URL{
		Original: "https://kfd.me",
		Short:    "1B",
		Expire:   &n,
		Password: "pass",
	}

	b := u.Bytes()
	lb := len(b)

	nu := new(URL)
	nu.Decode(b)

	assert.Equal(t, b[lb/2], nu.Bytes()[lb/2])
	assert.Equal(t, nu.Expire.Local(), u.Expire.Local())
	assert.Equal(t, nu.Original, u.Original)
}

func TestDecodeLegacyGobV016(t *testing.T) {
	type legacyV016URL struct {
		Ori    string
		Pass   string
		Short  string
		Hash   string
		Expire *time.Time
	}
	exp := time.Now().Add(time.Hour)
	old := legacyV016URL{
		Ori:    "https://kfd.me/legacy",
		Pass:   "secret",
		Short:  "1C",
		Hash:   "deadbeef",
		Expire: &exp,
	}
	var buf bytes.Buffer
	require.NoError(t, gob.NewEncoder(&buf).Encode(&old))

	u := new(URL)
	require.NoError(t, u.DecodeBytes(buf.Bytes()))
	assert.Equal(t, "https://kfd.me/legacy", u.Original)
	assert.Equal(t, "secret", u.Password)
	assert.Equal(t, "1C", u.Short)
	assert.Equal(t, "deadbeef", u.Hash)
	assert.Equal(t, exp.Unix(), u.Expire.Unix())
}

func BenchmarkURL(b *testing.B) {
	n := time.Now()
	for i := 0; i < b.N; i++ {
		u := &URL{
			Original: "https://kfd.me",
			Short:    "1B",
			Expire:   &n,
			Password: "pass",
		}

		bs := u.Bytes()
		nu := new(URL)
		nu.Decode(bs)
	}
}
