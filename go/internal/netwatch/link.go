package netwatch

import (
	"bufio"
	"encoding/binary"
	"errors"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
)

// Route flags from linux/route.h.
const (
	rtfUp      = 0x1
	rtfGateway = 0x2
)

// ErrNoDefaultRoute: /proc/net/route has no IPv4 default route.
var ErrNoDefaultRoute = errors.New("no default route")

// ifaceName is what an interface name read from the kernel may look like
// before it becomes a path segment or a command argument.
var ifaceName = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_.-]{0,14}$`)

// ValidInterface reports whether name is safe to use as a sysfs path
// segment and a command argument.
func ValidInterface(name string) bool { return ifaceName.MatchString(name) }

// Route is the IPv4 default route.
type Route struct {
	Interface string
	// Gateway is invalid when the route has none (a point-to-point link).
	Gateway netip.Addr
}

// DefaultRoute reads the IPv4 default route with the lowest metric from
// <root>/proc/net/route. ErrNoDefaultRoute when there is none.
func DefaultRoute(root string) (Route, error) {
	f, err := os.Open(filepath.Join(rootOr(root), "proc", "net", "route"))
	if err != nil {
		return Route{}, err
	}
	defer f.Close()
	best, bestMetric := Route{}, -1
	sc := bufio.NewScanner(f)
	first := true
	for sc.Scan() {
		if first {
			first = false // the header
			continue
		}
		fields := strings.Fields(sc.Text())
		if len(fields) < 8 {
			continue
		}
		dest, err1 := strconv.ParseUint(fields[1], 16, 32)
		gw, err2 := strconv.ParseUint(fields[2], 16, 32)
		flags, err3 := strconv.ParseUint(fields[3], 16, 32)
		metric, err4 := strconv.Atoi(fields[6])
		mask, err5 := strconv.ParseUint(fields[7], 16, 32)
		if err := errors.Join(err1, err2, err3, err4, err5); err != nil {
			continue
		}
		if dest != 0 || mask != 0 || flags&rtfUp == 0 || !ValidInterface(fields[0]) {
			continue
		}
		if bestMetric >= 0 && metric >= bestMetric {
			continue
		}
		r := Route{Interface: fields[0]}
		if flags&rtfGateway != 0 && gw != 0 {
			// The kernel prints the address as a native-endian u32 holding
			// network byte order.
			var b [4]byte
			binary.NativeEndian.PutUint32(b[:], uint32(gw))
			r.Gateway = netip.AddrFrom4(b)
		}
		best, bestMetric = r, metric
	}
	if err := sc.Err(); err != nil {
		return Route{}, err
	}
	if bestMetric < 0 {
		return Route{}, ErrNoDefaultRoute
	}
	return best, nil
}

// linkState is what sysfs says about one interface.
type linkState struct {
	carrier  string
	oper     string
	counters *Counters
}

// readLink reads iface's carrier, operstate and counters under
// <root>/sys/class/net.
func readLink(root, iface string) linkState {
	var st linkState
	if !ValidInterface(iface) {
		return st
	}
	dir := filepath.Join(rootOr(root), "sys", "class", "net", iface)
	if _, err := os.Stat(dir); err != nil {
		return st
	}
	st.oper = readText(filepath.Join(dir, "operstate"))
	// carrier cannot be read (EINVAL) while the interface is down.
	switch readText(filepath.Join(dir, "carrier")) {
	case "1":
		st.carrier = CarrierUp
	default:
		st.carrier = CarrierDown
	}
	stats := filepath.Join(dir, "statistics")
	c := &Counters{}
	for _, f := range []struct {
		name string
		to   *uint64
	}{
		{"rx_bytes", &c.RxBytes}, {"tx_bytes", &c.TxBytes},
		{"rx_packets", &c.RxPackets}, {"tx_packets", &c.TxPackets},
		{"rx_errors", &c.RxErrors}, {"rx_dropped", &c.RxDropped},
	} {
		v, err := strconv.ParseUint(readText(filepath.Join(stats, f.name)), 10, 64)
		if err != nil {
			return st
		}
		*f.to = v
	}
	st.counters = c
	return st
}

func readText(path string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

func rootOr(root string) string {
	if root == "" {
		return "/"
	}
	return root
}
