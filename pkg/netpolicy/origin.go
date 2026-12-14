package netpolicy

import (
	"context"
	"net"
	"net/netip"
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

type origin struct {
	scheme, host, port string
}

// CanonicalOrigin returns the scheme, host and effective port used by the outbound policy.
func CanonicalOrigin(raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil {
		return "", ErrInvalidConfig
	}
	o, err := parseOrigin(u)
	if err != nil {
		return "", err
	}
	return o.scheme + "://" + net.JoinHostPort(o.host, o.port), nil
}

var dnsLabel = regexp.MustCompile(`^[a-z0-9]([a-z0-9_-]{0,61}[a-z0-9])?$`)

// SameOrigin reports whether endpoint belongs to the supplied scheme, host and port.
func SameOrigin(endpoint *url.URL, boundOrigin string) bool {
	bound, err := url.Parse(boundOrigin)
	if err != nil || (bound.Path != "" && bound.Path != "/") || bound.RawPath != "" || bound.RawQuery != "" || bound.ForceQuery {
		return false
	}
	b, err := parseOrigin(bound)
	a, endpointErr := parseOrigin(endpoint)
	return err == nil && endpointErr == nil && a == b
}

func parseOrigin(u *url.URL) (origin, error) {
	if u == nil || u.Scheme == "" || u.Opaque != "" || u.Fragment != "" || u.RawFragment != "" {
		return origin{}, ErrInvalidConfig
	}
	if u.User != nil {
		return origin{}, ErrDestinationDenied
	}
	scheme := strings.ToLower(u.Scheme)
	port := defaultPort(scheme)
	if port == "" {
		return origin{}, ErrDestinationDenied
	}
	authority := u.Hostname()
	host := strings.ToLower(authority)
	ip, ipErr := netip.ParseAddr(host)
	if ipErr == nil {
		if ip.Is6() {
			authority = "[" + authority + "]"
		}
		host = ip.String()
	} else if !validHostname(host) {
		return origin{}, ErrInvalidConfig
	}
	if rawPort := u.Port(); rawPort != "" {
		number, err := strconv.ParseUint(rawPort, 10, 16)
		if err != nil || number == 0 {
			return origin{}, ErrInvalidConfig
		}
		authority += ":" + rawPort
		port = strconv.FormatUint(number, 10)
	}
	if authority != u.Host {
		return origin{}, ErrInvalidConfig
	}
	if (ipErr == nil && !allowedIP(ip)) || isMetadataHostname(host) {
		return origin{}, ErrDestinationDenied
	}
	return origin{scheme: scheme, host: host, port: port}, nil
}

func defaultPort(scheme string) string {
	switch scheme {
	case "http":
		return "80"
	case "https":
		return "443"
	default:
		return ""
	}
}

func isMetadataHostname(host string) bool {
	switch strings.TrimSuffix(host, ".") {
	case "metadata", "metadata.google.internal", "metadata.goog", "instance-data", "instance-data.ec2.internal":
		return true
	default:
		return false
	}
}

func validHostname(host string) bool {
	name := strings.TrimSuffix(host, ".")
	if len(name) > 253 {
		return false
	}
	for _, label := range strings.Split(name, ".") {
		if !dnsLabel.MatchString(label) {
			return false
		}
	}
	return true
}

var deniedRoutes = [...]netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("100.100.100.200/32"),
	netip.MustParsePrefix("168.63.129.16/32"),
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("192.0.2.0/24"),
	netip.MustParsePrefix("192.88.99.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("198.51.100.0/24"),
	netip.MustParsePrefix("203.0.113.0/24"),
	netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("2001::/23"),
	netip.MustParsePrefix("2001:db8::/32"),
	netip.MustParsePrefix("2002::/16"),
	netip.MustParsePrefix("3fff::/20"),
	netip.MustParsePrefix("fd00:ec2::254/128"),
}

var globalIPv6 = netip.MustParsePrefix("2000::/3")

func allowedIP(ip netip.Addr) bool {
	if ip.Zone() != "" {
		return false
	}
	ip = ip.Unmap()
	if ip.IsLoopback() {
		return true
	}
	if !ip.IsGlobalUnicast() || (ip.Is6() && !ip.IsPrivate() && !globalIPv6.Contains(ip)) {
		return false
	}
	for _, prefix := range deniedRoutes {
		if prefix.Contains(ip) {
			return false
		}
	}
	return true
}

type lookupIP func(context.Context, string, string) ([]netip.Addr, error)
type dialIP func(context.Context, string, string) (net.Conn, error)

func (o origin) dial(ctx context.Context, network string, lookup lookupIP, dial dialIP) (net.Conn, error) {
	ip, err := netip.ParseAddr(o.host)
	addresses := []netip.Addr{ip}
	if err != nil {
		addresses, err = lookup(ctx, "ip", o.host)
		if err != nil || len(addresses) == 0 {
			return nil, ErrNameResolution
		}
	}
	// validate the entire DNS answer before opening any connection.
	for _, address := range addresses {
		if !allowedIP(address) {
			return nil, ErrDestinationDenied
		}
	}
	for _, address := range addresses {
		conn, err := dial(ctx, network, net.JoinHostPort(address.Unmap().String(), o.port))
		if err == nil {
			return conn, nil
		}
		if ctx.Err() != nil {
			break
		}
	}
	return nil, ErrConnection
}

// DatabaseDialer checks all resolved addresses on each connection and dials
// only the configured endpoint, even when the SQL client supplies another.
// A nil list is reserved for the operator's own connection.
func DatabaseDialer(host string, port uint16, allowedHosts *string) (func(context.Context, string, string) (net.Conn, error), error) {
	o, err := parseOrigin(&url.URL{Scheme: "https", Host: net.JoinHostPort(host, strconv.Itoa(int(port)))})
	if err != nil {
		return nil, err
	}
	lookup := lookupIP(net.DefaultResolver.LookupNetIP)
	if allowedHosts != nil {
		lookup, err = o.databaseLookup(*allowedHosts, lookup)
		if err != nil {
			return nil, err
		}
	}
	return func(ctx context.Context, _, _ string) (net.Conn, error) {
		return o.dial(ctx, "tcp", lookup, (&net.Dialer{}).DialContext)
	}, nil
}

// Require an exact DNS name before lookup and a permitted IP for each
// answer. Ports also apply to CIDRs. An empty list permits no connections.
func (o origin) databaseLookup(list string, lookup lookupIP) (lookupIP, error) {
	named := false
	var ranges []netip.Prefix
	for _, entry := range strings.Split(list, ",") {
		host, port, err := net.SplitHostPort(strings.TrimSpace(entry))
		if err != nil || port != o.port {
			continue
		}
		if addr, err := netip.ParseAddr(host); err == nil {
			addr = addr.Unmap()
			ranges = append(ranges, netip.PrefixFrom(addr, addr.BitLen()))
		} else if prefix, err := netip.ParsePrefix(host); err == nil {
			ranges = append(ranges, prefix)
		} else if strings.EqualFold(host, o.host) {
			named = true
		}
	}
	permitted := func(ip netip.Addr) bool {
		ip = ip.Unmap()
		for _, prefix := range ranges {
			if prefix.Contains(ip) && (!ip.IsLoopback() || prefix.IsSingleIP()) {
				return true
			}
		}
		return false
	}
	if ip, err := netip.ParseAddr(o.host); err == nil {
		if !permitted(ip) {
			return nil, ErrDestinationDenied
		}
		return lookup, nil
	}
	if !named || len(ranges) == 0 {
		return nil, ErrDestinationDenied
	}
	return func(ctx context.Context, network, host string) ([]netip.Addr, error) {
		ips, err := lookup(ctx, network, host)
		if err != nil {
			return nil, err
		}
		for _, ip := range ips {
			if !permitted(ip) {
				return nil, ErrDestinationDenied
			}
		}
		return ips, nil
	}, nil
}
