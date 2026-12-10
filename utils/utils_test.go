package utils

import (
	"fmt"
	"testing"

	"github.com/stretchr/testify/assert"
)

func TestMD5(t *testing.T) {
	c := MD5("hello")
	r := "5d41402abc4b2a76b9719d911017c592"
	assert.Equal(t, c, r)
}

func TestCalHash(t *testing.T) {
	for _, n := range []int64{0, 1, 61, 62, 65, 99, 123456, 9876543} {
		c := CalHash(n)
		assert.Equal(t, int(n), decode(c))
	}
}

func TestXXHash(t *testing.T) {
	for index := 0; index < 10; index++ {
		h := XXHash(fmt.Sprintf("index:%d", index))
		t.Log(h)
	}
}
