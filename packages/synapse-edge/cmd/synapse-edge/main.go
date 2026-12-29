package main

import (
	"context"
	"errors"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"github.com/synapse/synapse-edge/proxy"
	"github.com/synapse/synapse-edge/webhook"
)

// newInternalUpstreamTransport creates an HTTP transport for dialing the
// configured internal upstream (e.g. http://api:3001 on a private/Docker
// network). Outbound untrusted fetches must use ssrf.NewTransport instead.
func newInternalUpstreamTransport() *http.Transport {
	dialer := &net.Dialer{
		Timeout:   10 * time.Second,
		KeepAlive: 30 * time.Second,
	}
	return &http.Transport{
		DialContext:           dialer.DialContext,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          100,
		IdleConnTimeout:       90 * time.Second,
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: 30 * time.Second,
	}
}

func main() {
	addr := envOr("SYNAPSE_EDGE_ADDR", ":8080")
	upstreamRaw := envOr("SYNAPSE_EDGE_UPSTREAM", "https://api.example.com")
	upstreamURL, err := url.Parse(upstreamRaw)
	if err != nil || upstreamURL.Scheme == "" || upstreamURL.Host == "" {
		log.Fatalf("invalid SYNAPSE_EDGE_UPSTREAM %q: %v", upstreamRaw, err)
	}

	proxySrv, err := proxy.NewServer(proxy.Config{
		Upstream:             upstreamURL,
		EdgeToken:            os.Getenv("SYNAPSE_EDGE_TOKEN"),
		SidecarToken:         os.Getenv("SYNAPSE_SIDECAR_TOKEN"),
		Transport:            newInternalUpstreamTransport(),
		RateLimitRPS:         envFloat("SYNAPSE_RATE_LIMIT_RPS", 20),
		RateLimitBurst:       envInt("SYNAPSE_RATE_LIMIT_BURST", 40),
		MaxRequestBodyBytes:  envInt64("SYNAPSE_MAX_REQ_BYTES", 10<<20),
		MaxResponseBodyBytes: envInt64("SYNAPSE_MAX_RESP_BYTES", 32<<20),
		TrustProxyHeaders:    os.Getenv("SYNAPSE_TRUST_PROXY_HEADERS") == "1",
	})
	if err != nil {
		log.Fatalf("failed to initialize proxy server: %v", err)
	}

	rootMux := http.NewServeMux()
	verifier := webhook.NewVerifier(webhook.Config{
		Secret: os.Getenv("SYNAPSE_FEISHU_SECRET"),
	})
	rootMux.Handle("/webhook/feishu", verifier.Middleware(proxySrv))
	rootMux.Handle("/", proxySrv)

	httpServer := &http.Server{
		Addr:              addr,
		Handler:           rootMux,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      60 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	go func() {
		log.Printf("synapse-edge listening on %s -> %s", addr, upstreamURL.String())
		if err := httpServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			log.Fatalf("server error: %v", err)
		}
	}()

	<-ctx.Done()
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := httpServer.Shutdown(shutdownCtx); err != nil {
		log.Printf("graceful shutdown error: %v", err)
	}
}

func envOr(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func envFloat(key string, fallback float64) float64 {
	if v := os.Getenv(key); v != "" {
		if parsed, err := strconv.ParseFloat(v, 64); err == nil {
			return parsed
		}
	}
	return fallback
}

func envInt(key string, fallback int) int {
	if v := os.Getenv(key); v != "" {
		if parsed, err := strconv.Atoi(v); err == nil {
			return parsed
		}
	}
	return fallback
}

func envInt64(key string, fallback int64) int64 {
	if v := os.Getenv(key); v != "" {
		if parsed, err := strconv.ParseInt(v, 10, 64); err == nil {
			return parsed
		}
	}
	return fallback
}
