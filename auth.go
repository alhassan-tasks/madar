package main

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

var (
	errNotFound = errors.New("not found")
	errConflict = errors.New("conflict")
	// errAlready means the mark the caller asked for is already stored for that
	// employee and day. The stored row comes back with it.
	errAlready = errors.New("already marked")
)

// newID is a short random id for a row.
func newID() string {
	b := make([]byte, 8)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b)
}

/* ----------------------------- passwords ----------------------------- */

const pbkdf2Iters = 210000

// hashPassword returns "pbkdf2-sha256$iterations$salt$hash".
func hashPassword(pw string) string {
	salt := make([]byte, 16)
	if _, err := rand.Read(salt); err != nil {
		panic(err)
	}
	sum := pbkdf2SHA256([]byte(pw), salt, pbkdf2Iters, 32)
	return fmt.Sprintf("pbkdf2-sha256$%d$%s$%s", pbkdf2Iters,
		base64.RawStdEncoding.EncodeToString(salt),
		base64.RawStdEncoding.EncodeToString(sum))
}

func verifyPassword(pw, encoded string) bool {
	parts := strings.Split(encoded, "$")
	if len(parts) != 4 || parts[0] != "pbkdf2-sha256" {
		return false
	}
	iters, err := strconv.Atoi(parts[1])
	if err != nil || iters < 1000 {
		return false
	}
	salt, err1 := base64.RawStdEncoding.DecodeString(parts[2])
	want, err2 := base64.RawStdEncoding.DecodeString(parts[3])
	if err1 != nil || err2 != nil {
		return false
	}
	got := pbkdf2SHA256([]byte(pw), salt, iters, len(want))
	return subtle.ConstantTimeCompare(got, want) == 1
}

// pbkdf2SHA256 is PBKDF2-HMAC-SHA256 (RFC 8018), kept local so the program
// builds with the Go standard library alone.
func pbkdf2SHA256(password, salt []byte, iter, keyLen int) []byte {
	prf := hmac.New(sha256.New, password)
	hashLen := prf.Size()
	blocks := (keyLen + hashLen - 1) / hashLen
	out := make([]byte, 0, blocks*hashLen)
	buf := make([]byte, 4)
	for block := 1; block <= blocks; block++ {
		prf.Reset()
		prf.Write(salt)
		buf[0] = byte(block >> 24)
		buf[1] = byte(block >> 16)
		buf[2] = byte(block >> 8)
		buf[3] = byte(block)
		prf.Write(buf)
		u := prf.Sum(nil)
		t := make([]byte, len(u))
		copy(t, u)
		for i := 1; i < iter; i++ {
			prf.Reset()
			prf.Write(u)
			u = prf.Sum(u[:0])
			for j := range t {
				t[j] ^= u[j]
			}
		}
		out = append(out, t...)
	}
	return out[:keyLen]
}

/* ----------------------------- sessions ----------------------------- */

const sessionCookie = "madar_session"

const sessionTTL = 60 * 24 * time.Hour

func newToken() string {
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

func tokenHash(tok string) string {
	sum := sha256.Sum256([]byte(tok))
	return hex.EncodeToString(sum[:])
}

/* ----------------------------- throttles ----------------------------- */

type rateLimiter struct {
	mu    sync.Mutex
	hits  map[string][]time.Time
	limit int
	win   time.Duration
}

func newRateLimiter(limit int, win time.Duration) *rateLimiter {
	return &rateLimiter{hits: map[string][]time.Time{}, limit: limit, win: win}
}

func (r *rateLimiter) allow(key string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := time.Now()
	keep := r.hits[key][:0]
	for _, t := range r.hits[key] {
		if now.Sub(t) < r.win {
			keep = append(keep, t)
		}
	}
	r.hits[key] = keep
	return len(keep) < r.limit
}

func (r *rateLimiter) fail(key string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.hits[key] = append(r.hits[key], time.Now())
}

func (r *rateLimiter) clear(key string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	delete(r.hits, key)
}

// sweep drops keys whose hits have all aged out, so a public endpoint that
// keys on a client address cannot grow the map without bound.
func (r *rateLimiter) sweep() {
	r.mu.Lock()
	defer r.mu.Unlock()
	now := time.Now()
	for k, ts := range r.hits {
		keep := ts[:0]
		for _, t := range ts {
			if now.Sub(t) < r.win {
				keep = append(keep, t)
			}
		}
		if len(keep) == 0 {
			delete(r.hits, k)
		} else {
			r.hits[k] = keep
		}
	}
}

// sessionTokenCandidates بيرجّع كل التوكنات اللي ممكن تكون الجلسة: اللي في
// الكوكي الأول وبعده اللي في الهيدر. لو الكوكي كان قديم وميت (الموبايل
// بيفضل شايله ٦٠ يوم) بيفشل في البحث ونكمّل على توكن التطبيق بدل ما نقول
// للزائر «انتهت جلستك» وهو معاه توكن سليم.
func sessionTokenCandidates(r *http.Request, cookieName, headerName string) []string {
	out := make([]string, 0, 2)
	if c, err := r.Cookie(cookieName); err == nil && c.Value != "" {
		out = append(out, c.Value)
	}
	if h := strings.TrimSpace(r.Header.Get(headerName)); h != "" && (len(out) == 0 || h != out[0]) {
		out = append(out, h)
	}
	return out
}

// sessionFromRequest بياخد توكن الجلسة من الكوكي، ولو الكوكي مش موجود (زي
// webview على موبايل بيضيّع الكوكيز) بياخده من هيدر التطبيق. الاتنين نفس التوكن.
func sessionFromRequest(r *http.Request, cookieName, headerName string) string {
	if c, err := r.Cookie(cookieName); err == nil && c.Value != "" {
		return c.Value
	}
	if h := strings.TrimSpace(r.Header.Get(headerName)); h != "" {
		return h
	}
	return ""
}
