package proxy

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestHealthzBypassesProxyAndRateLimit(t *testing.T) {
	upstreamURL, _ := url.Parse("http://127.0.0.1:9")
	srv, err := NewServer(Config{
		Upstream:       upstreamURL,
		RateLimitRPS:   0.001,
		RateLimitBurst: 1,
	})
	if err != nil {
		t.Fatalf("NewServer failed: %v", err)
	}

	for i := 0; i < 5; i++ {
		req := httptest.NewRequest(http.MethodGet, "/healthz", nil)
		req.RemoteAddr = "203.0.113.10:12345"
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)

		if rec.Code != http.StatusOK {
			t.Fatalf("iteration %d: expected 200, got %d", i, rec.Code)
		}
		var body map[string]string
		if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
			t.Fatalf("invalid healthz JSON: %v", err)
		}
		if body["status"] != "ok" {
			t.Fatalf("expected status=ok, got %q", body["status"])
		}
	}
}

func TestSidecarTokenInjectionOverwritesSpoofedHeader(t *testing.T) {
	var seenToken string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seenToken = r.Header.Get(HeaderSidecarToken)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("proxied-ok"))
	}))
	defer upstream.Close()

	upstreamURL, _ := url.Parse(upstream.URL)
	srv, err := NewServer(Config{
		Upstream:     upstreamURL,
		SidecarToken: "trusted-sidecar-secret",
		Transport:    http.DefaultTransport,
	})
	if err != nil {
		t.Fatalf("NewServer failed: %v", err)
	}

	req := httptest.NewRequest(http.MethodGet, "/v1/ocr", nil)
	req.RemoteAddr = "198.51.100.5:4000"
	req.Header.Set(HeaderSidecarToken, "attacker-spoofed-token")
	rec := httptest.NewRecorder()

	srv.ServeHTTP(rec, req)

	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d (%s)", rec.Code, rec.Body.String())
	}
	if seenToken != "trusted-sidecar-secret" {
		t.Fatalf("expected injected sidecar token %q, got %q", "trusted-sidecar-secret", seenToken)
	}
}

func TestPerIPRateLimitingAndRefill(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("ok"))
	}))
	defer upstream.Close()

	now := time.Unix(1700000000, 0)
	upstreamURL, _ := url.Parse(upstream.URL)
	srv, err := NewServer(Config{
		Upstream:       upstreamURL,
		Transport:      http.DefaultTransport,
		RateLimitRPS:   1,
		RateLimitBurst: 2,
		NowFunc:        func() time.Time { return now },
	})
	if err != nil {
		t.Fatalf("NewServer failed: %v", err)
	}

	doReq := func(remoteAddr string) int {
		req := httptest.NewRequest(http.MethodGet, "/api/ping", nil)
		req.RemoteAddr = remoteAddr
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)
		return rec.Code
	}

	// IP A: burst of 2 succeeds, 3rd is rate-limited.
	if code := doReq("198.51.100.1:1000"); code != http.StatusOK {
		t.Fatalf("req 1 expected 200, got %d", code)
	}
	if code := doReq("198.51.100.1:1001"); code != http.StatusOK {
		t.Fatalf("req 2 expected 200, got %d", code)
	}
	if code := doReq("198.51.100.1:1002"); code != http.StatusTooManyRequests {
		t.Fatalf("req 3 expected 429, got %d", code)
	}

	// IP B has an independent bucket and succeeds.
	if code := doReq("198.51.100.2:2000"); code != http.StatusOK {
		t.Fatalf("other IP expected 200, got %d", code)
	}

	// Advance clock by 1s -> IP A refills 1 token and succeeds.
	now = now.Add(1 * time.Second)
	if code := doReq("198.51.100.1:1003"); code != http.StatusOK {
		t.Fatalf("after 1s refill expected 200, got %d", code)
	}
}

func TestBoundedRequestBodyRejectsOversizedPayload(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.ReadAll(r.Body)
		w.WriteHeader(http.StatusOK)
	}))
	defer upstream.Close()

	upstreamURL, _ := url.Parse(upstream.URL)
	srv, err := NewServer(Config{
		Upstream:            upstreamURL,
		Transport:           http.DefaultTransport,
		MaxRequestBodyBytes: 16,
	})
	if err != nil {
		t.Fatalf("NewServer failed: %v", err)
	}

	// Within limit (16 bytes) -> 200
	reqOK := httptest.NewRequest(http.MethodPost, "/upload", bytes.NewReader([]byte("0123456789abcdef")))
	reqOK.RemoteAddr = "203.0.113.5:9000"
	recOK := httptest.NewRecorder()
	srv.ServeHTTP(recOK, reqOK)
	if recOK.Code != http.StatusOK {
		t.Fatalf("expected 200 for 16-byte body, got %d", recOK.Code)
	}

	// Exceeds limit (17 bytes) -> 413
	reqBig := httptest.NewRequest(http.MethodPost, "/upload", bytes.NewReader([]byte("0123456789abcdef!")))
	reqBig.RemoteAddr = "203.0.113.5:9001"
	recBig := httptest.NewRecorder()
	srv.ServeHTTP(recBig, reqBig)
	if recBig.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("expected 413 for 17-byte body, got %d", recBig.Code)
	}
}

func TestBoundedResponseBodyRejectsOversizedUpstream(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(strings.Repeat("x", 64)))
	}))
	defer upstream.Close()

	upstreamURL, _ := url.Parse(upstream.URL)
	srv, err := NewServer(Config{
		Upstream:             upstreamURL,
		Transport:            http.DefaultTransport,
		MaxResponseBodyBytes: 32,
	})
	if err != nil {
		t.Fatalf("NewServer failed: %v", err)
	}

	req := httptest.NewRequest(http.MethodGet, "/large", nil)
	req.RemoteAddr = "203.0.113.9:9000"
	rec := httptest.NewRecorder()
	srv.ServeHTTP(rec, req)

	if rec.Code != http.StatusBadGateway {
		t.Fatalf("expected 502 Bad Gateway when upstream response exceeds limit, got %d", rec.Code)
	}
}
