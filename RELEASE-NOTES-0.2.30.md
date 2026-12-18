# Seylo 0.2.30

Update from Settings > Updates: the panel updates first, then each node. Nothing to run on the servers. New installs: `curl -fsSL https://install.seylo.dev | sudo sh`.

## New

- **Share a volume between two services.** A service can now mount a volume another service of the same project owns, at its own path, optionally read only. Storage tab > Mount from another service lists the project's volumes and says why one cannot be mounted. Both services show it: "From admin" on the one that mounts it, "Shared with builder" on the owner.
  - Both must be app or cron services on the same single node (a volume lives on one node), and the owner must have been deployed once. Mounting another service's volume, or turning a read-only mount read-write, needs the Update permission on that service, since the mount can read and change its data.
  - A read-only mount is read only in Files too: change the files from the owner.
  - Nothing can lose the data quietly. While another service mounts a volume, the owner cannot remove that volume, be deleted, or move to another node or project, and the service that mounts it cannot move either. Each refusal names the other service and says to unmount it first. Deleting or unmounting the service that mounts it leaves the owner's data in place.
  - Backups run once, from the owner: its backup covers every service that mounts the volume, and a schedule on the mounted copy is refused. A clone of the service that mounts it gets a volume of its own with the same name and path (empty, or a copy of the owner's data; the owner keeps running during that copy, so stop it first for a consistent one). An export leaves the mount out, since the data is the owner's. A volume that is still being filled by a clone's copy or an import cannot be mounted until that ends, and a node never fills a folder while another service that mounts it runs.
  - Both services should run as the same user (Advanced tab > Container > User, for example `1000:1000`). A new volume folder belongs to root unless the owner's image already has that folder, so a non-root user cannot write it at first: create the folder in the owner's image with that user as owner, or open it with Files > chmod on the owner's volume.
- **Run a service without a network.** Advanced tab > Network > No network runs an app or cron service with Docker's `--network none`: it has no address on the project network, cannot reach other services, the node or the internet, and nothing can reach it. Use it for a job that handles secrets and only talks through a shared volume.
  - It applies on the next deploy. Rolling deploys, logs, metrics, the console and the shell work as before.
  - Health checks: a command check, the image's own HEALTHCHECK, or none. TCP and HTTP checks are refused, and so are domains, ports, IP:port access, timed exposes, Cloudflare tunnels and pull request previews, each with the reason. The setting is refused while the service still has any of them, and the message lists what to remove.
  - Its `${{service.INTERNAL_URL}}`, `INTERNAL_HOST` and `INTERNAL_PORT` are empty.
  - Its variables are not passed to its builds: a build runs with the node's network, and a step in it (an install script) could otherwise send a key the service keeps off the network.
  - A volume it shares stays a way in and out, by design: don't put a unix socket or FIFO in that folder from the other service, and treat what the isolated service writes there as untrusted. Only the running container is isolated: its image is still built and pulled with the node's network.
  - An AI assistant or MCP client can turn the network off, but turning it back on waits for a person's approval.
  - Compose files: `network_mode: none` on a service is now honoured instead of ignored with a warning. Such a service cannot have `ports:` or `expose:`.
- API and MCP: `services.setVolumes` takes `ownerServiceId` and `readOnly` per volume, `services.volumeChoices` lists what can be mounted, `services.setNetwork` turns the network on or off, and `services.get` returns `network`, `liveNetwork` and each volume's `owner`. Refusals carry `reason` `sharedVolume`, `notDeployed`, `readOnly` and `noNetwork`.

## After the update

- A service without a network needs its node on 0.2.30. A node that has not updated yet keeps such a service stopped instead of running it on the project network, and the panel refuses to place one there.
