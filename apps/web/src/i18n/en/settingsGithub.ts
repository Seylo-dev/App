// English strings: settingsGithub. See ../t.ts for keys, placeholders and plurals.

export default {
  title: "GitHub",
  subtitle: "This panel's own GitHub App for deploying repos and push-to-deploy, and an optional account for private repos.",
  finishing: "Finishing the GitHub App setup",
  created: "GitHub App {name} created",
  webhook: "Webhook URL",
  webhookHint: "GitHub sends pushes and pull requests here. The App was set up with it already.",
  app: {
    createTitle: "Create the GitHub App",
    createDescription:
      "GitHub creates an App that belongs to you, with the permissions this panel needs and its own keys. You confirm it on github.com and come back here.",
    needsAddress: "The panel has no public address yet, so GitHub cannot reach it. Set a domain under General first.",
    organization: "Organization",
    organizationHint: "Create the App under an organization you own instead of your personal account.",
    create: "Create on GitHub",
    redirecting: "Opening GitHub",
    description: "Deploys repositories it can read and listens for pushes and pull requests.",
    openOnGithub: "Open on GitHub",
    owner: "Owner",
    appId: "App ID",
    createdAt: "Created",
    synced: "Installations refreshed",
    dangerTitle: "Forget the App",
    dangerDescription:
      "Removes the App's keys and installations from this panel. Services connected through it stop deploying on push until they are reconnected.",
    forget: "Forget App",
    forgetTitle: "Forget {name}?",
    forgetDescription: "Delete the App on github.com too if you do not need it any more. Type its slug to confirm.",
    forgotten: "GitHub App removed from the panel",
  },
  installs: {
    title: "Installations",
    description: "Accounts and organizations where the App can read repositories.",
    sync: "Refresh",
    install: "Install on another account",
    empty: "Not installed anywhere yet",
    account: "Account",
    types: { User: "User", Organization: "Organization" },
    suspended: "Suspended",
    repos: "Repositories",
    selection: { all: "All repositories", selected: "Selected repositories" },
    manage: "Change on GitHub",
  },
  device: {
    title: "Private repositories without the App",
    description:
      "Connect a GitHub account, or paste a token, to list, clone and deploy repositories the App cannot reach. New apps and the Source tab offer its repositories. Opt-in.",
    unavailable: "This panel has no GitHub OAuth client set up, so signing in with GitHub here is off. A token works.",
    recommendApp: "The GitHub App gives narrower access and is the better choice. Use this only for repos the App cannot reach.",
    connect: "Connect a GitHub account",
    useToken: "Use a token",
    // While an account is connected: switch it to a pasted token, or paste a new one.
    useTokenInstead: "Use a token instead",
    replaceToken: "Replace the token",
    connected: "@{login}, connected on {date}.",
    viaDevice: "Device login",
    viaToken: "Personal access token",
    fineGrained: "Fine-grained",
    connectedToast: "GitHub account connected",
    disconnect: "Disconnect",
    disconnected: "GitHub account disconnected",
    disconnectTitle: "Disconnect the GitHub account?",
    disconnectDescription:
      "Services that read their repository through it fail to deploy until an account is connected again, and the webhooks it made are removed. Revoke the token on github.com too.",
  },
  // "Use a token": paste a personal access token instead of the device login.
  token: {
    title: "Use a personal access token",
    step1: "Open {link} on GitHub.",
    link: "github.com/settings/tokens",
    step2:
      "Create a fine-grained token with Contents: Read and Metadata: Read on the repositories you deploy, or a classic token with the repo scope.",
    step3: "For push-to-deploy add Webhooks: Read and write to a fine-grained token. Without it the panel polls the branch every minute.",
    step4: "Paste it here. The panel checks it with GitHub and stores it encrypted.",
    label: "Token",
    placeholder: "github_pat_... or ghp_...",
    save: "Check and save",
    checking: "Checking with GitHub",
    saved: "Token saved for @{login}",
    replaces:
      "The token takes over from @{login}'s connection once GitHub accepts it. Services that read their repository through the account keep working as long as the token can read those repositories; revoke the old one on github.com.",
  },
  // The connected account's organizations: can its token read their private repositories?
  // GitHub hides an organization that blocks this panel's OAuth App, so one can be checked by name.
  orgs: {
    title: "Organizations",
    description: "Whether @{login} can read each organization's private repositories here.",
    checkAgain: "Check again",
    checking: "Checking",
    empty: "GitHub shows no organizations for @{login}.",
    status: {
      allowed: "Can read",
      blocked: "Not approved",
      invited: "Invitation pending",
      unknown: "Refused",
    },
    roles: { owner: "Owner", member: "Member" },
    connect: "Connect",
    // {org} and {url} are filled in by the page.
    blockedHint:
      "This organization blocks apps it has not approved. On GitHub, an owner clicks Grant next to {org}. A member clicks Request, and the request waits for an owner at {url}. Then check again.",
    policyUrl: "github.com/organizations/{org}/settings/oauth_application_policy",
    acceptInvitation: "Accept on GitHub",
    needsReadOrgDevice:
      "This login is from before the panel asked for read:org, so GitHub may leave organizations out. Connect again to add it.",
    needsReadOrgToken: "The token has no read:org scope, so GitHub may leave organizations out. Add it to the token on GitHub.",
    connectAgain: "Connect again",
    missing:
      "Not listed? GitHub leaves out an organization that blocks this panel while your membership in it is private. Check it by name.",
    name: "Organization name",
    check: "Check",
    checked: "{org} checked",
  },
} as const;
