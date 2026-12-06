# Seylo 0.2.29

Update from Settings > Updates: the panel updates first, then each node. Nothing to run on the servers. New installs: `curl -fsSL https://install.seylo.dev | sudo sh`.

## New

- **See which GitHub organizations block the connected account.** An organization that restricts OAuth app access (the default for new organizations) hides its private repositories from the panel's device login without any error: they just drop out of the repository list. Settings > GitHub now lists the account's organizations and whether it can read each one's private repositories:
  - An organization that blocks the panel gets a Connect button. It opens GitHub's page for the panel's OAuth App, where an owner clicks Grant and a member clicks Request. A member's request waits for an owner at `github.com/organizations/<org>/settings/oauth_application_policy`, which the page links.
  - Check again asks GitHub again, and so does coming back to the tab.
  - GitHub also leaves such an organization out of the account's own organization list while the membership is private, so the page can check one by name and keeps it in the list after.
- The device login now asks for `read:org` as well as `repo`, so the panel can see the account's organizations. A login connected before this update has only `repo`: the page says so and offers Connect again, which replaces the token in place (services keep their account).
- API and MCP: `github.accountOrgs` lists the organizations (`status` allowed, blocked, invited or unknown, the account's `role`, `connectUrl`, `needsReadOrg`). `github.checkAccountOrg` checks one by name and keeps it.

## Fixed

- The connected account's device login used the brand's OAuth App even when `SEYLO_GITHUB_CLIENT_ID` names another one. It now uses the same OAuth App as GitHub sign-in, so the Connect button opens the page of the App the token belongs to.

## After the update

- Nothing to run on the servers. The change is in the panel only: nodes need no update.
- If a device login reads your private repositories: open Settings > GitHub and click Connect again to add `read:org`.
