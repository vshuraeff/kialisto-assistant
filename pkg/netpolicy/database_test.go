package netpolicy

import (
	"context"
	"net/netip"
	"testing"
)

func TestDatabaseDestinations(t *testing.T) {
	list := "db.example.org:5432, 10.1.0.0/16:5432, [fd00::1]:5432"
	for _, host := range []string{"127.0.0.1", "::1", "::ffff:127.0.0.1", "other.example.org", "10.2.0.1"} {
		if _, err := DatabaseDialer(host, 5432, &list); err != ErrDestinationDenied {
			t.Fatalf("accepted %s", host)
		}
	}
	if _, err := DatabaseDialer("db.example.org", 5433, &list); err != ErrDestinationDenied {
		t.Fatal("wrong port")
	}
	for _, host := range []string{"db.example.org", "10.1.0.1", "fd00::1"} {
		if _, err := DatabaseDialer(host, 5432, &list); err != nil {
			t.Fatal(err)
		}
	}
	all := "0.0.0.0/0:5432"
	if _, err := DatabaseDialer("127.0.0.1", 5432, &all); err != ErrDestinationDenied {
		t.Fatal("a range enabled loopback")
	}
	if _, err := DatabaseDialer("127.0.0.1", 5432, nil); err != nil {
		t.Fatal("restricted operator")
	}
	o := origin{host: "db.example.org", port: "5432"}
	answers := []netip.Addr{netip.MustParseAddr("10.1.1.1"), netip.MustParseAddr("fd00::1")}
	lookup, err := o.databaseLookup(list, func(context.Context, string, string) ([]netip.Addr, error) { return answers, nil })
	if err != nil {
		t.Fatal(err)
	}
	if _, err = lookup(t.Context(), "ip", o.host); err != nil {
		t.Fatal(err)
	}
	answers = append(answers, netip.MustParseAddr("10.2.0.1"))
	if _, err = lookup(t.Context(), "ip", o.host); err != ErrDestinationDenied {
		t.Fatal("mixed DNS answer accepted")
	}
}
