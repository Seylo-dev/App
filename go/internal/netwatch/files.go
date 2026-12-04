package netwatch

import (
	"bufio"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

// File names: <prefix>-YYYY-MM-DD.jsonl by UTC day.
const (
	samplesPrefix = "samples"
	minutesPrefix = "minutes"
	dayLayout     = "2006-01-02"
	fileSuffix    = ".jsonl"
	// maxLine bounds one record when reading; longer lines are skipped.
	maxLine = 64 << 10
)

// Modes of the folder and its files: only root reads them.
const (
	dirMode  = 0o700
	fileMode = 0o600
)

// ensureDir makes dir private to its owner, also when it already existed.
func ensureDir(dir string) error {
	if err := os.MkdirAll(dir, dirMode); err != nil {
		return err
	}
	return os.Chmod(dir, dirMode)
}

// dayLog appends JSON lines to one file per UTC day. One goroutine owns it.
type dayLog struct {
	dir    string
	prefix string
	f      *os.File
	day    string
}

func dayFile(dir, prefix, day string) string {
	return filepath.Join(dir, prefix+"-"+day+fileSuffix)
}

// append writes v as one line to t's day file and syncs it.
func (l *dayLog) append(t time.Time, v any) error {
	line, err := json.Marshal(v)
	if err != nil {
		return err
	}
	day := t.UTC().Format(dayLayout)
	if l.f == nil || l.day != day {
		if err := l.open(day); err != nil {
			return err
		}
	}
	if _, err := l.f.Write(append(line, '\n')); err != nil {
		return err
	}
	return l.f.Sync()
}

// open switches to day's file. A last line cut short by a power cut gets
// its newline first, so the next record is not glued to it.
func (l *dayLog) open(day string) error {
	l.close()
	if err := ensureDir(l.dir); err != nil {
		return err
	}
	path := dayFile(l.dir, l.prefix, day)
	_, statErr := os.Stat(path)
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE|os.O_APPEND, fileMode)
	if err != nil {
		return err
	}
	if err := f.Chmod(fileMode); err != nil {
		f.Close()
		return err
	}
	if info, err := f.Stat(); err == nil && info.Size() > 0 {
		last := make([]byte, 1)
		if _, err := f.ReadAt(last, info.Size()-1); err == nil && last[0] != '\n' {
			if _, err := f.Write([]byte{'\n'}); err != nil {
				f.Close()
				return err
			}
		}
	}
	if os.IsNotExist(statErr) {
		// The new name must survive a power cut too.
		syncDir(l.dir)
	}
	l.f, l.day = f, day
	return nil
}

func (l *dayLog) close() {
	if l.f != nil {
		l.f.Close()
		l.f, l.day = nil, ""
	}
}

func syncDir(dir string) {
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync()
		d.Close()
	}
}

// prune removes prefix's day files whose day is more than keep days
// before now's UTC day. Files it cannot parse the day of stay.
func prune(dir, prefix string, keep int, now time.Time) error {
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	today := now.UTC().Truncate(24 * time.Hour)
	oldest := today.AddDate(0, 0, -keep)
	var errs []error
	for _, e := range entries {
		day, ok := fileDay(e.Name(), prefix)
		if !ok || !day.Before(oldest) {
			continue
		}
		if err := os.Remove(filepath.Join(dir, e.Name())); err != nil && !os.IsNotExist(err) {
			errs = append(errs, err)
		}
	}
	return errors.Join(errs...)
}

// fileDay reads the UTC day out of "<prefix>-YYYY-MM-DD.jsonl".
func fileDay(name, prefix string) (time.Time, bool) {
	rest, ok := strings.CutPrefix(name, prefix+"-")
	if !ok {
		return time.Time{}, false
	}
	rest, ok = strings.CutSuffix(rest, fileSuffix)
	if !ok {
		return time.Time{}, false
	}
	day, err := time.Parse(dayLayout, rest)
	if err != nil {
		return time.Time{}, false
	}
	return day, true
}

// readWindow reads the records of prefix's day files with since <= time
// <= until, oldest first. Lines that do not parse (a torn last line after
// a power cut) are skipped.
func readWindow[T any](dir, prefix string, since, until time.Time, timeOf func(*T) time.Time) ([]T, error) {
	if until.Before(since) {
		return nil, nil
	}
	var out []T
	first := since.UTC().Truncate(24 * time.Hour)
	last := until.UTC().Truncate(24 * time.Hour)
	for day := first; !day.After(last); day = day.AddDate(0, 0, 1) {
		f, err := os.Open(dayFile(dir, prefix, day.Format(dayLayout)))
		if err != nil {
			if os.IsNotExist(err) {
				continue
			}
			return nil, err
		}
		err = eachLine(f, func(line []byte) {
			var v T
			if json.Unmarshal(line, &v) != nil {
				return
			}
			if t := timeOf(&v); t.IsZero() || t.Before(since) || t.After(until) {
				return
			}
			out = append(out, v)
		})
		f.Close()
		if err != nil {
			return nil, fmt.Errorf("reading %s: %w", f.Name(), err)
		}
	}
	// A clock that went back writes out of order; readers want time order.
	slices.SortStableFunc(out, func(a, b T) int { return timeOf(&a).Compare(timeOf(&b)) })
	return out, nil
}

// eachLine calls fn with every line of r up to maxLine bytes; longer ones
// are skipped.
func eachLine(r io.Reader, fn func([]byte)) error {
	br := bufio.NewReaderSize(r, 32<<10)
	var buf []byte
	tooLong := false
	for {
		chunk, err := br.ReadSlice('\n')
		if len(buf)+len(chunk) > maxLine {
			tooLong = true
		} else if !tooLong {
			buf = append(buf, chunk...)
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		if line := bytes.TrimSpace(buf); len(line) > 0 && !tooLong {
			fn(line)
		}
		buf, tooLong = buf[:0], false
		if err != nil {
			if errors.Is(err, io.EOF) {
				return nil
			}
			return err
		}
	}
}
