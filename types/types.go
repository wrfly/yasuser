package types

import (
	"bytes"
	"encoding/gob"
	"time"
)

type ShortOptions struct {
	Pass   string
	Custom string
	TTL    time.Duration
}

type URL struct {
	Original string
	Password string
	Short    string
	Hash     string
	Expire   *time.Time
	bs       []byte
}

func (u *URL) Bytes() []byte {
	if u.bs == nil {
		var data bytes.Buffer
		gob.NewEncoder(&data).Encode(u)
		u.bs = data.Bytes()
	}
	return u.bs
}

type legacyGobURL struct {
	Original string
	Ori      string
	Str      string
	Password string
	Pass     string
	Passwd   string
	Short    string
	Hash     string
	Expire   *time.Time
}

func (u *URL) DecodeBytes(byts []byte) error {
	var raw legacyGobURL
	if err := gob.NewDecoder(bytes.NewReader(byts)).Decode(&raw); err != nil {
		return err
	}
	u.Original = raw.Original
	if u.Original == "" {
		u.Original = raw.Ori
	}
	if u.Original == "" {
		u.Original = raw.Str
	}
	u.Password = raw.Password
	if u.Password == "" {
		u.Password = raw.Pass
	}
	if u.Password == "" {
		u.Password = raw.Passwd
	}
	u.Short = raw.Short
	u.Hash = raw.Hash
	u.Expire = raw.Expire
	u.bs = nil
	return nil
}

func (u *URL) Decode(byts []byte) *URL {
	_ = u.DecodeBytes(byts)
	return u
}

func (u *URL) HashSum() []byte {
	return []byte(u.Hash)
}

func (u *URL) ShortURL() []byte {
	return []byte(u.Short)
}

func (u *URL) Expired() bool {
	if u.Expire == nil {
		return false
	}
	if u.Expire.Sub(time.Now()).Nanoseconds() > 0 {
		return false
	}
	return true
}
