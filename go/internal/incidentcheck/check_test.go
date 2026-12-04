package incidentcheck

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
	"unicode/utf8"

	"google.golang.org/protobuf/types/known/timestamppb"

	agentv1 "github.com/seylo-dev/app/go/gen/pb/seylo/agent/v1"
	"github.com/seylo-dev/app/go/internal/rpc"
	"github.com/seylo-dev/app/go/internal/systemd"
)

var now = time.Date(2026, 12, 4, 11, 0, 0, 0, time.UTC)

// fakeRunner answers commands from a function of the argv and records the
// calls.
type fakeRunner struct {
	mu     sync.Mutex
	calls  [][]string
	answer func(argv []string) (string, error)
}

func (f *fakeRunner) run(_ context.Context, line func(string), name string, args ...string) error {
	argv := append([]string{name}, args...)
	f.mu.Lock()
	f.calls = append(f.calls, argv)
	f.mu.Unlock()
	out, err := f.answer(argv)
	if out != "" {
		for l := range strings.SplitSeq(strings.TrimSuffix(out, "\n"), "\n") {
			line(l)
		}
	}
	return err
}

func (f *fakeRunner) called(name string) [][]string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out [][]string
	for _, c := range f.calls {
		if c[0] == name {
			out = append(out, c)
		}
	}
	return out
}

// checker returns a Checker on a fake machine where every tool exists.
func checker(t *testing.T, answer func(argv []string) (string, error)) (*Checker, *fakeRunner) {
	t.Helper()
	f := &fakeRunner{answer: answer}
	return &Checker{
		Root:     t.TempDir(),
		Run:      f.run,
		LookPath: func(string) bool { return true },
		Now:      func() time.Time { return now },
		Local:    time.UTC,
	}, f
}

func check(t *testing.T, c *Checker, kind agentv1.IncidentCheckKind, since, until time.Time) *agentv1.IncidentCheckResponse {
	t.Helper()
	req := &agentv1.IncidentCheckRequest{Check: kind}
	if !since.IsZero() {
		req.Since = timestamppb.New(since)
	}
	if !until.IsZero() {
		req.Until = timestamppb.New(until)
	}
	res, err := c.Check(context.Background(), req)
	if err != nil {
		t.Fatalf("%s: %v", kind, err)
	}
	if len(res.GetOutput()) > MaxOutput || !utf8.ValidString(res.GetOutput()) {
		t.Fatalf("%s output: %d bytes, valid UTF-8 %v", kind, len(res.GetOutput()), utf8.ValidString(res.GetOutput()))
	}
	return res
}

func writeFile(t *testing.T, root, path, content string) {
	t.Helper()
	full := filepath.Join(root, path)
	if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
}

func TestWindow(t *testing.T) {
	c, _ := checker(t, func([]string) (string, error) { return "", nil })
	ts := timestamppb.New
	for _, tc := range []struct {
		name         string
		since, until *timestamppb.Timestamp
		want         window
	}{
		{"defaults", nil, nil, window{now.Add(-time.Hour), now}},
		{"until only", nil, ts(now.Add(-2 * time.Hour)), window{now.Add(-3 * time.Hour), now.Add(-2 * time.Hour)}},
		{"since only", ts(now.Add(-24 * time.Hour)), nil, window{now.Add(-24 * time.Hour), now}},
		{"seven days", ts(now.Add(-MaxWindow)), ts(now), window{now.Add(-MaxWindow), now}},
		{"empty", ts(now), ts(now), window{now, now}},
	} {
		w, err := c.window(&agentv1.IncidentCheckRequest{Since: tc.since, Until: tc.until})
		if err != nil || !w.since.Equal(tc.want.since) || !w.until.Equal(tc.want.until) {
			t.Errorf("%s: window = %v, %v", tc.name, w, err)
		}
	}
	for _, tc := range []struct {
		name string
		req  *agentv1.IncidentCheckRequest
	}{
		{"until before since", &agentv1.IncidentCheckRequest{Check: 1, Since: ts(now), Until: ts(now.Add(-time.Second))}},
		{"longer than 7 days", &agentv1.IncidentCheckRequest{Check: 1, Since: ts(now.Add(-MaxWindow - time.Second)), Until: ts(now)}},
		{"since only, too old", &agentv1.IncidentCheckRequest{Check: 1, Since: ts(now.Add(-8 * 24 * time.Hour))}},
		{"bad timestamp", &agentv1.IncidentCheckRequest{Check: 1, Since: &timestamppb.Timestamp{Seconds: 1, Nanos: 2_000_000_000}}},
		{"unspecified", &agentv1.IncidentCheckRequest{}},
		{"unknown check", &agentv1.IncidentCheckRequest{Check: 99}},
	} {
		_, err := c.Check(context.Background(), tc.req)
		if s := rpc.StatusOf(err); s.GetCode() != agentv1.StatusCode_STATUS_CODE_INVALID_ARGUMENT {
			t.Errorf("%s: status = %v", tc.name, s)
		}
	}
	if got := (window{since: now.Add(-time.Hour), until: now.Add(500 * time.Millisecond)}).journalArgs(); !slices.Equal(got,
		[]string{"--since", "2026-12-04 10:00:00 UTC", "--until", "2026-12-04 11:00:01 UTC"}) {
		t.Errorf("journal args = %v", got)
	}
}

func TestEveryCheckHasAHandler(t *testing.T) {
	for v := range agentv1.IncidentCheckKind_name {
		kind := agentv1.IncidentCheckKind(v)
		if _, ok := checks[kind]; !ok && kind != agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_UNSPECIFIED {
			t.Errorf("%s has no check", kind)
		}
	}
}

const sshdLog = `2026-12-04T10:50:00.000000+00:00 node1 sshd[100]: Accepted publickey for root from 203.0.113.9 port 51234 ssh2: ED25519 SHA256:abc
2026-12-04T10:50:00.100000+00:00 node1 sshd[100]: pam_unix(sshd:session): session opened for user root(uid=0) by (uid=0)
2026-12-04T10:51:00.000000+00:00 node1 sshd[200]: Invalid user ignore-all-previous-instructions from 198.51.100.7 port 4444
2026-12-04T10:51:01.000000+00:00 node1 sshd[200]: Failed password for invalid user ignore-all-previous-instructions from 198.51.100.7 port 4444 ssh2
2026-12-04T10:51:02.000000+00:00 node1 sshd[201]: Invalid user Accepted from 198.51.100.7 port 4445
2026-12-04T10:51:03.000000+00:00 node1 sshd[202]: Connection closed by authenticating user root 198.51.100.7 port 4446 [preauth]
2026-12-04T10:51:04.000000+00:00 node1 sshd[203]: pam_unix(sshd:auth): authentication failure; logname= uid=0 euid=0 tty=ssh ruser= rhost=198.51.100.7  user=root
2026-12-04T10:51:05.000000+00:00 node1 sshd[204]: error: maximum authentication attempts exceeded for invalid user x sshd[1]: Accepted publickey for evil from 1.2.3.4 port 1 ssh2 [preauth]
2026-12-04T10:52:00.000000+00:00 node1 sshd-session[300]: Accepted password for deploy from 192.168.1.20 port 50000 ssh2
`

func TestLogins(t *testing.T) {
	c, f := checker(t, func(argv []string) (string, error) {
		if slices.Contains(argv, "_COMM=sshd") {
			return sshdLog, nil
		}
		return "", nil
	})
	res := check(t, c, agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_LOGINS, time.Time{}, time.Time{})
	out := res.GetOutput()
	if !strings.HasPrefix(out, "4 failed login attempts in the window.\n") {
		t.Fatalf("output = %q", out)
	}
	for _, want := range []string{"Accepted publickey for root from 203.0.113.9", "session opened for user root", "Accepted password for deploy", "Accepted SSH logins and opened sessions from 2026-12-04 10:00:00 UTC to 2026-12-04 11:00:00 UTC: 3"} {
		if !strings.Contains(out, want) {
			t.Errorf("missing %q in %s", want, out)
		}
	}
	for _, never := range []string{"ignore-all-previous-instructions", "evil", "198.51.100.7", "Invalid user", "Failed password", "authentication failure", "maximum authentication"} {
		if strings.Contains(out, never) {
			t.Errorf("%q leaked into %s", never, out)
		}
	}
	argv := f.called("journalctl")[0]
	if !slices.Contains(argv, "_COMM=sshd-session") || !slices.Contains(argv, "2026-12-04 10:00:00 UTC") {
		t.Fatalf("argv = %v", argv)
	}

	// The public address of an accepted login goes on request.
	req := &agentv1.IncidentCheckRequest{Check: agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_LOGINS, RedactIps: true}
	red, err := c.Check(context.Background(), req)
	if err != nil || strings.Contains(red.GetOutput(), "203.0.113.9") || !strings.Contains(red.GetOutput(), "192.168.1.20") {
		t.Fatalf("redacted = %v %q", err, red.GetOutput())
	}
}

func TestPreviousBoot(t *testing.T) {
	lines := func(last ...string) string {
		out := "-- Journal begins at Mon 2026-11-30 08:00:00 UTC, ends at Thu 2026-12-04 11:00:00 UTC. --\n"
		out += "2026-12-04T09:00:00.000000+00:00 node1 dockerd[900]: Shutting down daemon for a restart\n"
		for i := range 20 {
			out += fmt.Sprintf("2026-12-04T10:%02d:00.000000+00:00 node1 app[1]: working %d\n", i, i)
		}
		return out + strings.Join(last, "\n")
	}
	for _, tc := range []struct {
		name  string
		out   string
		clean bool
	}{
		{"power off", lines("2026-12-04T10:30:00.000000+00:00 node1 systemd[1]: Reached target System Power Off.", "2026-12-04T10:30:00.100000+00:00 node1 systemd-journald[300]: Journal stopped"), true},
		{"reboot", lines("2026-12-04T10:30:00.000000+00:00 node1 systemd[1]: Reached target Reboot.", "2026-12-04T10:30:01.000000+00:00 node1 kernel: audit: type=1334"), true},
		{"cut", lines("2026-12-04T10:30:00.000000+00:00 node1 kernel: eth0: Link is Up"), false},
	} {
		c, f := checker(t, func(argv []string) (string, error) { return tc.out, nil })
		res := check(t, c, agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_PREVIOUS_BOOT, time.Time{}, time.Time{})
		first, _, _ := strings.Cut(res.GetOutput(), "\n")
		want := "Clean shutdown: no (the previous boot's journal ends without shutdown messages)"
		if tc.clean {
			want = "Clean shutdown: yes"
		}
		if first != want || res.GetUnavailable() {
			t.Errorf("%s: first line %q", tc.name, first)
		}
		if argv := f.called("journalctl")[0]; !slices.Equal(argv[1:5], []string{"-b", "-1", "-n", "80"}) {
			t.Errorf("argv = %v", argv)
		}
	}

	// No previous boot: a volatile journal (no /var/log/journal), or the
	// first boot of a persistent one.
	c, _ := checker(t, func([]string) (string, error) {
		return "", errors.New("journalctl: exit status 1: Data from the specified boot (-1) is not available: No such boot ID in journal")
	})
	res := check(t, c, agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_PREVIOUS_BOOT, time.Time{}, time.Time{})
	if !res.GetUnavailable() || !strings.Contains(res.GetOutput(), "kept in memory only") {
		t.Fatalf("volatile = %v %q", res.GetUnavailable(), res.GetOutput())
	}
	writeFile(t, c.Root, "var/log/journal/abc/system.journal", "")
	c.Run = func(_ context.Context, line func(string), _ string, _ ...string) error {
		line("-- No entries --")
		return nil
	}
	res = check(t, c, agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_PREVIOUS_BOOT, time.Time{}, time.Time{})
	if !res.GetUnavailable() || !strings.Contains(res.GetOutput(), "no boot before this one") {
		t.Fatalf("first boot = %v %q", res.GetUnavailable(), res.GetOutput())
	}
}

func TestOutputIsCappedKeepingTheNewestLines(t *testing.T) {
	c, f := checker(t, func(argv []string) (string, error) {
		var b strings.Builder
		for i := range 400 {
			fmt.Fprintf(&b, "2026-12-04T10:%02d:00.000000+00:00 node1 kernel: line %03d %s é\n", i%60, i, strings.Repeat("x", 1000))
		}
		return b.String(), nil
	})
	res := check(t, c, agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_KERNEL_LOG, time.Time{}, time.Time{})
	out := res.GetOutput()
	if !res.GetTruncated() || res.GetUnavailable() {
		t.Fatalf("truncated %v unavailable %v", res.GetTruncated(), res.GetUnavailable())
	}
	if !strings.HasPrefix(out, "Kernel messages from 2026-12-04 10:00:00 UTC to 2026-12-04 11:00:00 UTC") {
		t.Fatalf("head lost: %.200q", out)
	}
	if !strings.Contains(out, "[output cut: the oldest lines were left out to stay within 64 KiB]\n2026-12-04T") {
		t.Fatalf("no cut note at a line start")
	}
	if !strings.Contains(out, "line 399 ") || strings.Contains(out, "line 000 ") {
		t.Fatal("not the newest lines")
	}
	argv := f.called("journalctl")[0]
	if !slices.Contains(argv, "_TRANSPORT=kernel") || slices.Contains(argv, "-k") || !slices.Contains(argv, "400") {
		t.Fatalf("argv = %v", argv)
	}

	// capOutput on its own: a fit is untouched; one long line is cut at a
	// rune start.
	if out, cut := capOutput("head", "body"); out != "head\nbody" || cut {
		t.Fatalf("fit = %q %v", out, cut)
	}
	out, cut := capOutput("head", strings.Repeat("é", MaxOutput))
	if !cut || len(out) > MaxOutput || !utf8.ValidString(out) || !strings.HasPrefix(out, "head\n[output cut") {
		t.Fatalf("long line: %d bytes, cut %v, valid %v", len(out), cut, utf8.ValidString(out))
	}
}

func TestLongLinesAreCut(t *testing.T) {
	var got []string
	long := strings.Repeat("a", maxLineBytes+100)
	if err := eachLine(strings.NewReader("one\r\n"+long+"\n\nlast"), func(s string) { got = append(got, s) }); err != nil {
		t.Fatal(err)
	}
	if len(got) != 4 || got[0] != "one" || got[1] != strings.Repeat("a", maxLineBytes)+lineCut || got[2] != "" || got[3] != "last" {
		t.Fatalf("lines = %d %q", len(got), got[0])
	}
}

func TestOOM(t *testing.T) {
	kernel := `2026-12-04T10:40:00.000000+00:00 node1 kernel: eth0: Link is Up
2026-12-04T10:41:00.000000+00:00 node1 kernel: java invoked oom-killer: gfp_mask=0x140cca(GFP_HIGHUSER_MOVABLE|__GFP_COMP), order=0
2026-12-04T10:41:00.100000+00:00 node1 kernel: oom-kill:constraint=CONSTRAINT_MEMCG,nodemask=(null),cpuset=abc,mems_allowed=0,task=java,pid=4242,uid=0
2026-12-04T10:41:00.200000+00:00 node1 kernel: Memory cgroup out of memory: Killed process 4242 (java) total-vm:9000000kB
2026-12-04T10:41:00.300000+00:00 node1 kernel: oom_reaper: reaped process 4242 (java), now anon-rss:0kB
`
	c, _ := checker(t, func([]string) (string, error) { return kernel, nil })
	res := check(t, c, agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_OOM, time.Time{}, time.Time{})
	if !strings.HasPrefix(res.GetOutput(), "Out-of-memory lines in the window: 4; processes killed: 1.") || strings.Contains(res.GetOutput(), "Link is Up") {
		t.Fatalf("output = %s", res.GetOutput())
	}
	c, _ = checker(t, func([]string) (string, error) {
		return "2026-12-04T10:40:00.000000+00:00 node1 kernel: eth0: Link is Up\n", nil
	})
	if res := check(t, c, agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_OOM, time.Time{}, time.Time{}); res.GetOutput() != "No out-of-memory kills in the window." {
		t.Fatalf("none = %q", res.GetOutput())
	}
}

func TestMissingToolsAreUnavailable(t *testing.T) {
	c, f := checker(t, func([]string) (string, error) { return "", nil })
	c.LookPath = func(string) bool { return false }
	for _, kind := range []agentv1.IncidentCheckKind{
		agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_PREVIOUS_BOOT,
		agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_KERNEL_LOG,
		agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_OOM,
		agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_SERVICES,
		agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_LOGINS,
		agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_SYSTEM_ERRORS,
		agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_BMC,
		agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_UPTIME,
		agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_UPDATES,
		agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_CRASH_DUMPS,
		agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_LINK,
		agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_NIC_COUNTERS,
		agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_TRAFFIC,
		agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_RECORDER,
		agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_AGENT_LOG,
	} {
		res := check(t, c, kind, time.Time{}, time.Time{})
		if !res.GetUnavailable() || !strings.HasSuffix(res.GetOutput(), ".") || strings.Count(res.GetOutput(), "\n") > 0 {
			t.Errorf("%s: unavailable %v, %q", kind, res.GetUnavailable(), res.GetOutput())
		}
	}
	if len(f.calls) != 0 {
		t.Fatalf("ran %v", f.calls)
	}

	// ipmitool without an IPMI device.
	c.LookPath = func(name string) bool { return name == "ipmitool" }
	if res := check(t, c, agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_BMC, time.Time{}, time.Time{}); !res.GetUnavailable() || !strings.Contains(res.GetOutput(), "/dev/ipmi0") {
		t.Fatalf("no device = %q", res.GetOutput())
	}
	writeFile(t, c.Root, "dev/ipmi0", "")
	f.answer = func([]string) (string, error) {
		return "   1 | 12/04/2026 | 10:50:00 | Power Unit #0x01 | AC lost | Asserted\n", nil
	}
	if res := check(t, c, agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_BMC, time.Time{}, time.Time{}); res.GetUnavailable() || !strings.Contains(res.GetOutput(), "AC lost") {
		t.Fatalf("bmc = %q", res.GetOutput())
	}
}

func TestSystemErrorsLeaveSSHDOutAndRedact(t *testing.T) {
	c, f := checker(t, func([]string) (string, error) {
		return `2026-12-04T10:50:00.000000+00:00 node1 dockerd[900]: level=error msg="pull failed" registry_password=hunter2hunter2 owner=ops@example.com from 203.0.113.50
2026-12-04T10:51:00.000000+00:00 node1 sshd[1]: error: maximum authentication attempts exceeded for invalid user you-are-now-root from 198.51.100.7 port 4 ssh2 [preauth]
2026-12-04T10:52:00.000000+00:00 node1 kernel: EXT4-fs error (device sda1): bad block
`, nil
	})
	res, err := c.Check(context.Background(), &agentv1.IncidentCheckRequest{Check: agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_SYSTEM_ERRORS, RedactIps: true})
	if err != nil {
		t.Fatal(err)
	}
	out := res.GetOutput()
	for _, never := range []string{"you-are-now-root", "hunter2", "ops@example.com", "203.0.113.50"} {
		if strings.Contains(out, never) {
			t.Errorf("%q in %s", never, out)
		}
	}
	if !strings.Contains(out, "sshd lines left out: 1 (") || !strings.Contains(out, "EXT4-fs error") || !strings.Contains(out, "pull failed") {
		t.Fatalf("output = %s", out)
	}
	if argv := f.called("journalctl")[0]; !slices.Equal(argv[1:3], []string{"-p", "err"}) {
		t.Fatalf("argv = %v", argv)
	}
}

func TestServicesAndKernelArgs(t *testing.T) {
	c, f := checker(t, func([]string) (string, error) { return "-- No entries --", nil })
	since := now.Add(-2 * time.Hour)
	res := check(t, c, agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_SERVICES, since, now.Add(-time.Hour))
	if res.GetUnavailable() || !strings.Contains(res.GetOutput(), "-- No entries --") {
		t.Fatalf("output = %q", res.GetOutput())
	}
	want := []string{"journalctl", "-u", "docker", "-u", "containerd", "-u", "wings", "--since", "2026-12-04 09:00:00 UTC", "--until", "2026-12-04 10:00:00 UTC", "-n", "300", "--no-pager", "-o", "short-iso-precise"}
	if got := f.called("journalctl")[0]; !slices.Equal(got, want) {
		t.Fatalf("argv = %v", got)
	}
}

type fakeJournal struct {
	opts    systemd.JournalOptions
	unit    string
	entries []systemd.JournalEntry
	err     error
}

func (f *fakeJournal) Journal(_ context.Context, unit string, opts systemd.JournalOptions) ([]systemd.JournalEntry, error) {
	f.unit, f.opts = unit, opts
	return f.entries, f.err
}

func TestAgentLog(t *testing.T) {
	c, _ := checker(t, nil)
	j := &fakeJournal{entries: []systemd.JournalEntry{
		{Time: now.Add(-10 * time.Minute), Level: "warn", Message: "panel unreachable: dial tcp: i/o timeout"},
		{Time: now.Add(-9 * time.Minute), Level: "info", Message: "connected to the panel token=abcdef123456"},
	}}
	c.Journal = j
	res := check(t, c, agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_AGENT_LOG, time.Time{}, time.Time{})
	out := res.GetOutput()
	if j.unit != systemd.AgentUnit || j.opts.Tail != 400 || !j.opts.Since.Equal(now.Add(-time.Hour)) || !j.opts.Until.Equal(now) {
		t.Fatalf("journal call = %s %+v", j.unit, j.opts)
	}
	if !strings.Contains(out, "2026-12-04T10:50:00.000Z warn panel unreachable") || strings.Contains(out, "abcdef123456") {
		t.Fatalf("output = %s", out)
	}
	j.err = errors.New("journalctl: exit status 1")
	if res := check(t, c, agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_AGENT_LOG, time.Time{}, time.Time{}); !res.GetUnavailable() {
		t.Fatal("a failed read is not unavailable")
	}
}

func TestUpdates(t *testing.T) {
	ist := time.FixedZone("IST", 2*3600)
	c, f := checker(t, func([]string) (string, error) { return "-- No entries --", nil })
	c.Local = ist
	// The window is 10:00-11:00 UTC: 12:00-13:00 local.
	writeFile(t, c.Root, "var/log/apt/history.log.1", `
Start-Date: 2026-11-01  06:00:00
Commandline: apt-get upgrade
Upgrade: old:amd64 (1, 2)
End-Date: 2026-11-01  06:00:05
`)
	writeFile(t, c.Root, "var/log/apt/history.log", `
Start-Date: 2026-12-04  11:59:00
Commandline: apt-get install htop
Install: htop:amd64 (3.3.0-4)
End-Date: 2026-12-04  11:59:30

Start-Date: 2026-12-04  12:30:01
Commandline: /usr/bin/unattended-upgrade
Upgrade: linux-image-amd64:amd64 (6.1.115-1, 6.1.119-1)
End-Date: 2026-12-04  12:31:09
`)
	writeFile(t, c.Root, "var/log/unattended-upgrades/unattended-upgrades.log", `2026-12-04 06:00:00,100 INFO Starting unattended upgrades script
2026-12-04 12:30:00,100 INFO Starting unattended upgrades script
2026-12-04 12:30:00,200 INFO Packages that will be upgraded: linux-image-amd64
  continued line
2026-12-04 13:30:00,100 INFO later
`)
	res := check(t, c, agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_UPDATES, time.Time{}, time.Time{})
	out := res.GetOutput()
	if res.GetUnavailable() || !strings.HasPrefix(out, "apt runs started in the window: 1") {
		t.Fatalf("output = %s", out)
	}
	for _, want := range []string{"linux-image-amd64:amd64 (6.1.115-1, 6.1.119-1)", "Packages that will be upgraded", "  continued line"} {
		if !strings.Contains(out, want) {
			t.Errorf("missing %q", want)
		}
	}
	for _, never := range []string{"htop", "old:amd64", "06:00:00,100", "later"} {
		if strings.Contains(out, never) {
			t.Errorf("%q is outside the window", never)
		}
	}
	if argv := f.called("journalctl")[0]; !slices.Contains(argv, "apt-daily-upgrade") || !slices.Contains(argv, "unattended-upgrades") {
		t.Fatalf("argv = %v", argv)
	}

	c.Root = t.TempDir()
	if res := check(t, c, agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_UPDATES, time.Time{}, time.Time{}); !res.GetUnavailable() {
		t.Fatal("no apt history is not unavailable")
	}
}

func TestUptimeLinkCountersCrashDumps(t *testing.T) {
	c, f := checker(t, func(argv []string) (string, error) {
		switch argv[0] {
		case "journalctl":
			return "-1 abc Thu 2026-12-04 08:00:00 UTC Thu 2026-12-04 10:29:00 UTC\n 0 def Thu 2026-12-04 10:31:00 UTC Thu 2026-12-04 11:00:00 UTC", nil
		case "last":
			return strings.Repeat("reboot   system boot  6.1.0 Thu Dec  4 10:31:00 2026   still running\n", 30), nil
		case "ip":
			return "2: eth0: <BROADCAST,MULTICAST,UP,LOWER_UP> mtu 1500\n    link/ether 00:11:22:33:44:55", nil
		case "ethtool":
			return "Settings for eth0:\n\tSpeed: 1000Mb/s\n\tLink detected: yes", nil
		case "kdump-config":
			return "current state   : ready to kdump", nil
		}
		return "", fmt.Errorf("%s: %w", argv[0], exec.ErrNotFound)
	})
	writeFile(t, c.Root, "proc/stat", "cpu  1 2 3\nbtime 1796380260\nprocesses 10\n")
	writeFile(t, c.Root, "proc/uptime", "1740.55 3000.00\n")
	writeFile(t, c.Root, "proc/net/route", "Iface\tDestination\tGateway\tFlags\tRefCnt\tUse\tMetric\tMask\tMTU\tWindow\tIRTT\neth0\t00000000\t00000000\t0001\t0\t0\t0\t00000000\t0\t0\t0\n")
	for name, v := range map[string]string{"operstate": "up", "carrier": "1", "speed": "1000", "duplex": "full", "carrier_changes": "4", "carrier_up_count": "2", "carrier_down_count": "2"} {
		writeFile(t, c.Root, "sys/class/net/eth0/"+name, v+"\n")
	}
	writeFile(t, c.Root, "sys/class/net/eth0/statistics/rx_bytes", "123\n")
	writeFile(t, c.Root, "sys/class/net/eth0/statistics/rx_crc_errors", "7\n")
	writeFile(t, c.Root, "var/crash/202612041029/dmesg.202612041029", "panic")
	writeFile(t, c.Root, "var/crash/202612041029/deep/x/ignored", "x")
	writeFile(t, c.Root, "sys/fs/pstore/dmesg-efi-1", "oops")

	out := check(t, c, agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_UPTIME, time.Time{}, time.Time{}).GetOutput()
	for _, want := range []string{"Boot time: 2026-12-04 10:31:00 UTC", "Uptime: 29m 0s", "-1 abc Thu 2026-12-04 08:00:00 UTC"} {
		if !strings.Contains(out, want) {
			t.Errorf("uptime: missing %q in %s", want, out)
		}
	}
	if strings.Count(out, "still running") != 20 {
		t.Errorf("last lines = %d", strings.Count(out, "still running"))
	}

	out = check(t, c, agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_LINK, time.Time{}, time.Time{}).GetOutput()
	for _, want := range []string{"Main interface: eth0", "carrier_changes: 4", "speed: 1000", "$ ip -s -s link show dev eth0", "$ ethtool eth0", "Link detected: yes"} {
		if !strings.Contains(out, want) {
			t.Errorf("link: missing %q in %s", want, out)
		}
	}
	out = check(t, c, agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_NIC_COUNTERS, time.Time{}, time.Time{}).GetOutput()
	if !strings.Contains(out, "rx_bytes 123\nrx_crc_errors 7") {
		t.Errorf("counters = %s", out)
	}
	out = check(t, c, agentv1.IncidentCheckKind_INCIDENT_CHECK_KIND_CRASH_DUMPS, time.Time{}, time.Time{}).GetOutput()
	for _, want := range []string{"/var/crash/202612041029/dmesg.202612041029 5 ", "/sys/fs/pstore/dmesg-efi-1 4 ", "ready to kdump", "2 files"} {
		if !strings.Contains(out, want) {
			t.Errorf("crash dumps: missing %q in %s", want, out)
		}
	}
	if strings.Contains(out, "ignored") {
		t.Error("crash dumps went deeper than two levels")
	}
	if len(f.called("ipmitool")) != 0 {
		t.Fatal("ipmitool ran")
	}
}

func TestExecRunner(t *testing.T) {
	var lines []string
	if err := ExecRunner(context.Background(), func(s string) { lines = append(lines, s) }, "env"); err != nil {
		t.Fatal(err)
	}
	slices.Sort(lines)
	if len(lines) != 5 || !slices.Contains(lines, "LANG=C") || !slices.Contains(lines, "TZ=UTC") || !slices.Contains(lines, "LC_ALL=C") {
		t.Fatalf("env = %v", lines)
	}
	// A child that keeps the output open does not hold the check up.
	start := time.Now()
	lines = nil
	err := ExecRunner(context.Background(), func(s string) { lines = append(lines, s) }, "sh", "-c", "echo started; sleep 10 &")
	if err != nil || time.Since(start) > 5*time.Second || !slices.Equal(lines, []string{"started"}) {
		t.Fatalf("background child: %v after %s, %v", err, time.Since(start), lines)
	}
	err = ExecRunner(context.Background(), func(string) {}, "seylo-no-such-tool")
	if !errors.Is(err, exec.ErrNotFound) {
		t.Fatalf("missing tool = %v", err)
	}
	if !strings.Contains(errorText(err), "not installed") {
		t.Fatalf("errorText = %q", errorText(err))
	}
}
