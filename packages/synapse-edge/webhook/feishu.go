// Package webhook provides fail-closed Feishu/HMAC webhook signature and
// timestamp replay-window verification.
package webhook

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"
)

const (
	// HeaderTimestamp carries the Unix epoch seconds of the webhook request.
	HeaderTimestamp = "X-Lark-Request-Timestamp"
	// HeaderNonce carries the per-request nonce string.
	HeaderNonce = "X-Lark-Request-Nonce"
	// HeaderSignature carries the hex-encoded HMAC-SHA256 signature.
	HeaderSignature = "X-Lark-Signature"

	// DefaultMaxSkew is the ±300s timestamp replay window.
	DefaultMaxSkew = 300 * time.Second

	defaultMaxWebhookBodyBytes int64 = 1 << 20 // 1 MiB
)

var (
	// ErrEmptySecret is returned when the verifier has no configured secret (fail-closed).
	ErrEmptySecret = errors.New("webhook: signing secret is not configured")
	// ErrMissingHeader is returned when required signature headers are absent.
	ErrMissingHeader = errors.New("webhook: missing required signature header")
	// ErrInvalidTimestamp is returned when the timestamp header is not a valid integer.
	ErrInvalidTimestamp = errors.New("webhook: invalid timestamp header")
	// ErrTimestampOutOfWindow is returned when the timestamp is outside ±300s.
	ErrTimestampOutOfWindow = errors.New("webhook: timestamp outside replay window")
	// ErrInvalidSignature is returned when the HMAC signature does not match.
	ErrInvalidSignature = errors.New("webhook: invalid signature")
)

// Config configures the Feishu webhook verifier.
type Config struct {
	Secret       string
	MaxSkew      time.Duration
	MaxBodyBytes int64
	NowFunc      func() time.Time
}

// Verifier verifies Feishu/HMAC webhook signatures and timestamp replay windows.
type Verifier struct {
	secret       string
	maxSkew      time.Duration
	maxBodyBytes int64
	nowFunc      func() time.Time
}

// NewVerifier constructs a fail-closed Feishu webhook Verifier.
func NewVerifier(cfg Config) *Verifier {
	maxSkew := cfg.MaxSkew
	if maxSkew <= 0 {
		maxSkew = DefaultMaxSkew
	}
	maxBody := cfg.MaxBodyBytes
	if maxBody <= 0 {
		maxBody = defaultMaxWebhookBodyBytes
	}
	nowFunc := cfg.NowFunc
	if nowFunc == nil {
		nowFunc = time.Now
	}
	return &Verifier{
		secret:       cfg.Secret,
		maxSkew:      maxSkew,
		maxBodyBytes: maxBody,
		nowFunc:      nowFunc,
	}
}

// Sign computes the hex-encoded HMAC-SHA256 signature for a Feishu webhook payload.
func Sign(secret, timestamp, nonce string, body []byte) string {
	mac := hmac.New(sha256.New, []byte(secret))
	mac.Write([]byte(timestamp))
	mac.Write([]byte("\n"))
	mac.Write([]byte(nonce))
	mac.Write([]byte("\n"))
	mac.Write(body)
	return hex.EncodeToString(mac.Sum(nil))
}

// Verify checks the webhook headers and body in fail-closed fashion.
func (v *Verifier) Verify(headers http.Header, body []byte) error {
	if v == nil || v.secret == "" {
		return ErrEmptySecret
	}

	tsStr := strings.TrimSpace(headers.Get(HeaderTimestamp))
	sigHex := strings.TrimSpace(headers.Get(HeaderSignature))
	if tsStr == "" || sigHex == "" {
		return ErrMissingHeader
	}
	nonce := headers.Get(HeaderNonce)

	ts, err := strconv.ParseInt(tsStr, 10, 64)
	if err != nil {
		return ErrInvalidTimestamp
	}

	now := v.nowFunc().Unix()
	skew := now - ts
	if skew < 0 {
		skew = -skew
	}
	if skew > int64(v.maxSkew.Seconds()) {
		return ErrTimestampOutOfWindow
	}

	providedMAC, err := hex.DecodeString(sigHex)
	if err != nil {
		return ErrInvalidSignature
	}

	mac := hmac.New(sha256.New, []byte(v.secret))
	mac.Write([]byte(tsStr))
	mac.Write([]byte("\n"))
	mac.Write([]byte(nonce))
	mac.Write([]byte("\n"))
	mac.Write(body)
	expectedMAC := mac.Sum(nil)

	if !hmac.Equal(providedMAC, expectedMAC) {
		return ErrInvalidSignature
	}
	return nil
}

// Middleware returns an http.Handler that enforces fail-closed webhook verification
// before passing the request (with restored body) to next.
func (v *Verifier) Middleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if v == nil || v.secret == "" {
			http.Error(w, `{"error":"webhook verifier misconfigured"}`, http.StatusUnauthorized)
			return
		}

		limited := http.MaxBytesReader(w, r.Body, v.maxBodyBytes)
		body, err := io.ReadAll(limited)
		if err != nil {
			var maxErr *http.MaxBytesError
			if errors.As(err, &maxErr) {
				http.Error(w, `{"error":"webhook body too large"}`, http.StatusRequestEntityTooLarge)
				return
			}
			http.Error(w, `{"error":"failed to read request body"}`, http.StatusBadRequest)
			return
		}

		if err := v.Verify(r.Header, body); err != nil {
			http.Error(w, `{"error":"unauthorized webhook"}`, http.StatusUnauthorized)
			return
		}

		r.Body = io.NopCloser(bytes.NewReader(body))
		next.ServeHTTP(w, r)
	})
}
