// Package ssrf provides an SSRF-pinned net.Dialer and http.Transport that
// inspect the resolved IP address at TCP connect time via net.Dialer.Control,
// preventing DNS rebinding and blocking private, loopback, link-local, CG-NAT,
// multicast, and IPv6 ULA/link-local destinations.
package ssrf

import (
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"syscall"
	"time"
)

var (
	// ErrBlockedIP is returned when a connection targets a disallowed IP range.
	ErrBlockedIP = errors.New("ssrf: target IP address is blocked")

	// ErrInvalidAddress is returned when the dial target cannot be parsed.
	ErrInvalidAddress = errors.New("ssrf: invalid target address")

	blockedPrefixes = []netip.Prefix{
		netip.MustParsePrefix("0.0.0.0/8"),       // "This" network / unspecified
		netip.MustParsePrefix("10.0.0.0/8"),      // RFC 1918 private
		netip.MustParsePrefix("100.64.0.0/10"),   // RFC 6598 CG-NAT / shared address space
		netip.MustParsePrefix("127.0.0.0/8"),     // IPv4 loopback
		netip.MustParsePrefix("169.254.0.0/16"),  // IPv4 link-local (cloud metadata)
		netip.MustParsePrefix("172.16.0.0/12"),   // RFC 1918 private
		netip.MustParsePrefix("192.168.0.0/16"),  // RFC 1918 private
		netip.MustParsePrefix("224.0.0.0/4"),     // IPv4 multicast
		netip.MustParsePrefix("240.0.0.0/4"),     // Reserved / broadcast
		netip.MustParsePrefix("::/128"),          // IPv6 unspecified
		netip.MustParsePrefix("::1/128"),         // IPv6 loopback
		netip.MustParsePrefix("fc00::/7"),        // IPv6 Unique Local Address (ULA)
		netip.MustParsePrefix("fe80::/10"),       // IPv6 link-local
		netip.MustParsePrefix("ff00::/8"),        // IPv6 multicast
	}
)

// Config configures the SSRF-pinned dialer and transport.
type Config struct {
	DialTimeout           time.Duration
	KeepAlive             time.Duration
	TLSHandshakeTimeout   time.Duration
	ResponseHeaderTimeout time.Duration
	IdleConnTimeout       time.Duration
	MaxIdleConns          int
}

func (c Config) withDefaults() Config {
	if c.DialTimeout <= 0 {
		c.DialTimeout = 10 * time.Second
	}
	if c.KeepAlive <= 0 {
		c.KeepAlive = 30 * time.Second
	}
	if c.TLSHandshakeTimeout <= 0 {
		c.TLSHandshakeTimeout = 10 * time.Second
	}
	if c.ResponseHeaderTimeout <= 0 {
		c.ResponseHeaderTimeout = 30 * time.Second
	}
	if c.IdleConnTimeout <= 0 {
		c.IdleConnTimeout = 90 * time.Second
	}
	if c.MaxIdleConns <= 0 {
		c.MaxIdleConns = 100
	}
	return c
}

// CheckAddr validates a netip.Addr against all blocked SSRF prefixes.
// IPv4-mapped IPv6 addresses (e.g., ::ffff:127.0.0.1) are unmapped before checking.
func CheckAddr(addr netip.Addr) error {
	if !addr.IsValid() {
		return ErrInvalidAddress
	}
	addr = addr.Unmap()
	for _, prefix := range blockedPrefixes {
		if prefix.Contains(addr) {
			return fmt.Errorf("%w: %s matches %s", ErrBlockedIP, addr.String(), prefix.String())
		}
	}
	if addr.IsLoopback() || addr.IsPrivate() || addr.IsLinkLocalUnicast() || addr.IsLinkLocalMulticast() || addr.IsMulticast() || addr.IsUnspecified() {
		return fmt.Errorf("%w: %s", ErrBlockedIP, addr.String())
	}
	return nil
}

// CheckIP validates a net.IP against all blocked SSRF prefixes.
func CheckIP(ip net.IP) error {
	if ip == nil {
		return ErrInvalidAddress
	}
	addr, ok := netip.AddrFromSlice(ip)
	if !ok {
		return ErrInvalidAddress
	}
	return CheckAddr(addr)
}

// Control is a net.Dialer.Control hook that inspects the resolved IP address
// at TCP connect time, blocking any private, loopback, link-local, CG-NAT,
// multicast, or IPv6 ULA/link-local destination.
func Control(_, address string, _ syscall.RawConn) error {
	host, _, err := net.SplitHostPort(address)
	if err != nil {
		return fmt.Errorf("%w: %v", ErrInvalidAddress, err)
	}
	addr, err := netip.ParseAddr(host)
	if err != nil {
		return fmt.Errorf("%w: %v", ErrInvalidAddress, err)
	}
	return CheckAddr(addr)
}

// NewDialer returns a net.Dialer pinned with the SSRF Control hook.
func NewDialer(cfg Config) *net.Dialer {
	c := cfg.withDefaults()
	return &net.Dialer{
		Timeout:   c.DialTimeout,
		KeepAlive: c.KeepAlive,
		Control:   Control,
	}
}

// NewTransport returns an *http.Transport whose DialContext uses an SSRF-pinned
// net.Dialer.
func NewTransport(cfg Config) *http.Transport {
	c := cfg.withDefaults()
	dialer := NewDialer(c)
	return &http.Transport{
		DialContext:           dialer.DialContext,
		ForceAttemptHTTP2:     true,
		MaxIdleConns:          c.MaxIdleConns,
		IdleConnTimeout:       c.IdleConnTimeout,
		TLSHandshakeTimeout:   c.TLSHandshakeTimeout,
		ResponseHeaderTimeout: c.ResponseHeaderTimeout,
	}
}
