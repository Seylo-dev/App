package incidentcheck

import (
	"cmp"
	"context"
	"fmt"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/seylo-dev/app/go/internal/systemd"
)

// journalFormat is the output every journal command uses: ISO times with
// microseconds (in UTC: the runner sets TZ=UTC).
var journalFormat = []string{"--no-pager", "-o", "short-iso-precise"}

// journalTime is a time as journalctl's --since and --until take it.
func journalTime(t time.Time) string { return t.UTC().Format("2006-01-02 15:04:05") + " UTC" }

// journalArgs are the window for journalctl; until is rounded up to the
// second so its last second is in.
func (w window) journalArgs() []string {
	until := w.until.Add(time.Second - 1).Truncate(time.Second)
	return []string{"--since", journalTime(w.since), "--until", journalTime(until)}
}

// tail keeps the newest max lines of a stream.
type tail struct {
	max   int
	lines []string
	total int
}

func (t *tail) add(s string) {
	t.total++
	t.lines = append(t.lines, s)
	if len(t.lines) >= 2*t.max {
		t.lines = slices.Clone(t.lines[len(t.lines)-t.max:])
	}
}

func (t *tail) get() []string {
	if len(t.lines) > t.max {
		return t.lines[len(t.lines)-t.max:]
	}
	return t.lines
}

// command runs one command as a body section: the newest keep lines that
// pass filter (nil passes all), and why it failed. It returns how many
// lines passed and the error.
func (c *Checker) command(ctx context.Context, r *result, title string, keep int, filter func(string) bool, name string, args ...string) (int, error) {
	if title == "" {
		title = commandLine(name, args...)
	}
	r.section(title)
	t := tail{max: keep}
	err := c.run(ctx, func(s string) {
		if filter == nil || filter(s) {
			t.add(s)
		}
	}, name, args...)
	for _, l := range t.get() {
		r.line(l)
	}
	if t.total > keep {
		r.line(fmt.Sprintf("(%d older lines left out)", t.total-keep))
	}
	switch {
	case err != nil:
		r.line(errorText(err))
	case t.total == 0:
		r.line("(no output)")
	}
	return t.total, err
}

// journalCheck is a check that reads the journal in the window: the
// newest keep lines of journalctl with args.
func (c *Checker) journalCheck(ctx context.Context, w window, what string, keep int, args ...string) *result {
	if !c.has("journalctl") {
		return missing("journalctl", what)
	}
	r := &result{}
	r.h("%s from %s to %s, the newest %d lines (UTC).", capitalize(what), journalTime(w.since), journalTime(w.until), keep)
	args = append(append(args, w.journalArgs()...), "-n", strconv.Itoa(keep))
	_, _ = c.command(ctx, r, "", keep, nil, "journalctl", append(args, journalFormat...)...)
	return r
}

func capitalize(s string) string {
	if s == "" {
		return s
	}
	return strings.ToUpper(s[:1]) + s[1:]
}

// --- UPTIME ---

func (c *Checker) uptime(ctx context.Context, _ window) *result {
	r := &result{}
	now := c.now().UTC()
	r.h("Now: %s", now.Format("2006-01-02 15:04:05 UTC"))
	found := false
	if boot, err := c.bootTime(); err == nil {
		r.h("Boot time: %s", boot.Format("2006-01-02 15:04:05 UTC"))
		found = true
	} else {
		r.h("Boot time: unknown (/proc/stat has no btime)")
	}
	if up, err := c.uptimeSeconds(); err == nil {
		r.h("Uptime: %s", human(up))
		found = true
	}
	if c.has("journalctl") {
		found = true
		_, _ = c.command(ctx, r, "$ journalctl --list-boots --no-pager  (the newest 10 boots)", 10, nil, "journalctl", "--list-boots", "--no-pager")
	}
	if c.has("last") {
		found = true
		r.section("$ last -x -F reboot shutdown  (the first 20 lines)")
		var lines []string
		err := c.run(ctx, func(s string) {
			if len(lines) < 20 {
				lines = append(lines, s)
			}
		}, "last", "-x", "-F", "reboot", "shutdown")
		for _, l := range lines {
			r.line(l)
		}
		if err != nil {
			r.line(errorText(err))
		}
	}
	if !found {
		return unavailableResult("Neither /proc nor journalctl nor last can be read on this node, so its boots are unknown.")
	}
	return r
}

func (c *Checker) path(p string) string { return filepath.Join(rootOr(c.Root), p) }

func rootOr(root string) string {
	if root == "" {
		return "/"
	}
	return root
}

func (c *Checker) bootTime() (time.Time, error) {
	data, err := os.ReadFile(c.path("/proc/stat"))
	if err != nil {
		return time.Time{}, err
	}
	for line := range strings.SplitSeq(string(data), "\n") {
		if v, ok := strings.CutPrefix(line, "btime "); ok {
			secs, err := strconv.ParseInt(strings.TrimSpace(v), 10, 64)
			if err != nil {
				return time.Time{}, err
			}
			return time.Unix(secs, 0).UTC(), nil
		}
	}
	return time.Time{}, fs.ErrNotExist
}

func (c *Checker) uptimeSeconds() (time.Duration, error) {
	data, err := os.ReadFile(c.path("/proc/uptime"))
	if err != nil {
		return 0, err
	}
	fields := strings.Fields(string(data))
	if len(fields) == 0 {
		return 0, fs.ErrNotExist
	}
	secs, err := strconv.ParseFloat(fields[0], 64)
	if err != nil {
		return 0, err
	}
	return time.Duration(secs) * time.Second, nil
}

// human is a duration as "3d 4h 5m 6s", leaving out leading zero units.
func human(d time.Duration) string {
	d = d.Round(time.Second)
	if d < time.Second {
		return "0s"
	}
	parts := []string{}
	for _, u := range []struct {
		d    time.Duration
		name string
	}{{24 * time.Hour, "d"}, {time.Hour, "h"}, {time.Minute, "m"}, {time.Second, "s"}} {
		if n := d / u.d; n > 0 || len(parts) > 0 {
			parts = append(parts, fmt.Sprintf("%d%s", n, u.name))
			d -= n * u.d
		}
	}
	return strings.Join(parts, " ")
}

// --- PREVIOUS_BOOT ---

// shutdownLine is what the end of a boot that shut down cleanly says.
var shutdownLine = regexp.MustCompile(`(?i)systemd-shutdown|reached target .*(power-?off|reboot|halt|shutdown)|shutting down|journal stopped`)

// shutdownTail is how many of the boot's last lines are searched for it.
const shutdownTail = 15

// cleanShutdown reports whether a boot's last journal lines include the
// messages of a clean shutdown.
func cleanShutdown(lines []string) bool {
	var real []string
	for _, l := range lines {
		if !isJournalMarker(l) && strings.TrimSpace(l) != "" {
			real = append(real, l)
		}
	}
	for _, l := range real[max(len(real)-shutdownTail, 0):] {
		if shutdownLine.MatchString(l) {
			return true
		}
	}
	return false
}

// isJournalMarker: journalctl's own lines ("-- No entries --", "-- Boot
// ... --", "-- Journal begins at ... --").
func isJournalMarker(l string) bool {
	return strings.HasPrefix(l, "-- ") && strings.HasSuffix(strings.TrimSpace(l), "--")
}

func (c *Checker) previousBoot(ctx context.Context, _ window) *result {
	if !c.has("journalctl") {
		return missing("journalctl", "the previous boot's journal")
	}
	none := "The journal has no boot before this one (it started recording at this boot), so how the previous boot ended cannot be read."
	if _, err := os.Stat(c.path("/var/log/journal")); err != nil {
		none = "The journal is kept in memory only (no /var/log/journal: volatile, lost at every reboot), so it has no previous boot and how that boot ended cannot be read."
	}
	args := append([]string{"-b", "-1", "-n", "80"}, journalFormat...)
	var lines []string
	err := c.run(ctx, func(s string) { lines = append(lines, s) }, "journalctl", args...)
	real := 0
	for _, l := range lines {
		if !isJournalMarker(l) && strings.TrimSpace(l) != "" {
			real++
		}
	}
	if real == 0 {
		r := unavailableResult(none)
		if err != nil {
			r.line(errorText(err))
		}
		return r
	}
	r := &result{}
	if cleanShutdown(lines) {
		r.h("Clean shutdown: yes")
	} else {
		r.h("Clean shutdown: no (the previous boot's journal ends without shutdown messages)")
	}
	r.section(commandLine("journalctl", args...))
	for _, l := range lines[max(len(lines)-80, 0):] {
		r.line(l)
	}
	if err != nil {
		r.line(errorText(err))
	}
	return r
}

// --- KERNEL_LOG, OOM ---

// kernelMatch selects kernel messages. Not -k: it implies -b, the current
// boot only, and an incident's kernel messages are often in the one
// before.
const kernelMatch = "_TRANSPORT=kernel"

func (c *Checker) kernelLog(ctx context.Context, w window) *result {
	return c.journalCheck(ctx, w, "kernel messages", 400, kernelMatch)
}

var oomLine = regexp.MustCompile(`(?i)out of memory|oom-kill|oom_reaper|killed process`)
var killedProcess = regexp.MustCompile(`(?i)killed process`)

func (c *Checker) oom(ctx context.Context, w window) *result {
	if !c.has("journalctl") {
		return missing("journalctl", "the kernel's out-of-memory kills")
	}
	r := &result{}
	kills := 0
	args := append(append([]string{kernelMatch}, w.journalArgs()...), journalFormat...)
	n, err := c.command(ctx, r, commandLine("journalctl", args...)+"  (out-of-memory lines only)", 200, func(s string) bool {
		if !oomLine.MatchString(s) {
			return false
		}
		if killedProcess.MatchString(s) {
			kills++
		}
		return true
	}, "journalctl", args...)
	switch {
	case n == 0 && err == nil:
		r.head = []string{"No out-of-memory kills in the window."}
		r.body = nil
	default:
		r.h("Out-of-memory lines in the window: %d; processes killed: %d.", n, kills)
		if err != nil {
			r.h("journalctl stopped early: the counts cover part of the window only.")
		}
	}
	return r
}

// --- LINK, NIC_COUNTERS ---

const noIface = "There is no main interface to read: this node has no default route now, and the recorder has not seen one."

func (c *Checker) link(ctx context.Context, _ window) *result {
	iface := c.iface()
	if iface == "" {
		return unavailableResult(noIface)
	}
	r := &result{}
	r.h("Main interface: %s", iface)
	dir := c.path(filepath.Join("/sys/class/net", iface))
	for _, name := range []string{"operstate", "carrier", "speed", "duplex", "carrier_changes", "carrier_up_count", "carrier_down_count"} {
		v := "unknown"
		if data, err := os.ReadFile(filepath.Join(dir, name)); err == nil {
			v = strings.TrimSpace(string(data))
		}
		r.h("%s: %s", name, v)
	}
	if c.has("ip") {
		_, _ = c.command(ctx, r, "", 100, nil, "ip", "-s", "-s", "link", "show", "dev", iface)
	}
	if c.has("ethtool") {
		_, _ = c.command(ctx, r, "", 100, nil, "ethtool", iface)
	}
	return r
}

func (c *Checker) nicCounters(_ context.Context, _ window) *result {
	iface := c.iface()
	if iface == "" {
		return unavailableResult(noIface)
	}
	dir := c.path(filepath.Join("/sys/class/net", iface, "statistics"))
	entries, err := os.ReadDir(dir)
	if err != nil {
		return unavailableResult(fmt.Sprintf("The counters of %s cannot be read (%s).", iface, dir))
	}
	r := &result{}
	r.h("Counters of %s now (since the interface came up):", iface)
	for _, e := range entries {
		data, err := os.ReadFile(filepath.Join(dir, e.Name()))
		if err != nil {
			continue
		}
		r.line(e.Name() + " " + strings.TrimSpace(string(data)))
	}
	return r
}

// --- SERVICES, SYSTEM_ERRORS, AGENT_LOG ---

func (c *Checker) services(ctx context.Context, w window) *result {
	return c.journalCheck(ctx, w, "Docker, containerd and Wings journal lines", 300, "-u", "docker", "-u", "containerd", "-u", "wings")
}

// sshdLine is a journal line written by sshd. Its text carries user names
// whoever connects chooses, so it never goes to the analysis from the
// error log (LOGINS counts failed logins instead).
var sshdLine = regexp.MustCompile(`^\S+ \S+ sshd(?:-session|-auth)?\[\d+\]: `)

func (c *Checker) systemErrors(ctx context.Context, w window) *result {
	if !c.has("journalctl") {
		return missing("journalctl", "the error log")
	}
	r := &result{}
	r.h("Error-level journal lines from %s to %s, the newest 300 (UTC).", journalTime(w.since), journalTime(w.until))
	sshd := 0
	args := append(append([]string{"-p", "err"}, w.journalArgs()...), journalFormat...)
	_, _ = c.command(ctx, r, "", 300, func(s string) bool {
		if sshdLine.MatchString(s) {
			sshd++
			return false
		}
		return true
	}, "journalctl", args...)
	if sshd > 0 {
		r.h("sshd lines left out: %d (they carry user names anyone who connects chooses; LOGINS counts failed logins).", sshd)
	}
	return r
}

func (c *Checker) agentLog(ctx context.Context, w window) *result {
	if c.Journal == nil {
		return unavailableResult("The agent's journal cannot be read here.")
	}
	ctx, cancel := context.WithTimeout(ctx, CommandTimeout)
	defer cancel()
	entries, err := c.Journal.Journal(ctx, systemd.AgentUnit, systemd.JournalOptions{Since: w.since, Until: w.until, Tail: 400})
	if err != nil {
		return unavailableResult("The agent's journal could not be read: " + err.Error())
	}
	r := &result{}
	r.h("The agent's journal (%s) from %s to %s, the newest 400 lines (UTC).", systemd.AgentUnit, journalTime(w.since), journalTime(w.until))
	if len(entries) == 0 {
		r.line("(no lines in the window)")
	}
	for _, e := range entries[max(len(entries)-400, 0):] {
		r.line(e.Time.UTC().Format("2006-01-02T15:04:05.000Z") + " " + e.Level + " " + e.Message)
	}
	return r
}

// --- LOGINS ---

var (
	acceptedLogin = regexp.MustCompile(`^\S+ \S+ sshd(?:-session)?\[\d+\]: Accepted \S+ for \S+ from \S+ port \d+`)
	sessionOpened = regexp.MustCompile(`^\S+ \S+ sshd(?:-session)?\[\d+\]: pam_unix\(sshd:session\): session opened for user \S+`)
	failedLogin   = regexp.MustCompile(`Failed password|Invalid user|authentication failure`)
)

// maxLogins is how many accepted-login lines LOGINS keeps.
const maxLogins = 100

// loginLine reports whether an sshd journal line is an accepted login or
// an opened session. Lines about failed logins never are: their user
// names are whatever the client sent.
func loginLine(s string) bool {
	return !failedLogin.MatchString(s) && (acceptedLogin.MatchString(s) || sessionOpened.MatchString(s))
}

func (c *Checker) logins(ctx context.Context, w window) *result {
	if !c.has("journalctl") {
		return missing("journalctl", "SSH logins")
	}
	args := append(append([]string{"_COMM=sshd", "_COMM=sshd-session"}, w.journalArgs()...), journalFormat...)
	t := tail{max: maxLogins}
	failed := 0
	err := c.run(ctx, func(s string) {
		switch {
		case failedLogin.MatchString(s):
			failed++
		case loginLine(s):
			t.add(s)
		}
	}, "journalctl", args...)
	r := &result{}
	r.h("%d failed login attempts in the window.", failed)
	if err != nil {
		r.h("journalctl stopped early (%s): the counts cover part of the window only.", err)
	}
	r.h("Accepted SSH logins and opened sessions from %s to %s: %d (UTC).", journalTime(w.since), journalTime(w.until), t.total)
	r.section(commandLine("journalctl", args...) + "  (accepted logins and opened sessions only)")
	for _, l := range t.get() {
		r.line(l)
	}
	if t.total > maxLogins {
		r.line(fmt.Sprintf("(%d older lines left out)", t.total-maxLogins))
	}
	if t.total == 0 {
		r.line("(none)")
	}
	if err != nil {
		r.line(errorText(err))
	}
	return r
}

// --- UPDATES ---

// maxLogRead bounds how much of a log file is read: its newest part.
const maxLogRead = 8 << 20

// readTail reads the last maxLogRead bytes of path, from a line start.
func readTail(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer f.Close()
	info, err := f.Stat()
	if err != nil {
		return "", err
	}
	offset := max(info.Size()-maxLogRead, 0)
	data, err := io.ReadAll(io.NewSectionReader(f, offset, info.Size()-offset))
	if err != nil {
		return "", err
	}
	s := string(data)
	if offset > 0 {
		if i := strings.IndexByte(s, '\n'); i >= 0 {
			s = s[i+1:]
		}
	}
	return s, nil
}

// aptEntries returns the apt history entries (blocks separated by blank
// lines) whose Start-Date is in the window. apt writes local times.
func aptEntries(text string, loc *time.Location, w window) [][]string {
	var out [][]string
	for block := range strings.SplitSeq(strings.ReplaceAll(text, "\r\n", "\n"), "\n\n") {
		lines := strings.Split(strings.TrimSpace(block), "\n")
		if len(lines) == 0 {
			continue
		}
		v, ok := strings.CutPrefix(lines[0], "Start-Date:")
		if !ok {
			continue
		}
		start, err := time.ParseInLocation("2006-01-02 15:04:05", strings.Join(strings.Fields(v), " "), loc)
		if err != nil || start.Before(w.since) || start.After(w.until) {
			continue
		}
		out = append(out, lines)
	}
	return out
}

// unattendedLines returns the unattended-upgrades log lines in the
// window; a line without a time belongs to the line before it.
func unattendedLines(text string, loc *time.Location, w window) []string {
	var out []string
	in := false
	for line := range strings.SplitSeq(text, "\n") {
		if len(line) >= 19 {
			if t, err := time.ParseInLocation("2006-01-02 15:04:05", line[:19], loc); err == nil {
				in = !t.Before(w.since) && !t.After(w.until)
			}
		}
		if in && strings.TrimSpace(line) != "" {
			out = append(out, line)
		}
	}
	return out
}

func (c *Checker) updates(ctx context.Context, w window) *result {
	loc := c.local()
	var history []string
	found := false
	for _, name := range []string{"/var/log/apt/history.log.1", "/var/log/apt/history.log"} {
		text, err := readTail(c.path(name))
		if err != nil {
			continue
		}
		found = true
		for _, e := range aptEntries(text, loc, w) {
			history = append(history, "")
			history = append(history, e...)
		}
	}
	unattended, uErr := readTail(c.path("/var/log/unattended-upgrades/unattended-upgrades.log"))
	if uErr == nil {
		found = true
	}
	if !found {
		return unavailableResult("This node has no apt history (/var/log/apt/history.log): it is not Debian or Ubuntu, or the log was removed.")
	}
	r := &result{}
	entries := 0
	for _, l := range history {
		if strings.HasPrefix(l, "Start-Date:") {
			entries++
		}
	}
	if entries == 0 {
		r.h("No apt runs started in the window (%s to %s; apt writes the node's local time, %s).", journalTime(w.since), journalTime(w.until), loc)
	} else {
		r.h("apt runs started in the window: %d (apt writes the node's local time, %s).", entries, loc)
		r.section("/var/log/apt/history.log")
		for _, l := range history[1:] {
			r.line(l)
		}
	}
	if uErr == nil {
		lines := unattendedLines(unattended, loc, w)
		r.section("/var/log/unattended-upgrades/unattended-upgrades.log  (lines in the window)")
		for _, l := range lines[max(len(lines)-200, 0):] {
			r.line(l)
		}
		if len(lines) == 0 {
			r.line("(none)")
		}
	}
	if c.has("journalctl") {
		args := append(append([]string{"-u", "apt-daily-upgrade", "-u", "unattended-upgrades"}, w.journalArgs()...), "-n", "100")
		_, _ = c.command(ctx, r, "", 100, nil, "journalctl", append(args, journalFormat...)...)
	}
	return r
}

// --- BMC ---

var ipmiDevices = []string{"/dev/ipmi0", "/dev/ipmi/0", "/dev/ipmidev/0"}

func (c *Checker) bmc(ctx context.Context, _ window) *result {
	if !c.has("ipmitool") {
		return missing("ipmitool", "the BMC's event log")
	}
	dev := false
	for _, d := range ipmiDevices {
		if _, err := os.Stat(c.path(d)); err == nil {
			dev = true
			break
		}
	}
	if !dev {
		return unavailableResult("There is no IPMI device (/dev/ipmi0): the machine has no BMC, or the ipmi_si and ipmi_devintf modules are not loaded.")
	}
	r := &result{}
	r.h("The BMC's system event log, the newest 40 entries (times are the BMC's clock).")
	_, _ = c.command(ctx, r, "", 40, nil, "ipmitool", "sel", "elist")
	return r
}

// --- CRASH_DUMPS ---

var crashDirs = []string{"/var/crash", "/sys/fs/pstore", "/var/lib/systemd/pstore"}

// maxCrashFiles bounds the crash dump listing.
const maxCrashFiles = 100

type crashFile struct {
	path  string
	size  int64
	mtime time.Time
}

func (c *Checker) crashDumps(ctx context.Context, _ window) *result {
	var files []crashFile
	present := []string{}
	for _, dir := range crashDirs {
		full := c.path(dir)
		if _, err := os.Stat(full); err != nil {
			continue
		}
		present = append(present, dir)
		_ = filepath.WalkDir(full, func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return nil
			}
			rel, _ := filepath.Rel(full, p)
			if d.IsDir() {
				if strings.Count(rel, string(filepath.Separator)) >= 1 {
					return filepath.SkipDir
				}
				return nil
			}
			info, err := d.Info()
			if err != nil {
				return nil
			}
			files = append(files, crashFile{path: filepath.Join(dir, rel), size: info.Size(), mtime: info.ModTime()})
			return nil
		})
	}
	kdump := c.has("kdump-config")
	if len(present) == 0 && !kdump {
		return unavailableResult("This node has no crash dump folders (/var/crash, pstore) and no kdump.")
	}
	r := &result{}
	slices.SortFunc(files, func(a, b crashFile) int { return cmp.Or(b.mtime.Compare(a.mtime), strings.Compare(a.path, b.path)) })
	r.h("Crash dumps and pstore records in %s: %d files.", strings.Join(present, ", "), len(files))
	if len(files) > 0 {
		r.section("newest first: path, size in bytes, modified (UTC)")
		for _, f := range files[:min(len(files), maxCrashFiles)] {
			r.line(fmt.Sprintf("%s %d %s", f.path, f.size, f.mtime.UTC().Format("2006-01-02 15:04:05")))
		}
		if len(files) > maxCrashFiles {
			r.line(fmt.Sprintf("(%d older files left out)", len(files)-maxCrashFiles))
		}
	}
	if kdump {
		_, _ = c.command(ctx, r, "", 40, nil, "kdump-config", "status")
	}
	return r
}
