package webhook

import (
	"bytes"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
	"time"
)

func TestVerifyFailClosedAndReplayWindow(t *testing.T) {
	now := time.Unix(1700000000, 0)
	secret := "feishu-signing-secret"
	body := []byte(`{"event":"im.message.receive_v1"}`)

	v := NewVerifier(Config{
		Secret:  secret,
		NowFunc: func() time.Time { return now },
	})

	makeHeaders := func(offsetSec int64, nonce string, sigOverride string) http.Header {
		ts := strconv.FormatInt(now.Unix()+offsetSec, 10)
		sig := Sign(secret, ts, nonce, body)
		if sigOverride != "" {
			sig = sigOverride
		}
		h := http.Header{}
		h.Set(HeaderTimestamp, ts)
		h.Set(HeaderNonce, nonce)
		h.Set(HeaderSignature, sig)
		return h
	}

	t.Run("valid_within_window", func(t *testing.T) {
		if err := v.Verify(makeHeaders(0, "n1", ""), body); err != nil {
			t.Fatalf("expected valid signature, got %v", err)
		}
	})

	t.Run("boundary_minus_300s_allowed", func(t *testing.T) {
		if err := v.Verify(makeHeaders(-300, "n2", ""), body); err != nil {
			t.Fatalf("expected -300s boundary to be allowed, got %v", err)
		}
	})

	t.Run("boundary_plus_300s_allowed", func(t *testing.T) {
		if err := v.Verify(makeHeaders(300, "n3", ""), body); err != nil {
			t.Fatalf("expected +300s boundary to be allowed, got %v", err)
		}
	})

	t.Run("replay_expired_minus_301s_rejected", func(t *testing.T) {
		err := v.Verify(makeHeaders(-301, "n4", ""), body)
		if !errors.Is(err, ErrTimestampOutOfWindow) {
			t.Fatalf("expected ErrTimestampOutOfWindow at -301s, got %v", err)
		}
	})

	t.Run("future_skew_plus_301s_rejected", func(t *testing.T) {
		err := v.Verify(makeHeaders(301, "n5", ""), body)
		if !errors.Is(err, ErrTimestampOutOfWindow) {
			t.Fatalf("expected ErrTimestampOutOfWindow at +301s, got %v", err)
		}
	})

	t.Run("tampered_body_rejected", func(t *testing.T) {
		err := v.Verify(makeHeaders(0, "n6", ""), []byte(`{"event":"tampered"}`))
		if !errors.Is(err, ErrInvalidSignature) {
			t.Fatalf("expected ErrInvalidSignature for tampered body, got %v", err)
		}
	})

	t.Run("bad_signature_rejected", func(t *testing.T) {
		err := v.Verify(makeHeaders(0, "n7", "deadbeef"), body)
		if !errors.Is(err, ErrInvalidSignature) {
			t.Fatalf("expected ErrInvalidSignature for bad signature, got %v", err)
		}
	})

	t.Run("missing_headers_rejected", func(t *testing.T) {
		err := v.Verify(http.Header{}, body)
		if !errors.Is(err, ErrMissingHeader) {
			t.Fatalf("expected ErrMissingHeader, got %v", err)
		}
	})

	t.Run("missing_nonce_rejected", func(t *testing.T) {
		err := v.Verify(makeHeaders(0, "", ""), body)
		if !errors.Is(err, ErrMissingHeader) {
			t.Fatalf("expected ErrMissingHeader for empty nonce, got %v", err)
		}
	})

	t.Run("replayed_nonce_rejected_until_expiry", func(t *testing.T) {
		hdrs := makeHeaders(0, "replay-nonce", "")
		if err := v.Verify(hdrs, body); err != nil {
			t.Fatalf("first verify failed: %v", err)
		}
		if err := v.Verify(hdrs, body); !errors.Is(err, ErrReplayDetected) {
			t.Fatalf("expected ErrReplayDetected on replay, got %v", err)
		}
		// Advance past replay window; reusing a nonce with a fresh timestamp is allowed once expired.
		now = now.Add(DefaultMaxSkew + 1*time.Second)
		if err := v.Verify(makeHeaders(0, "replay-nonce", ""), body); err != nil {
			t.Fatalf("expected expired nonce to be accepted with fresh timestamp, got %v", err)
		}
	})

	t.Run("empty_secret_fails_closed", func(t *testing.T) {
		emptyVerifier := NewVerifier(Config{Secret: ""})
		err := emptyVerifier.Verify(makeHeaders(0, "n8", ""), body)
		if !errors.Is(err, ErrEmptySecret) {
			t.Fatalf("expected ErrEmptySecret (fail-closed), got %v", err)
		}
	})
}

func TestWebhookMiddlewareRestoresBodyAndRejectsReplay(t *testing.T) {
	now := time.Unix(1700000000, 0)
	secret := "feishu-signing-secret"
	payload := []byte(`{"challenge":"abc123"}`)

	v := NewVerifier(Config{
		Secret:  secret,
		NowFunc: func() time.Time { return now },
	})

	var nextCalled bool
	var nextBody string
	handler := v.Middleware(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		nextCalled = true
		b, _ := io.ReadAll(r.Body)
		nextBody = string(b)
		w.WriteHeader(http.StatusOK)
	}))

	// Valid request
	ts := strconv.FormatInt(now.Unix(), 10)
	req := httptest.NewRequest(http.MethodPost, "/webhook/feishu", bytes.NewReader(payload))
	req.Header.Set(HeaderTimestamp, ts)
	req.Header.Set(HeaderNonce, "nonce-1")
	req.Header.Set(HeaderSignature, Sign(secret, ts, "nonce-1", payload))
	rec := httptest.NewRecorder()

	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
	if !nextCalled || nextBody != string(payload) {
		t.Fatalf("expected next handler to receive restored body %q, got %q (called=%v)", payload, nextBody, nextCalled)
	}

	// Expired replay request
	nextCalled = false
	expiredTS := strconv.FormatInt(now.Unix()-301, 10)
	reqExpired := httptest.NewRequest(http.MethodPost, "/webhook/feishu", bytes.NewReader(payload))
	reqExpired.Header.Set(HeaderTimestamp, expiredTS)
	reqExpired.Header.Set(HeaderNonce, "nonce-2")
	reqExpired.Header.Set(HeaderSignature, Sign(secret, expiredTS, "nonce-2", payload))
	recExpired := httptest.NewRecorder()

	handler.ServeHTTP(recExpired, reqExpired)
	if recExpired.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 Unauthorized for expired replay, got %d", recExpired.Code)
	}
	if nextCalled {
		t.Fatal("next handler must not be called on failed verification")
	}
}
