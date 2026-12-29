package ssrf

import (
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestCheckIPBlocksPrivateAndSpecialRanges(t *testing.T) {
	tests := []struct {
		name    string
		ip      string
		blocked bool
	}{
		// Loopback
		{name: "ipv4_loopback", ip: "127.0.0.1", blocked: true},
		{name: "ipv4_loopback_high", ip: "127.255.255.254", blocked: true},
		{name: "ipv6_loopback", ip: "::1", blocked: true},

		// RFC 1918
		{name: "rfc1918_10", ip: "10.0.0.1", blocked: true},
		{name: "rfc1918_172_16", ip: "172.16.0.1", blocked: true},
		{name: "rfc1918_172_31", ip: "172.31.255.254", blocked: true},
		{name: "rfc1918_192_168", ip: "192.168.1.100", blocked: true},

		// Link-local
		{name: "ipv4_link_local_metadata", ip: "169.254.169.254", blocked: true},
		{name: "ipv6_link_local", ip: "fe80::1", blocked: true},

		// CG-NAT
		{name: "cgnat_start", ip: "100.64.0.1", blocked: true},
		{name: "cgnat_end", ip: "100.127.255.254", blocked: true},
		{name: "non_cgnat_100_128", ip: "100.128.0.1", blocked: false},

		// Multicast & unspecified
		{name: "ipv4_multicast", ip: "224.0.0.1", blocked: true},
		{name: "ipv6_multicast", ip: "ff02::1", blocked: true},
		{name: "ipv4_unspecified", ip: "0.0.0.0", blocked: true},
		{name: "ipv6_unspecified", ip: "::", blocked: true},

		// IPv6 ULA
		{name: "ipv6_ula_fc00", ip: "fc00::1", blocked: true},
		{name: "ipv6_ula_fd", ip: "fd12:3456:789a::1", blocked: true},

		// IPv4-mapped IPv6 bypass attempts
		{name: "ipv4_mapped_loopback", ip: "::ffff:127.0.0.1", blocked: true},
		{name: "ipv4_mapped_metadata", ip: "::ffff:169.254.169.254", blocked: true},
		{name: "ipv4_mapped_rfc1918", ip: "::ffff:10.10.10.10", blocked: true},

		// Public IPs (allowed)
		{name: "public_cloudflare_dns", ip: "1.1.1.1", blocked: false},
		{name: "public_google_dns", ip: "8.8.8.8", blocked: false},
		{name: "public_example", ip: "93.184.216.34", blocked: false},
		{name: "public_ipv6", ip: "2606:4700:4700::1111", blocked: false},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			ip := net.ParseIP(tc.ip)
			if ip == nil {
				t.Fatalf("failed to parse test IP %q", tc.ip)
			}
			err := CheckIP(ip)
			if tc.blocked {
				if !errors.Is(err, ErrBlockedIP) {
					t.Fatalf("expected ErrBlockedIP for %s, got %v", tc.ip, err)
				}
			} else if err != nil {
				t.Fatalf("expected %s to be allowed, got %v", tc.ip, err)
			}
		})
	}
}

func TestCheckIPRejectsNil(t *testing.T) {
	if !errors.Is(CheckIP(nil), ErrInvalidAddress) {
		t.Fatalf("expected ErrInvalidAddress for nil IP")
	}
}

func TestTransportBlocksLoopbackAtConnectTime(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Fatal("upstream handler must not be reached when SSRF transport blocks loopback")
	}))
	defer srv.Close()

	client := &http.Client{
		Transport: NewTransport(Config{}),
	}

	_, err := client.Get(srv.URL)
	if err == nil {
		t.Fatal("expected SSRF transport to block loopback httptest server")
	}
	if !errors.Is(err, ErrBlockedIP) && !strings.Contains(err.Error(), ErrBlockedIP.Error()) {
		t.Fatalf("expected ErrBlockedIP, got %v", err)
	}
}

func TestControlBlocksDNSRebindingAtConnectTime(t *testing.T) {
	// Step 1: Initial DNS resolution returns a public IP (allowed).
	if err := Control("tcp4", "93.184.216.34:443", nil); err != nil {
		t.Fatalf("expected public IP to pass Control, got %v", err)
	}

	// Step 2: Rebound DNS resolution returns loopback or metadata IP at connect time (blocked).
	reboundTargets := []string{
		"127.0.0.1:80",
		"169.254.169.254:80",
		"10.0.0.5:8080",
		"100.64.0.1:443",
		"[fc00::1]:443",
		"[fe80::1]:443",
		"[::ffff:127.0.0.1]:80",
	}
	for _, target := range reboundTargets {
		if err := Control("tcp", target, nil); !errors.Is(err, ErrBlockedIP) {
			t.Fatalf("expected Control to block rebound target %s with ErrBlockedIP, got %v", target, err)
		}
	}
}
