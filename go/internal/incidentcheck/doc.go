// Package incidentcheck is what the panel reads from a node to explain an
// incident (added in 0.2.27, incident.proto): a fixed menu of read-only
// checks (IncidentCheck) and a probe of another machine (ProbeHost). The
// panel and its AI analysis pick checks from the menu; they never send a
// command line.
//
// Every check runs a fixed argv (Runner: os/exec, no shell, PATH, LANG=C,
// LC_ALL=C and TZ=UTC only, 20 s each) or reads fixed files under Root.
// Output is plain text, every line at most 4 KiB, redacted with
// troubleshoot.Redact (secrets and emails always, public addresses when
// the request asks), valid UTF-8, at most 64 KiB: the newest lines stay
// and a line says what was cut (truncated). A check that cannot run here
// (a tool is missing, no data for the window) answers unavailable with
// one sentence why. The window (since, until) defaults to the last hour,
// at most 7 days; checks that read the present ignore it.
//
// Text attackers choose stays out where it is known to appear: LOGINS
// keeps only accepted logins and opened sessions (failed ones are a
// count), SYSTEM_ERRORS leaves sshd's lines out.
//
// Interfaces used by other packages:
//
//   - Checker.Check and Checker.Probe: the IncidentCheck and ProbeHost
//     handlers (agent/wire_incident.go).
//   - Recorder: the reading side of netwatch.Recorder.
//   - Runner, ExecRunner.
package incidentcheck
