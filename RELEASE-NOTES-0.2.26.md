# Seylo 0.2.26

Update from Settings > Updates: the panel updates first, then each node. Nothing to run on the servers. New installs: `curl -fsSL https://install.seylo.dev | sudo sh`.

What's new in full: https://docs.seylo.dev/self-hosting/whats-new-in-0-2-26

## New

- **Catch-all domain.** A domain whose host is `*` takes every host that reaches the service's node and no other domain there routes, with the domain's port, path, access rules and redirect to HTTPS. Use it for custom hostnames a proxy sends to the node with their own Host header, for example Cloudflare for SaaS with the node as its fallback origin: no domain per hostname and no certificate per hostname.
  - Exact domains come first, then wildcard domains (`*.example.com`), then the catch-all, on every service of the node. Next to Wings it comes before the Wings fork's redirect of unknown hosts to HTTPS.
  - No DNS record of its own and no Let's Encrypt certificate: the node answers HTTPS with its default certificate, which Cloudflare's SSL/TLS Full accepts (the row reads "Node's default certificate"). It takes no uploaded certificate.
  - One service per node: a second service on the same node is refused, and so is the panel's own service. Never the primary domain, and `DOMAINS` leaves it out. Adding it needs the right to edit the domains of every service on its node (owners and admins have it).
  - API and MCP: `domains.add` takes `host: "*"`; `domains.list` returns `catchAll: true` and `certificate.wildcard: "nodeDefault"`.

## Changed

- Wildcard domains rank in a higher priority band on the node (still below every exact domain), so the catch-all fits below them. Nothing to do.

## After the update

- Nothing to run by hand: no migration.
- The catch-all needs each node's agent 0.2.26 (it advertises `routing.catch-all.v1`). The panel sends it only to nodes that advertise it; an older node leaves it out, keeps serving the service's other domains, and the row reads "Update `<node>`".
