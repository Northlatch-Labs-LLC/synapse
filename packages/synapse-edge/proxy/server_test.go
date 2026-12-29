package proxy

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/netip"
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

func TestRootDoesNotInjectSidecarTokenAndStripsSpoofedHeader(t *testing.T) {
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
		EdgeToken:    "edge-caller-secret",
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
	if seenToken != "" {
		t.Fatalf("expected no sidecar token on unauthenticated / route, got %q", seenToken)
	}
}

func TestSidecarRouteRequiresEdgeTokenAndInjectsSidecarToken(t *testing.T) {
	var seenToken string
	var seenEdgeToken string
	var upstreamHits int
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamHits++
		seenToken = r.Header.Get(HeaderSidecarToken)
		seenEdgeToken = r.Header.Get(HeaderEdgeToken)
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("sidecar-ok"))
	}))
	defer upstream.Close()

	upstreamURL, _ := url.Parse(upstream.URL)

	t.Run("fail_closed_when_edge_token_unset", func(t *testing.T) {
		srv, err := NewServer(Config{
			Upstream:     upstreamURL,
			SidecarToken: "trusted-sidecar-secret",
			Transport:    http.DefaultTransport,
		})
		if err != nil {
			t.Fatalf("NewServer failed: %v", err)
		}
		req := httptest.NewRequest(http.MethodGet, "/sidecar/ocr", nil)
		req.Header.Set(HeaderEdgeToken, "anything")
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("expected 401 when EdgeToken unset, got %d", rec.Code)
		}
		if upstreamHits != 0 {
			t.Fatalf("expected 0 upstream hits, got %d", upstreamHits)
		}
	})

	srv, err := NewServer(Config{
		Upstream:     upstreamURL,
		EdgeToken:    "edge-caller-secret",
		SidecarToken: "trusted-sidecar-secret",
		Transport:    http.DefaultTransport,
	})
	if err != nil {
		t.Fatalf("NewServer failed: %v", err)
	}

	t.Run("rejects_missing_or_wrong_edge_token", func(t *testing.T) {
		for _, hdrVal := range []string{"", "wrong-token"} {
			req := httptest.NewRequest(http.MethodGet, "/sidecar/ocr", nil)
			if hdrVal != "" {
				req.Header.Set(HeaderEdgeToken, hdrVal)
			}
			rec := httptest.NewRecorder()
			srv.ServeHTTP(rec, req)
			if rec.Code != http.StatusUnauthorized {
				t.Fatalf("expected 401 for token %q, got %d", hdrVal, rec.Code)
			}
		}
		if upstreamHits != 0 {
			t.Fatalf("expected 0 upstream hits, got %d", upstreamHits)
		}
	})

	t.Run("accepts_edge_token_header_and_overwrites_spoofed_sidecar_token", func(t *testing.T) {
		req := httptest.NewRequest(http.MethodGet, "/sidecar/ocr", nil)
		req.RemoteAddr = "198.51.100.5:4000"
		req.Header.Set(HeaderEdgeToken, "edge-caller-secret")
		req.Header.Set(HeaderSidecarToken, "attacker-spoofed-token")
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d (%s)", rec.Code, rec.Body.String())
		}
		if seenToken != "trusted-sidecar-secret" {
			t.Fatalf("expected injected sidecar token %q, got %q", "trusted-sidecar-secret", seenToken)
		}
		if seenEdgeToken != "" {
			t.Fatalf("expected %s to be stripped before upstream, got %q", HeaderEdgeToken, seenEdgeToken)
		}
	})

	t.Run("accepts_bearer_edge_token", func(t *testing.T) {
		seenToken = ""
		req := httptest.NewRequest(http.MethodGet, "/sidecar/ocr", nil)
		req.RemoteAddr = "198.51.100.5:4000"
		req.Header.Set("Authorization", "Bearer edge-caller-secret")
		rec := httptest.NewRecorder()
		srv.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("expected 200, got %d (%s)", rec.Code, rec.Body.String())
		}
		if seenToken != "trusted-sidecar-secret" {
			t.Fatalf("expected injected sidecar token %q, got %q", "trusted-sidecar-secret", seenToken)
		}
	})
}

func TestExtractClientIPRightmostUntrusted(t *testing.T) {
	upstreamURL, _ := url.Parse("http://127.0.0.1:9")
	srv, err := NewServer(Config{
		Upstream:          upstreamURL,
		TrustProxyHeaders: true,
		TrustedProxies: []netip.Prefix{
			netip.MustParsePrefix("10.0.0.0/8"),
			netip.MustParsePrefix("127.0.0.0/8"),
		},
	})
	if err != nil {
		t.Fatalf("NewServer failed: %v", err)
	}

	req := httptest.NewRequest(http.MethodGet, "/api/ping", nil)
	req.RemoteAddr = "10.0.0.5:1234"
	req.Header.Set("X-Forwarded-For", "1.1.1.1, 198.51.100.42, 10.0.0.2, 127.0.0.1")
	if got := srv.extractClientIP(req); got != "198.51.100.42" {
		t.Fatalf("expected rightmost untrusted IP 198.51.100.42, got %q", got)
	}

	req2 := httptest.NewRequest(http.MethodGet, "/api/ping", nil)
	req2.RemoteAddr = "10.0.0.5:1234"
	req2.Header.Set("X-Forwarded-For", "invalid-ip, 203.0.113.7")
	if got := srv.extractClientIP(req2); got != "203.0.113.7" {
		t.Fatalf("expected 203.0.113.7, got %q", got)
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
