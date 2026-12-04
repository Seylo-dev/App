// Package netwatch is the agent's connectivity recorder for incidents
// (NodeSettings.connectivity, added in 0.2.27): what the node's network
// looked like while the panel could not see it, written to disk as it
// happens so it is still there to read once the node is back.
//
// Every 10 s the Recorder takes a Sample: the main interface (the default
// route's in /proc/net/route, else the last one seen), its carrier and
// operstate and six counters from sysfs, the default gateway, one ICMP
// echo to the gateway and one to 1.1.1.1 (1 s each, at the same time),
// and whether the agent is connected to the panel right then. Samples go
// to <dir>/samples-YYYY-MM-DD.jsonl (UTC day), kept 3 days. Each minute's
// samples fold into a Minute (counter deltas, probes sent and lost,
// carrier down at any sample, panel connected at the last sample) in
// <dir>/minutes-YYYY-MM-DD.jsonl, kept 14 days. Every append is fsynced,
// so a power cut keeps everything up to the last sample; a torn last line
// is skipped when read and never glued to the next record. Besides
// measurements the samples file holds marks: "start" (recording began),
// "stop" (the agent stopped cleanly) and "off" (the setting turned the
// samples off), so a gap without a "stop" before it reads as a power cut,
// a crash or a hang rather than a clean shutdown.
//
// The two parts follow ConnectivityRecorder.samples and .minutes at
// runtime (SetSettings); both off stops probing. Files stay until they
// age out: pruning runs at start and once a day whatever the setting.
//
// Interfaces used by other packages:
//
//   - Recorder: Run (an agent component), SetSettings, and the reading
//     side for the incident checks: Samples, Minutes (a [since, until]
//     window across day files), Settings, Interface.
//   - Pinger and ICMPPinger: one ICMP echo (a privileged "ip4:icmp" socket,
//     else an unprivileged "udp4" one), also used by ProbeHost.
//   - DefaultRoute: the main interface and gateway from /proc/net/route.
package netwatch
