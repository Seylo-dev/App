package netwatch

import (
	"encoding/binary"
	"errors"
	"fmt"
	"net/netip"
	"os"
	"path/filepath"
	"testing"
)

// fakeRoot writes files under a temporary root: path -> content.
func fakeRoot(t *testing.T, files map[string]string) string {
	t.Helper()
	root := t.TempDir()
	for path, content := range files {
		full := filepath.Join(root, path)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	return root
}

const routeHeader = "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n"

func TestDefaultRoute(t *testing.T) {
	// The kernel prints a gateway as a native-endian u32 in network order.
	hex := func(a string) string {
		return fmt.Sprintf("%08X", binary.NativeEndian.Uint32(netip.MustParseAddr(a).AsSlice()))
	}
	root := fakeRoot(t, map[string]string{"proc/net/route": routeHeader +
		"eth1\t00000000\t" + hex("192.168.1.10") + "\t0003\t0\t0\t200\t00000000\t0\t0\t0\n" +
		"eth0\t00000000\t" + hex("192.168.1.1") + "\t0003\t0\t0\t100\t00000000\t0\t0\t0\n" +
		"eth0\t0001A8C0\t00000000\t0001\t0\t0\t100\t00FFFFFF\t0\t0\t0\n" +
		"docker0\t000011AC\t00000000\t0001\t0\t0\t0\t0000FFFF\t0\t0\t0\n"})
	r, err := DefaultRoute(root)
	if err != nil {
		t.Fatal(err)
	}
	if r.Interface != "eth0" || r.Gateway != netip.MustParseAddr("192.168.1.1") {
		t.Fatalf("route = %+v", r)
	}

	// A point-to-point default route has no gateway.
	root = fakeRoot(t, map[string]string{"proc/net/route": routeHeader + "ppp0\t00000000\t00000000\t0001\t0\t0\t0\t00000000\t0\t0\t0\n"})
	if r, err := DefaultRoute(root); err != nil || r.Interface != "ppp0" || r.Gateway.IsValid() {
		t.Fatalf("ppp route = %+v, %v", r, err)
	}

	// No default route, or one that is down.
	root = fakeRoot(t, map[string]string{"proc/net/route": routeHeader + "eth0\t00000000\t0101A8C0\t0002\t0\t0\t100\t00000000\t0\t0\t0\n"})
	if _, err := DefaultRoute(root); !errors.Is(err, ErrNoDefaultRoute) {
		t.Fatalf("down route = %v", err)
	}
	if _, err := DefaultRoute(t.TempDir()); err == nil {
		t.Fatal("no /proc/net/route read fine")
	}
}

func TestReadLink(t *testing.T) {
	base := "sys/class/net/eth0/"
	root := fakeRoot(t, map[string]string{
		base + "operstate":             "up\n",
		base + "carrier":               "1\n",
		base + "statistics/rx_bytes":   "1000\n",
		base + "statistics/tx_bytes":   "2000\n",
		base + "statistics/rx_packets": "10\n",
		base + "statistics/tx_packets": "20\n",
		base + "statistics/rx_errors":  "1\n",
		base + "statistics/rx_dropped": "2\n",
		"sys/class/net/eth1/operstate": "down\n",
	})
	st := readLink(root, "eth0")
	if st.carrier != CarrierUp || st.oper != "up" || st.counters == nil || *st.counters != (Counters{1000, 2000, 10, 20, 1, 2}) {
		t.Fatalf("eth0 = %+v %+v", st, st.counters)
	}
	// Down: carrier cannot be read, counters are missing.
	st = readLink(root, "eth1")
	if st.carrier != CarrierDown || st.oper != "down" || st.counters != nil {
		t.Fatalf("eth1 = %+v", st)
	}
	if st := readLink(root, "eth9"); st.carrier != "" || st.counters != nil {
		t.Fatalf("missing = %+v", st)
	}
	if st := readLink(root, "../eth0"); st.carrier != "" {
		t.Fatal("a path in the name was read")
	}
}

func TestValidInterface(t *testing.T) {
	for name, want := range map[string]bool{"eth0": true, "enp3s0f1": true, "br-1a2b3c": true, "vlan.10": true,
		"": false, "-x": false, ".": false, "..": false, "a/b": false, "eth 0": false, "abcdefghijklmnop": false} {
		if ValidInterface(name) != want {
			t.Errorf("ValidInterface(%q) = %v", name, !want)
		}
	}
}
