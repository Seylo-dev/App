// English strings: serviceDeploys. See ../t.ts for keys, placeholders and plurals.
// The Deployments tab and the deploy log modal.

export default {
  history: "History",
  keptImages: { one: "Last image kept for instant rollback", other: "Last {count} images kept for instant rollback" },
  empty: "No deploys yet",
  emptyHint: "Deploy starts the first one. Pushes deploy on their own when deploy on push is on.",
  loadMore: "Show older deploys",
  logs: "Logs",
  rollback: "Roll back",
  rollbackStarted: "Rolling back.",
  rollbackTitle: "Roll back to {version}?",
  rollbackBody: "Its image runs again with the current settings and environment. Nothing is built, so it takes seconds.",
  redeployCommit: "Redeploy this commit",
  redeployNoCache: "Deploy without build cache",
  more: "More actions",
  healthFailed: "Health check failed",
  buildLog: "Build log",
  status: {
    queued: "Queued",
    building: "Building",
    /** A building deploy whose build waits for a free slot of its node's Builds at once. */
    waitingForBuild: "Waiting for a build slot",
    deploying: "Deploying",
    live: "Live",
    superseded: "Succeeded",
    failed: "Failed",
    cancelled: "Cancelled",
  },
  trigger: {
    manual: "manual",
    push: "push",
    rollback: "rollback",
    api: "API",
    preview: "preview",
    template: "template",
    webhook: "webhook",
    move: "move",
  },
  title: {
    rollback: "Rollback",
    move: "Move to another node",
    image: "Deploy {image}",
    branch: "Deploy from {branch}",
    source: "Deploy from {source}",
    generation: "Generation {generation}",
  },
  /** Under a deploy whose clone failed for a git URL on a known host with no credential; {sourceTab} is a link. */
  privateRepo: "If the repository is private, connect it through {provider} on the {sourceTab}, or pick a git credential there.",
  sourceTab: "Source tab",
  /**
   * Under a deploy whose clone failed on the node's network (agents from 0.2.17), instead of privateRepo;
   * {healthCheck} links to the node's Health tab. network: the agent's "a network problem on the node";
   * address: a name that does not exist or a refused connection, which a wrong address gives as well
   * (the agent's "If the address is right, the node's Health check ...").
   */
  cloneNetwork: {
    network: {
      admin:
        "A network problem on {node} stopped the clone, not the repository's address or credentials. Its {healthCheck} tests the node's DNS and connections.",
      member:
        "A network problem on {node} stopped the clone, not the repository's address or credentials. An admin can run the node's Health check.",
    },
    address: {
      admin:
        "The clone could not reach the repository's host from {node}. Check the address; if it is right, the node's {healthCheck} tests its DNS and connections.",
      member:
        "The clone could not reach the repository's host from {node}. Check the address; if it is right, an admin can run the node's Health check.",
    },
    healthCheck: "Health check",
    unknownNode: "the build node",
  },
  chips: {
    builtOn: "Built on {node}",
    notBuilt: "Pulled, not built",
    shipped: "Shipped {size}",
    tookTitle: "Total deploy time",
    triggerBy: "{trigger} by {actor}",
  },
  steps: {
    label: "Deploy steps",
    /** In front of Clone while the build waits for a free build slot of its node's Builds at once. */
    queued: "Queued",
    waitingNext: "Waiting for a build slot on {node} - next in line",
    waitingAhead: "Waiting for a build slot on {node} - {count} ahead",
    clone: "Clone",
    build: "Build",
    buildOn: "Build on {node}",
    ship: "Ship",
    shipTo: "Ship to {node}",
    health: "Health check",
    switch: "Switch traffic",
    skipped: "skipped",
    running: "running",
  },
  source: {
    github: "GitHub",
    gitlab: "GitLab",
    gitea: "Gitea",
    bitbucket: "Bitbucket",
    git: "Git",
    image: "Image",
    inline: "Dockerfile",
    upload: "Upload",
    compose: "Compose",
    database: "Database",
    none: "No source",
  },
  facts: {
    builder: "Builder: {builder}",
    pushOn: "Deploy on push: on",
    pushOff: "Deploy on push: off",
    rolling: "Zero downtime, health checked",
    recreate: "Stops the old version first",
    buildsOn: "Builds on: {node}",
    buildsOnInstead: "Builds on: {node} ({target} can't build)",
    buildsOnOffline: "Builds on: {node} ({target} is offline)",
    buildsOnNoBuildx: "Builds on: {node} ({target} has no docker buildx)",
    chosenNoBuildx: "Build node {node} has no docker buildx",
    noBuilder: "No node can build right now",
    noBuilderForArch: "No {arch} node can build right now",
    chosenOtherArch: "Build node {node} builds {arch} images, which do not start on this service's nodes",
    mixedArch: "Can't build: this service runs on nodes of different CPU types",
  },
  modal: {
    deploy: "Deploy",
    closeLogs: "Close logs",
    deployLog: "Deploy log",
    took: "took {duration}",
    summary: { one: "{count} line · {duration}", other: "{count} lines · {duration}" },
    previousStayed: "The previous version stayed live.",
    builtShipped: "Built on {built}, shipped to {shipped}",
    shipped: "Shipped to {shipped}",
    emptyLog: "This deploy wrote no log lines.",
    waiting: "Waiting for the first lines…",
  },
  /** Under a failed deploy: the new container's own output, apart from the deploy log (0.2.16). */
  lastOutput: {
    title: "Last output of the new container",
    on: "on {node}",
    lines: { one: "{count} line", other: "{count} lines" },
  },
  /** A failed deploy whose app listens on another port than the service's (Deployment.portHint). */
  usePort: {
    button: "Use port {port}",
    title: "Set the service's port to {port}, move its domains, IP:port access and tunnel on port {from} there, and deploy",
    started: "Port {port} set. Deploying.",
    startedLater: "Port {port} set. Deploying; the domains move to it when the new version rolls out.",
  },
} as const;
