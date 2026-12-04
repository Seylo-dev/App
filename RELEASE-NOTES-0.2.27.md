# Seylo 0.2.27

Update from Settings > Updates: the panel updates first, then each node. Nothing to run on the servers. New installs: `curl -fsSL https://install.seylo.dev | sudo sh`.

What's new in full: https://docs.seylo.dev/self-hosting/whats-new-in-0-2-27

## New

- **Incidents.** When a node stops answering, restarts or loses its agent, the panel opens an incident, looks at the node from outside while it is down, and once it is back works out why with the AI assistant's key. Off until you turn it on in Settings > Incidents; the Incidents page then shows in the sidebar with a badge while one is ongoing.
  - Event-driven: nothing runs while every node answers. A node away for 60 s (adjustable) opens an incident; a shorter blip opens none, and so does a panel that lost its own network (it checks again every minute). Nodes that drop within the same few minutes share one incident.
  - While a node is down, a first look every 15 min: the panel's own connects to SSH and HTTPS, up to three other nodes ping it and read its ARP or NDP state (a node on the same network that gets no ARP answer means the machine, its link or the provider's port), and public BGP visibility of its prefix from RIPEstat. It reads the result in one line: routing problem, agent down while the machine answers, or nothing answering.
  - Once every node is back, the node's own checks run (uptime and the previous boot, kernel log, link state, NIC counters, per-minute traffic, the connectivity recorder, OOM kills, services, logins, updates, BMC events, crash dumps, system errors, agent log), and the model reads them through fixed read-only checks: it never gets a shell. You get a cause, a confidence, a timeline, what was not related, what to do, and a ticket draft for the provider when the provider is at fault. Every finding links to the check's raw output.
  - Restarts you started (Reboot, Docker or Seylo updates) open no incident.
  - Each watched node keeps a connectivity recorder: every 10 s it checks the gateway, the internet and the panel and writes it to disk, so the analysis can tell "the machine ran, the network was gone" from "the machine was off". Per-minute traffic is kept 14 days, samples 3 days.
  - Uses the AI assistant's key and monthly budget, Opus by default (Sonnet to save), with a cap per incident ($2 by default). Without AI the incident still records the first looks and the checks. Secrets and emails are redacted; you can also hide public IP addresses from the model.
  - Notifications: Incident opened, Incident analyzed, and optionally Incident still ongoing every 15 min, through your notification rules and push.
  - API and MCP: `incidents.list`, `incidents.get`, `incidents.status`, `incidents.reanalyze`, `incidents.close`, `incidents.settings`, `incidents.updateSettings`.

## After the update

- Nothing to run by hand: the panel migrates its database on start.
- The node checks, the recorder and probing from other nodes need each node's agent 0.2.27 (it advertises `node.incident-checks.v1` and `node.probe-host.v1`). An older node still gets incidents and the panel's own look from outside; its checks say the agent needs an update, and Settings > Incidents lists which nodes to update.
- Incidents are off by default. Turn them on in Settings > Incidents.
