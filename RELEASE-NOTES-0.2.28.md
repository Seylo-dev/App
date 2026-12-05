# Seylo 0.2.28

Update from Settings > Updates: the panel updates first, then each node. Nothing to run on the servers. New installs: `curl -fsSL https://install.seylo.dev | sudo sh`.

What's new in full: https://docs.seylo.dev/self-hosting/whats-new-in-0-2-28

## Fixed

- **Builds stay on the right CPU type.** An image built on an arm64 node does not start on an amd64 node, and the other way round. The build node pick ignored that: once an arm64 node had Can build on, an amd64 service's build could land there whenever it had more free build slots than the amd64 builders, and the new version then failed to start. Now:
  - A service builds only on a node of the same CPU type as the nodes it runs on. Its own node still comes first; after that, the least busy builder of that type. A builder of the other type never takes it, so an arm64 node can build its own services without building for anyone else.
  - A build node chosen in Build settings must be of that type: the settings refuse another, and a deploy whose chosen node no longer matches (after a move) stops and says which type to pick.
  - A service placed on nodes of both types cannot be built, because one image can't start on both. The deploy says so; deploy an image made for both types instead.
  - Build settings show nodes of the other type greyed out ("arm64, other CPU type"), and the Deployments page names the missing type when no builder of it is online.
  - Nodes that never reported a CPU type keep the old rule. Every agent since 0.1.0 reports it.
- API and MCP: `builds.getSettings` returns each node's `arch` and the service's `targetArches`. `builds.updateSettings` refuses a build node of another type (`reason: archMismatch`). A deploy that can't build stops with `reason: archMismatch`, `mixedArch` or `noBuilder`.

## After the update

- Nothing to run by hand. The change is in the panel only: nodes need no update.
