// Incidents on the demo data (demo/incidents.ts): the sidebar item with its
// "N ongoing" badge, the list with its stats, tabs, filters and search, a
// resolved incident with its analysis (evidence, ticket, asking the
// assistant), one still going (progress, checks from outside, Close), the
// analysis states, an incident that is gone, incidents turned off, and
// Settings > Incidents saving as it changes. Screenshots go to
// $SHOTS_DIR/incidents/.

import { mkdirSync } from "node:fs";
import type { Page } from "@playwright/test";
import { assistantCalls, assistantHandlers } from "./demo/assistant";
import { ids as world } from "./demo/fixtures";
import { handlers as incidentHandlers, ilRa, incidentCalls, incidentIds, listAnswer, ongoingList } from "./demo/incidents";
import { installDemo } from "./demo/routes";
import { expect, stateFile, test } from "./helpers";

test.use({ storageState: stateFile, permissions: ["clipboard-read", "clipboard-write"] });

const shots = `${process.env.SHOTS_DIR ?? "shots"}/incidents`;
mkdirSync(shots, { recursive: true });

const sidebarOf = (page: Page) => page.getByRole("navigation", { name: "Main" });
const incidentsLink = (page: Page) => sidebarOf(page).getByRole("link", { name: /^Incidents/ });
const rows = (page: Page) => page.getByRole("list", { name: "Incident list" }).getByRole("listitem");
const main = (page: Page) => page.locator("main");

async function settle(page: Page) {
  await expect(page.locator('main [data-slot="skeleton"]')).toHaveCount(0, { timeout: 15_000 });
  await page.waitForTimeout(400);
}

test("the sidebar shows Incidents while they are on, with a badge while one is ongoing", async ({ page }) => {
  await installDemo(page, {
    overrides: {
      "incidents.status": () => ({ enabled: true, visible: true, ongoing: 1 }),
      "incidents.list": (input) => listAnswer(ongoingList(), input),
    },
  });
  await page.goto("/");
  await expect(incidentsLink(page)).toBeVisible();
  await expect(incidentsLink(page)).toContainText("1 ongoing");
  await incidentsLink(page).click();
  await expect(page.getByRole("heading", { level: 1, name: "Incidents" })).toBeVisible();
  await expect(rows(page)).toHaveCount(5);
  await expect(rows(page).first()).toContainText("can't be reached from outside");
  await expect(page.getByRole("radio", { name: /Ongoing/ })).toContainText("1");
});

test("off in the shared world: no sidebar item, but the list page still has it", async ({ page }) => {
  await installDemo(page);
  await page.goto("/");
  await expect(sidebarOf(page)).toBeVisible();
  await expect(incidentsLink(page)).toHaveCount(0);
  await page.goto("/incidents");
  await expect(incidentsLink(page)).toBeVisible();
  await expect(incidentsLink(page)).not.toContainText("ongoing");
  // Settings > Preferences says when the item shows.
  await page.goto("/settings/preferences");
  await expect(page.getByText("Shows once incidents are on in Settings > Incidents.")).toBeVisible();
});

test("the list: watched nodes, stats, tabs, filters and search", async ({ page }) => {
  await installDemo(page);
  await page.goto("/incidents");
  await expect(page.getByText("Watching il-tlv-1, il-ra-1")).toBeVisible();
  await expect(main(page).getByRole("link", { name: "Settings" })).toHaveAttribute("href", "/settings/incidents");
  await expect(rows(page)).toHaveCount(4);
  await expect(main(page)).toContainText("Incidents, last 30 days");
  await expect(main(page)).toContainText("2 network · 2 power · 0 on the servers");
  await expect(main(page)).toContainText("How an incident is handled");
  await settle(page);
  await page.screenshot({ path: `${shots}/list.png`, fullPage: true });

  // Nothing ongoing: the tab says so.
  await page.getByRole("radio", { name: /Ongoing/ }).click();
  await expect(page.getByText("Nothing is down right now")).toBeVisible();
  await page.getByRole("radio", { name: /Resolved/ }).click();
  await expect(rows(page)).toHaveCount(4);
  await page.getByRole("radio", { name: /All/ }).click();

  // A cause, then a search.
  await page.getByRole("combobox", { name: "Cause" }).click();
  await page.getByRole("option", { name: "Power" }).click();
  await expect(rows(page)).toHaveCount(2);
  await page.getByRole("button", { name: "Clear" }).click();
  await expect(rows(page)).toHaveCount(4);
  await page.getByRole("searchbox", { name: "Search incidents" }).fill("BMC");
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page).first()).toContainText("Power or rack");
  await expect(rows(page).first()).toContainText("Medium confidence");

  // A row opens its incident.
  await rows(page).first().getByRole("link").click();
  await expect(page).toHaveURL(new RegExp(`/incidents/${incidentIds.rack}$`));
});

test("a resolved incident: verdict, traffic, timeline, evidence, ticket and the assistant", async ({ page }) => {
  await installDemo(page, { overrides: { ...assistantHandlers } });
  await page.goto(`/incidents/${incidentIds.cut}`);
  await expect(page.getByRole("heading", { level: 1, name: "The provider stopped delivering traffic to the server's port" })).toBeVisible();
  const header = page.locator('[data-slot="page-header"]');
  for (const chip of ["Resolved", "Provider network", "High confidence", "Dec 4, 12:50:57 - 13:00:17 UTC"]) await expect(header).toContainText(chip);
  await expect(main(page)).toContainText("Opus · 14 checks · $0.41");
  await expect(main(page)).toContainText("The server did not crash.");
  await expect(main(page)).toContainText("Not related");
  await expect(page.getByRole("img", { name: /Traffic on il-tlv-1 from 12:40 to 13:10 UTC/ })).toBeVisible();
  await expect(main(page)).toContainText("9m 20s cut off");
  await expect(main(page)).toContainText("il-ra-1 gets no ARP reply from il-tlv-1");
  await expect(main(page)).toContainText("Send the provider the ticket below.");
  await expect(main(page).getByRole("link", { name: /il-tlv-1 · 203\.0\.113\.55/ })).toBeVisible();
  await settle(page);
  await page.screenshot({ path: `${shots}/resolved.png`, fullPage: true });

  // Evidence opens to the node's output.
  const traffic = page.getByRole("button", { name: /Traffic history/ });
  await expect(traffic).toHaveAttribute("aria-expanded", "false");
  await traffic.click();
  await expect(traffic).toHaveAttribute("aria-expanded", "true");
  await expect(main(page)).toContainText("rxpck/s 2731");
  await page.getByRole("button", { name: /Recorder log/ }).click();
  await expect(main(page)).toContainText("Cut to fit, the node sent more.");
  await expect(main(page)).not.toContainText("rxpck/s 2731");

  // The ticket copies with its subject.
  const ticket = main(page).locator('[data-slot="card"]').filter({ hasText: "Ticket for the provider" });
  await ticket.getByRole("button", { name: "Copy" }).click();
  await expect(ticket.getByRole("button", { name: "Copied" })).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toMatch(/^Subject: 203\.0\.113\.55 got no inbound traffic/);

  // Run analysis again.
  await page.getByRole("button", { name: "Run analysis again" }).click();
  await expect(page.getByText("Analysis started")).toBeVisible();
  expect(incidentCalls.filter((c) => c.op === "incidents.reanalyze").map((c) => c.input)).toEqual([{ incidentId: incidentIds.cut }]);

  // Asking about it starts a chat that names the incident.
  await page.getByRole("textbox", { name: "Ask about this incident" }).fill("Was il-ra-1 affected?");
  await page.getByRole("button", { name: "Ask", exact: true }).click();
  await expect.poll(() => assistantCalls.find((c) => c.op === "ai.send")?.input.message).toBe(
    `About incident ${incidentIds.cut} (The provider stopped delivering traffic to the server's port): Was il-ra-1 affected?`,
  );
});

test("an ongoing incident: progress, checks from outside, and Close", async ({ page }) => {
  await installDemo(page);
  await page.goto(`/incidents/${incidentIds.ongoing}`);
  await expect(page.getByRole("heading", { level: 1, name: /can't be reached from outside Israel/ })).toBeVisible();
  const header = page.locator('[data-slot="page-header"]');
  await expect(header).toContainText(/Ongoing · down 6m 2\ds/);
  await expect(header).toContainText("First look");
  const progress = page.getByLabel("Progress", { exact: true });
  await expect(progress.locator('[aria-current="step"]')).toHaveCount(1);
  await expect(progress.locator('[aria-current="step"]')).toContainText("Waiting for the nodes");
  await expect(main(page)).toContainText("Only 17 of 322 peers still have a route");
  await expect(main(page)).toContainText("17 of 322 peers see 203.0.113.0/24");
  await expect(main(page)).toContainText("From the panel to il-tlv-1");
  await expect(main(page)).toContainText("From us-ash-1 to il-ra-1");
  await expect(main(page)).toContainText("What this breaks right now");
  await expect(main(page).getByRole("button", { name: "Run analysis again" })).toHaveCount(0);
  await settle(page);
  await page.screenshot({ path: `${shots}/ongoing.png`, fullPage: true });

  await page.getByRole("button", { name: "Close incident" }).click();
  const dialog = page.getByRole("alertdialog", { name: "Close this incident?" });
  await expect(dialog).toContainText("Only for a node that is gone for good.");
  await dialog.getByRole("button", { name: "Close incident" }).click();
  await expect(page.getByText("Incident closed")).toBeVisible();
  expect(incidentCalls.filter((c) => c.op === "incidents.close").map((c) => c.input)).toEqual([{ incidentId: incidentIds.ongoing }]);
});

test("the analysis states: running, failed with Run again, skipped with a link to Settings > AI", async ({ page }) => {
  // The demo's own answer for the cut port, without its verdict, in the state the test sets.
  let state: Record<string, unknown> = {};
  await installDemo(page, {
    overrides: {
      "incidents.get": (input) => ({ ...(incidentHandlers["incidents.get"]?.(input) as object), verdict: null, model: null, ...state }),
    },
  });

  state = { analysis: "running" };
  await page.goto(`/incidents/${incidentIds.cut}`);
  await expect(main(page)).toContainText("The checks are being read from the nodes");
  await expect(page.getByRole("button", { name: "Analysis running" })).toBeDisabled();

  state = { analysis: "failed", analysisError: "The model did not answer in time." };
  await page.reload();
  const failed = page.getByRole("alert").filter({ hasText: "The analysis stopped" });
  await expect(failed).toContainText("The model did not answer in time.");
  await failed.getByRole("button", { name: "Run again" }).click();
  await expect(page.getByText("Analysis started")).toBeVisible();

  state = { analysis: "skipped" };
  await page.reload();
  await expect(main(page)).toContainText("Not analyzed: the AI assistant is off");
  await expect(main(page).getByRole("link", { name: "Open Settings > AI" })).toHaveAttribute("href", "/settings/ai");
});

test("an incident that is gone says so", async ({ page }) => {
  await installDemo(page);
  await page.goto("/incidents/incmissing0000009");
  await expect(page.getByText("This incident does not exist any more, or you cannot see it.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Incidents" }).last()).toBeVisible();
});

test("incidents off: the list explains and links to the settings", async ({ page }) => {
  await installDemo(page, { overrides: { "incidents.list": (input) => listAnswer([], input, false) } });
  await page.goto("/incidents");
  await expect(main(page)).toContainText("Incidents are off");
  await expect(main(page).getByRole("link", { name: "Open Settings > Incidents" })).toHaveAttribute("href", "/settings/incidents");
  await expect(page.getByText(/^Watching/)).toHaveCount(0);
  await settle(page);
  await page.screenshot({ path: `${shots}/off.png`, fullPage: true });
});

test("Settings > Incidents saves each change", async ({ page }) => {
  await installDemo(page);
  await page.goto("/settings/incidents");
  await expect(page.getByRole("heading", { level: 1, name: "Incidents" })).toBeVisible();
  await expect(main(page)).toContainText("Analyses count against its $20 monthly budget, $1.64 used this month.");
  await expect(main(page).getByRole("link", { name: "AI settings" })).toHaveAttribute("href", "/settings/ai");
  await expect(main(page)).toContainText("The panel goes down with the node it runs on");

  // The panel's own node is tagged and can be watched.
  const panelNode = main(page).locator('[data-node="de-fsn-1"]');
  await expect(panelNode).toContainText("Runs the panel");
  await expect(page.getByRole("switch", { name: "Watch de-fsn-1" })).not.toBeChecked();
  await expect(page.getByRole("switch", { name: "Watch il-tlv-1" })).toBeChecked();
  await expect(main(page).locator('[data-node="il-ra-1"]')).toContainText("Update the agent to record and run checks");
  await expect(main(page)).toContainText("Goes to Ops Discord");
  await expect(main(page)).toContainText("Uptime and reboots");
  await settle(page);
  await page.screenshot({ path: `${shots}/settings.png`, fullPage: true });

  await page.getByRole("switch", { name: "Watch de-fsn-1" }).click();
  await expect(page.getByRole("switch", { name: "Watch de-fsn-1" })).toBeChecked();
  await page.getByRole("switch", { name: "Hide public IP addresses" }).click();
  await expect(page.getByRole("switch", { name: "Hide public IP addresses" })).toBeChecked();
  await page.getByRole("combobox", { name: "Open an incident after" }).click();
  await page.getByRole("option", { name: "2 minutes" }).click();
  await page.getByRole("checkbox", { name: /A node rebooted/ }).click();
  await expect(page.getByRole("checkbox", { name: /A node rebooted/ })).not.toBeChecked();

  // Every node: the per-node switches follow and wait.
  await page.getByRole("switch", { name: "Watch every node" }).click();
  await expect(page.getByRole("switch", { name: "Watch us-ash-1" })).toBeChecked();
  await expect(page.getByRole("switch", { name: "Watch us-ash-1" })).toBeDisabled();

  // Off: the rest stays but quiets down.
  await page.getByRole("switch", { name: "Watch nodes and explain outages" }).click();
  await expect(main(page).locator('[data-enabled="false"]')).toBeVisible();

  expect(incidentCalls.filter((c) => c.op === "incidents.updateSettings").map((c) => c.input)).toEqual([
    { nodeIds: [world.de, world.il, ilRa] },
    { hideIps: true },
    { openAfterSeconds: 120 },
    { onReboot: false },
    { nodeIds: null },
    { enabled: false },
  ]);
});
