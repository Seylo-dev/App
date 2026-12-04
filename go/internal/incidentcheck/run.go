package incidentcheck

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"time"
)

// CommandTimeout bounds every command a check runs.
const CommandTimeout = 20 * time.Second

// maxLineBytes bounds one line of output; the rest of a longer line is
// left out.
const maxLineBytes = 4 << 10

// lineCut ends a line that was longer than maxLineBytes.
const lineCut = " [line cut]"

// Runner runs name with args (a fixed argv, never a shell) and calls line
// for each line of its standard output, in order. A command that is not
// installed is an error wrapping exec.ErrNotFound.
type Runner func(ctx context.Context, line func(string), name string, args ...string) error

// ErrTimeout: the command ran longer than CommandTimeout and was killed.
var ErrTimeout = errors.New("timed out")

// defaultPath is the PATH commands get when the agent has none.
const defaultPath = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

// ExecRunner runs commands with os/exec: no shell, an environment of PATH,
// LANG=C, LC_ALL=C and TZ=UTC only (English messages, UTC times, none of
// the agent's own variables), at most CommandTimeout.
func ExecRunner(ctx context.Context, line func(string), name string, args ...string) error {
	ctx, cancel := context.WithTimeout(ctx, CommandTimeout)
	defer cancel()
	path := os.Getenv("PATH")
	if path == "" {
		path = defaultPath
	}
	cmd := exec.CommandContext(ctx, name, args...)
	cmd.Env = []string{"PATH=" + path, "LANG=C", "LC_ALL=C", "TZ=UTC", "SYSTEMD_COLORS=0"}
	// Output goes through a pipe of ours, so Wait gives up on it a second
	// after the process ended even when a child it started still holds it
	// (kdump-config is a script).
	cmd.WaitDelay = time.Second
	stderr := &capped{max: 2 << 10}
	cmd.Stderr = stderr
	pr, pw := io.Pipe()
	cmd.Stdout = pw
	read := make(chan error, 1)
	go func() {
		err := eachLine(pr, line)
		// Unblocks the writer if reading stopped early.
		pr.CloseWithError(io.ErrClosedPipe)
		read <- err
	}()
	err := cmd.Run()
	if errors.Is(err, exec.ErrWaitDelay) {
		// The command itself finished well; a child of it kept the output open.
		err = nil
	}
	pw.Close()
	readErr := <-read
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return fmt.Errorf("%s %w after %s", name, ErrTimeout, CommandTimeout)
	}
	if err != nil {
		if msg := strings.TrimSpace(stderr.String()); msg != "" {
			return fmt.Errorf("%s: %w: %s", name, err, firstLine(msg))
		}
		return fmt.Errorf("%s: %w", name, err)
	}
	return readErr
}

// eachLine calls fn with every line of r, cutting lines longer than
// maxLineBytes.
func eachLine(r io.Reader, fn func(string)) error {
	br := bufio.NewReaderSize(r, 64<<10)
	var buf []byte
	cut := false
	for {
		chunk, err := br.ReadSlice('\n')
		if room := maxLineBytes - len(buf); len(chunk) > room {
			if room > 0 {
				buf = append(buf, chunk[:room]...)
			}
			cut = cut || len(strings.TrimRight(string(chunk[max(room, 0):]), "\r\n")) > 0
		} else {
			buf = append(buf, chunk...)
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		if len(buf) > 0 || err == nil {
			s := strings.TrimRight(string(buf), "\r\n")
			if cut {
				s += lineCut
			}
			fn(s)
		}
		buf, cut = buf[:0], false
		if err != nil {
			if errors.Is(err, io.EOF) {
				return nil
			}
			return err
		}
	}
}

// capped keeps the first max bytes written to it.
type capped struct {
	max int
	b   strings.Builder
}

func (c *capped) Write(p []byte) (int, error) {
	if room := c.max - c.b.Len(); room > 0 {
		c.b.Write(p[:min(len(p), room)])
	}
	return len(p), nil
}

func (c *capped) String() string { return c.b.String() }

func firstLine(s string) string {
	s, _, _ = strings.Cut(s, "\n")
	return s
}

// cutLine bounds one line read from a file like eachLine does.
func cutLine(s string) string {
	if len(s) <= maxLineBytes {
		return s
	}
	return s[:maxLineBytes] + lineCut
}
