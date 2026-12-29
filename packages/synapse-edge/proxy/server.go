// Package proxy implements the synapse-edge HTTP reverse proxy and sidecar
// authentication gateway with /healthz, per-IP token-bucket rate limiting,
// X-Synapse-Sidecar-Token injection, and bounded request/response streaming.
package proxy

import (
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/netip"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/synapse/synapse-edge/ssrf"
)

const (
	// HeaderSidecarToken is the authentication header injected for upstream sidecars.
	HeaderSidecarToken = "X-Synapse-Sidecar-Token"
	// HeaderEdgeToken is the caller authentication header for /sidecar/ routes.
	HeaderEdgeToken = "X-Synapse-Edge-Token"

	defaultMaxRequestBodyBytes  int64 = 10 << 20 // 10 MiB
	defaultMaxResponseBodyBytes int64 = 32 << 20 // 32 MiB
	defaultRateLimitRPS               = 20.0
	defaultRateLimitBurst             = 40
	defaultMaxBuckets                 = 10000
)

var (
	// ErrUpstreamRequired is returned when NewServer is called without an upstream URL.
	ErrUpstreamRequired = errors.New("proxy: upstream URL is required")

	// ErrResponseTooLarge is returned when an upstream response exceeds MaxResponseBodyBytes.
	ErrResponseTooLarge = errors.New("proxy: upstream response body exceeds limit")
)

type sidecarAuthorizedKey struct{}

// Config configures the edge proxy server.
type Config struct {
	Upstream             *url.URL
	EdgeToken            string
	SidecarToken         string
	Transport            http.RoundTripper
	RateLimitRPS         float64
	RateLimitBurst       int
	MaxRequestBodyBytes  int64
	MaxResponseBodyBytes int64
	TrustProxyHeaders    bool
	TrustedProxies       []netip.Prefix
	NowFunc              func() time.Time
}

func (c Config) withDefaults() Config {
	if c.Transport == nil {
		c.Transport = ssrf.NewTransport(ssrf.Config{})
	}
	if c.RateLimitRPS <= 0 {
		c.RateLimitRPS = defaultRateLimitRPS
	}
	if c.RateLimitBurst <= 0 {
		c.RateLimitBurst = defaultRateLimitBurst
	}
	if c.MaxRequestBodyBytes <= 0 {
		c.MaxRequestBodyBytes = defaultMaxRequestBodyBytes
	}
	if c.MaxResponseBodyBytes <= 0 {
		c.MaxResponseBodyBytes = defaultMaxResponseBodyBytes
	}
	if c.NowFunc == nil {
		c.NowFunc = time.Now
	}
	return c
}

type bucket struct {
	tokens   float64
	lastSeen time.Time
}

// RateLimiter is a thread-safe per-IP token-bucket rate limiter.
type RateLimiter struct {
	mu      sync.Mutex
	rps     float64
	burst   float64
	maxKeys int
	nowFunc func() time.Time
	buckets map[string]*bucket
}

// NewRateLimiter creates a per-IP token-bucket rate limiter.
func NewRateLimiter(rps float64, burst int, nowFunc func() time.Time) *RateLimiter {
	if nowFunc == nil {
		nowFunc = time.Now
	}
	return &RateLimiter{
		rps:     rps,
		burst:   float64(burst),
		maxKeys: defaultMaxBuckets,
		nowFunc: nowFunc,
		buckets: make(map[string]*bucket),
	}
}

// Allow consumes one token for the given IP and reports whether the request is permitted.
func (rl *RateLimiter) Allow(ip string) bool {
	now := rl.nowFunc()

	rl.mu.Lock()
	defer rl.mu.Unlock()

	b, ok := rl.buckets[ip]
	if !ok {
		if len(rl.buckets) >= rl.maxKeys {
			rl.evictOldestLocked()
		}
		rl.buckets[ip] = &bucket{
			tokens:   rl.burst - 1,
			lastSeen: now,
		}
		return true
	}

	elapsed := now.Sub(b.lastSeen).Seconds()
	if elapsed > 0 {
		b.tokens += elapsed * rl.rps
		if b.tokens > rl.burst {
			b.tokens = rl.burst
		}
	}
	b.lastSeen = now

	if b.tokens < 1 {
		return false
	}
	b.tokens--
	return true
}

func (rl *RateLimiter) evictOldestLocked() {
	var oldestKey string
	var oldestTime time.Time
	first := true
	for k, v := range rl.buckets {
		if first || v.lastSeen.Before(oldestTime) {
			oldestKey = k
			oldestTime = v.lastSeen
			first = false
		}
	}
	if oldestKey != "" {
		delete(rl.buckets, oldestKey)
	}
}

// Server is the synapse-edge HTTP handler.
type Server struct {
	cfg     Config
	limiter *RateLimiter
	proxy   *httputil.ReverseProxy
	mux     *http.ServeMux
}

// NewServer constructs an edge proxy Server.
func NewServer(cfg Config) (*Server, error) {
	if cfg.Upstream == nil {
		return nil, ErrUpstreamRequired
	}
	cfg = cfg.withDefaults()

	limiter := NewRateLimiter(cfg.RateLimitRPS, cfg.RateLimitBurst, cfg.NowFunc)

	rp := httputil.NewSingleHostReverseProxy(cfg.Upstream)
	rp.Transport = cfg.Transport

	origDirector := rp.Director
	rp.Director = func(req *http.Request) {
		origDirector(req)
		req.Header.Del(HeaderSidecarToken)
		req.Header.Del(HeaderEdgeToken)
		if authorized, _ := req.Context().Value(sidecarAuthorizedKey{}).(bool); authorized && cfg.SidecarToken != "" {
			req.Header.Set(HeaderSidecarToken, cfg.SidecarToken)
		}
		req.Host = cfg.Upstream.Host
	}

	rp.ModifyResponse = func(resp *http.Response) error {
		if cfg.MaxResponseBodyBytes <= 0 {
			return nil
		}
		if resp.ContentLength > cfg.MaxResponseBodyBytes {
			_ = resp.Body.Close()
			return ErrResponseTooLarge
		}
		resp.Body = &boundedReadCloser{
			rc:        resp.Body,
			remaining: cfg.MaxResponseBodyBytes,
		}
		return nil
	}

	rp.ErrorHandler = func(w http.ResponseWriter, r *http.Request, err error) {
		var maxBytesErr *http.MaxBytesError
		if errors.As(err, &maxBytesErr) {
			writeJSONError(w, http.StatusRequestEntityTooLarge, "request body too large")
			return
		}
		if errors.Is(err, ErrResponseTooLarge) {
			writeJSONError(w, http.StatusBadGateway, "upstream response too large")
			return
		}
		writeJSONError(w, http.StatusBadGateway, "upstream unavailable")
	}

	s := &Server{
		cfg:     cfg,
		limiter: limiter,
		proxy:   rp,
		mux:     http.NewServeMux(),
	}
	s.mux.HandleFunc("/healthz", s.handleHealthz)
	s.mux.HandleFunc("/sidecar/", s.handleSidecarProxy)
	s.mux.HandleFunc("/", s.handleProxy)
	return s, nil
}

// ServeHTTP dispatches requests to /healthz or the rate-limited reverse proxy.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.mux.ServeHTTP(w, r)
}

func (s *Server) handleHealthz(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		writeJSONError(w, http.StatusMethodNotAllowed, "method not allowed")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodGet {
		_, _ = w.Write([]byte(`{"status":"ok"}`))
	}
}

func (s *Server) handleSidecarProxy(w http.ResponseWriter, r *http.Request) {
	if !s.authorizeEdgeCaller(r) {
		writeJSONError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	ctx := context.WithValue(r.Context(), sidecarAuthorizedKey{}, true)
	s.handleProxy(w, r.WithContext(ctx))
}

func (s *Server) authorizeEdgeCaller(r *http.Request) bool {
	if s.cfg.EdgeToken == "" {
		return false
	}
	provided := strings.TrimSpace(r.Header.Get(HeaderEdgeToken))
	if provided == "" {
		auth := r.Header.Get("Authorization")
		if len(auth) > 7 && strings.EqualFold(auth[:7], "Bearer ") {
			provided = strings.TrimSpace(auth[7:])
		}
	}
	if provided == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(provided), []byte(s.cfg.EdgeToken)) == 1
}

func (s *Server) handleProxy(w http.ResponseWriter, r *http.Request) {
	clientIP := s.extractClientIP(r)
	if !s.limiter.Allow(clientIP) {
		w.Header().Set("Retry-After", "1")
		writeJSONError(w, http.StatusTooManyRequests, "rate limit exceeded")
		return
	}

	if s.cfg.MaxRequestBodyBytes > 0 {
		if r.ContentLength > s.cfg.MaxRequestBodyBytes {
			writeJSONError(w, http.StatusRequestEntityTooLarge, "request body too large")
			return
		}
		if r.Body != nil {
			r.Body = http.MaxBytesReader(w, r.Body, s.cfg.MaxRequestBodyBytes)
		}
	}

	s.proxy.ServeHTTP(w, r)
}

func (s *Server) isTrustedProxy(addr netip.Addr) bool {
	for _, prefix := range s.cfg.TrustedProxies {
		if prefix.Contains(addr) {
			return true
		}
	}
	return false
}

func (s *Server) extractClientIP(r *http.Request) string {
	if s.cfg.TrustProxyHeaders {
		if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
			parts := strings.Split(xff, ",")
			for i := len(parts) - 1; i >= 0; i-- {
				candidate := strings.TrimSpace(parts[i])
				if candidate == "" {
					continue
				}
				addr, err := netip.ParseAddr(candidate)
				if err != nil {
					continue
				}
				addr = addr.Unmap()
				if !s.isTrustedProxy(addr) {
					return addr.String()
				}
			}
		}
		if xri := strings.TrimSpace(r.Header.Get("X-Real-IP")); xri != "" {
			if addr, err := netip.ParseAddr(xri); err == nil {
				return addr.Unmap().String()
			}
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err == nil && host != "" {
		return host
	}
	return r.RemoteAddr
}

type boundedReadCloser struct {
	rc        io.ReadCloser
	remaining int64
}

func (b *boundedReadCloser) Read(p []byte) (int, error) {
	if b.remaining <= 0 {
		var probe [1]byte
		n, err := b.rc.Read(probe[:])
		if n > 0 {
			return 0, ErrResponseTooLarge
		}
		if err != nil {
			return 0, err
		}
		return 0, ErrResponseTooLarge
	}
	if int64(len(p)) > b.remaining {
		p = p[:b.remaining]
	}
	n, err := b.rc.Read(p)
	b.remaining -= int64(n)
	return n, err
}

func (b *boundedReadCloser) Close() error {
	return b.rc.Close()
}

func writeJSONError(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": msg})
}
