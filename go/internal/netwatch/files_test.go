package netwatch

import (
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func readSamples(t *testing.T, dir string, since, until time.Time) []Sample {
	t.Helper()
	out, err := readWindow(dir, samplesPrefix, since, until, func(s *Sample) time.Time { return s.Time })
	if err != nil {
		t.Fatal(err)
	}
	return out
}

func TestDayFilesRotateAtUTCMidnight(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "netwatch")
	l := dayLog{dir: dir, prefix: samplesPrefix}
	defer l.close()
	before := time.Date(2026, 12, 3, 23, 59, 50, 0, time.UTC)
	// A time in another zone still files by its UTC day.
	after := time.Date(2026, 12, 4, 2, 0, 0, 0, time.FixedZone("IST", 2*3600))
	for _, at := range []time.Time{before, after} {
		if err := l.append(at, Sample{Time: at, Interface: "eth0"}); err != nil {
			t.Fatal(err)
		}
	}
	for _, name := range []string{"samples-2026-12-03.jsonl", "samples-2026-12-04.jsonl"} {
		info, err := os.Stat(filepath.Join(dir, name))
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		if info.Mode().Perm() != fileMode {
			t.Errorf("%s mode = %v", name, info.Mode().Perm())
		}
	}
	if info, err := os.Stat(dir); err != nil || info.Mode().Perm() != dirMode {
		t.Fatalf("dir = %v, %v", info, err)
	}
	got := readSamples(t, dir, before.Add(-time.Hour), after.Add(time.Hour))
	if len(got) != 2 || !got[0].Time.Equal(before) || !got[1].Time.Equal(after) {
		t.Fatalf("read = %+v", got)
	}
}

func TestReadWindowAcrossDaysWithTornLine(t *testing.T) {
	dir := t.TempDir()
	l := dayLog{dir: dir, prefix: samplesPrefix}
	day1 := time.Date(2026, 12, 2, 23, 0, 0, 0, time.UTC)
	for i := range 3 {
		at := day1.Add(time.Duration(i) * 30 * time.Minute) // 23:00, 23:30, 00:00
		if err := l.append(at, Sample{Time: at, Mark: MarkStart}); err != nil {
			t.Fatal(err)
		}
	}
	l.close()
	// A power cut tore the last line of the 3rd.
	path := dayFile(dir, samplesPrefix, "2026-12-03")
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	f.WriteString(`{"t":"2026-12-03T00:00:10Z","if":"et`)
	f.Close()
	// The next record after the restart is not glued to it.
	next := time.Date(2026, 12, 3, 0, 5, 0, 0, time.UTC)
	if err := l.append(next, Sample{Time: next, Mark: MarkStart}); err != nil {
		t.Fatal(err)
	}
	l.close()
	data, _ := os.ReadFile(path)
	if !strings.Contains(string(data), "\"if\":\"et\n{") {
		t.Fatalf("file = %q", data)
	}

	got := readSamples(t, dir, day1.Add(20*time.Minute), next)
	var times []string
	for _, s := range got {
		times = append(times, s.Time.Format("15:04"))
	}
	if !slices.Equal(times, []string{"23:30", "00:00", "00:05"}) {
		t.Fatalf("times = %v", times)
	}
	// A day with no file in the middle of the window is fine.
	got = readSamples(t, dir, day1.AddDate(0, 0, -3), next.AddDate(0, 0, 2))
	if len(got) != 4 {
		t.Fatalf("wide window = %d samples", len(got))
	}
	if got := readSamples(t, dir, next, day1); got != nil {
		t.Fatalf("inverted window = %v", got)
	}
}

func TestPruneKeepsRecentDays(t *testing.T) {
	dir := t.TempDir()
	for _, name := range []string{
		"samples-2026-11-29.jsonl", "samples-2026-11-30.jsonl", "samples-2026-12-01.jsonl", "samples-2026-12-04.jsonl",
		"minutes-2026-11-19.jsonl", "minutes-2026-11-20.jsonl",
		"samples-junk.jsonl", "notes.txt",
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("{}\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	now := time.Date(2026, 12, 4, 0, 30, 0, 0, time.UTC)
	if err := prune(dir, samplesPrefix, SampleKeepDays, now); err != nil {
		t.Fatal(err)
	}
	if err := prune(dir, minutesPrefix, MinuteKeepDays, now); err != nil {
		t.Fatal(err)
	}
	entries, _ := os.ReadDir(dir)
	var left []string
	for _, e := range entries {
		left = append(left, e.Name())
	}
	want := []string{"minutes-2026-11-20.jsonl", "notes.txt", "samples-2026-12-01.jsonl", "samples-2026-12-04.jsonl", "samples-junk.jsonl"}
	if !slices.Equal(left, want) {
		t.Fatalf("left = %v, want %v", left, want)
	}
	if err := prune(filepath.Join(dir, "missing"), samplesPrefix, 3, now); err != nil {
		t.Fatalf("missing dir: %v", err)
	}
}

func TestEachLineSkipsOverlongLines(t *testing.T) {
	long := strings.Repeat("x", maxLine+10)
	var got []string
	err := eachLine(strings.NewReader("a\n"+long+"\nb\n\nc"), func(b []byte) { got = append(got, string(b)) })
	if err != nil || !slices.Equal(got, []string{"a", "b", "c"}) {
		t.Fatalf("lines = %v, %v", got, err)
	}
}
