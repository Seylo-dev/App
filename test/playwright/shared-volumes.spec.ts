// Shared volumes and services without a network (0.2.30) on the demo data,
// with the new ops answered here and recorded per test. The Storage tab:
// a volume mounted from another service says where it comes from and
// only unmounts, an own volume others mount waits for them, and Mount
// from another service lists services.volumeChoices by owner with why a
// volume cannot be mounted, then sends the whole list to
// services.setVolumes with the new mount's ownerServiceId. The Advanced
// tab's Network card lists what the panel's refusal names, then says the
// running version keeps its network until the next deploy; without a
// network the ports, the TCP and HTTP checks, domains, timed exposes, the
// tunnel and previews are off with a line saying why. The Clone dialog
// says a mounted volume becomes the clone's own, and a compose file's
// preview marks a member with network_mode: none.
//
// Screenshots: $SHOTS_DIR/shared-volumes/*.png.

import { mkdirSync } from "node:fs";
import type { Page } from "@playwright/test";
import { ids } from "./demo/fixtures";
import { DemoRefusal } from "./demo/refusal";
import { installDemo } from "./demo/routes";
import { servicesById, ids as svc } from "./demo/service";
import { expect, stateFile, test } from "./helpers";

const shots = `${process.env.SHOTS_DIR ?? "shots"}/shared-volumes`;
const api = `/p/${ids.acme}/s/${svc.api}`;
const web = { id: svc.web, name: "web" };
const worker = { id: svc.worker, name: "worker" };

const base = servicesById[svc.api] as Record<string, unknown>;
const ownVolumes = [
  { id: "v000000000000001", name: "uploads", mountPath: "/app/uploads", kind: "volume", readOnly: false, sharedWith: [web], owner: null },
  { id: "v000000000000002", name: "config.yml", mountPath: "/app/config.yml", kind: "file", readOnly: true, sharedWith: [], owner: null },
  { id: "v000000000000003", name: "jobs", mountPath: "/srv/jobs", kind: "volume", readOnly: true, sharedWith: [web], owner: web },
];
const choices = [
  { ownerServiceId: web.id, ownerName: "web", name: "jobs", mountPath: "/srv/jobs", mounted: true, blockedBy: null },
  { ownerServiceId: web.id, ownerName: "web", name: "cache", mountPath: "/var/cache/web", mounted: false, blockedBy: null },
  { ownerServiceId: worker.id, ownerName: "worker", name: "artifacts", mountPath: "/artifacts", mounted: false, blockedBy: "otherNode" },
  { ownerServiceId: worker.id, ownerName: "worker", name: "logs", mountPath: "/logs", mounted: false, blockedBy: "access" },
];

function card(page: Page, title: string) {
  return page.locator("section").filter({ has: page.getByRole("heading", { name: title, exact: true }) });
}

test.describe("shared volumes and no network", () => {
  test.use({ storageState: stateFile });
  test.beforeAll(() => mkdirSync(shots, { recursive: true }));

  test("Storage: a mounted volume's row, Mount from another service, Unmount, and an own volume others mount", async ({ page }) => {
    const sent: Record<string, unknown>[] = [];
    let refuseNext = true;
    await installDemo(page, {
      overrides: {
        "services.get": (input) =>
          input.serviceId === svc.api
            ? { ...base, volumes: ownVolumes, network: "project", liveNetwork: "project" }
            : (servicesById as Record<string, object>)[String(input.serviceId)],
        "services.volumeChoices": () => ({ choices }),
        "services.setVolumes": (input) => {
          sent.push(input);
          if (refuseNext) {
            refuseNext = false;
            throw new DemoRefusal(409, "CONFLICT", "web runs on another node now. Move api to web's node first.", { reason: "otherNode" });
          }
          return { volumes: ownVolumes };
        },
      },
    });
    await page.goto(`${api}/storage`);
    const volumes = page.getByRole("region", { name: "Volumes", exact: true });
    const jobs = volumes.locator('[data-volume="jobs"]');
    await expect(jobs.getByRole("link", { name: "From web" })).toHaveAttribute("href", `/p/${ids.acme}/s/${web.id}/storage`);
    await expect(jobs.getByText("Its data, backups and Files belong to web.")).toBeVisible();
    // The owner is named once, by From; Shared with lists only the others.
    await expect(jobs.getByText(/^Shared with/)).toHaveCount(0);
    await expect(volumes.locator('[data-volume="uploads"]').getByText("Shared with web")).toBeVisible();
    await expect(volumes.getByText("Both services run as their own image's user.")).toBeVisible();
    await page.screenshot({ path: `${shots}/storage.png`, fullPage: true });

    // Mount from another service: by owner, with why a volume cannot be mounted here.
    await page.getByRole("button", { name: "Mount from another service" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("heading", { name: "Mount a volume from another service" })).toBeVisible();
    await expect(dialog.getByRole("radio", { name: /jobs/ })).toBeDisabled();
    await expect(dialog.getByRole("radio", { name: /jobs/ })).toContainText("Mounted here already.");
    await expect(dialog.getByRole("radio", { name: /artifacts/ })).toBeDisabled();
    await expect(dialog.getByRole("radio", { name: /artifacts/ })).toContainText(
      "worker runs on another node. Move this service to worker's node first.",
    );
    await expect(dialog.getByRole("link", { name: "Move this service to another node" })).toHaveAttribute(
      "href",
      `/p/${ids.acme}/s/${svc.api}/advanced#move`,
    );
    await expect(dialog.getByRole("radio", { name: /logs/ })).toContainText("You cannot change worker, so you cannot mount its volumes.");
    await dialog.getByRole("radio", { name: /cache/ }).click();
    // The owner's path to start with.
    const path = dialog.getByLabel("Mount path in this service");
    await expect(path).toHaveValue("/var/cache/web");
    await path.fill("app/cache");
    await dialog.getByRole("button", { name: "Mount", exact: true }).click();
    await expect(dialog.getByText("The mount path starts with /.")).toBeVisible();
    expect(sent).toEqual([]);
    await path.fill("/app/cache");
    await dialog.getByRole("switch", { name: "Read only" }).click();
    await page.screenshot({ path: `${shots}/mount-dialog.png` });
    // The panel's refusal shows as it comes, and the dialog stays.
    await dialog.getByRole("button", { name: "Mount", exact: true }).click();
    await expect(dialog.getByText("web runs on another node now. Move api to web's node first.")).toBeVisible();
    await dialog.getByRole("button", { name: "Mount", exact: true }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText("Volume mounted. It shows up on the next deploy.")).toBeVisible();
    const mounted = [
      { name: "uploads", mountPath: "/app/uploads", readOnly: false },
      { name: "jobs", mountPath: "/srv/jobs", readOnly: true, ownerServiceId: web.id },
      { name: "cache", mountPath: "/app/cache", readOnly: true, ownerServiceId: web.id },
    ];
    expect(sent).toEqual([
      { serviceId: svc.api, volumes: mounted },
      { serviceId: svc.api, volumes: mounted },
    ]);

    // Unmounting keeps the data with its owner: no name to type.
    await page.getByRole("button", { name: "Unmount jobs" }).click();
    const unmount = page.getByRole("alertdialog");
    await expect(unmount.getByRole("heading", { name: "Unmount jobs?" })).toBeVisible();
    await expect(unmount.getByText("It is unmounted on the next deploy. Its data stays with web.")).toBeVisible();
    await expect(unmount.getByRole("textbox")).toHaveCount(0);
    await unmount.getByRole("button", { name: "Unmount", exact: true }).click();
    await expect(unmount).toBeHidden();
    expect(sent.at(-1)).toEqual({ serviceId: svc.api, volumes: [{ name: "uploads", mountPath: "/app/uploads", readOnly: false }] });

    // An own volume web mounts: unmount it there first, Remove stays off.
    await page.getByRole("button", { name: "Remove uploads" }).click();
    const remove = page.getByRole("alertdialog");
    await expect(remove.getByText("Other services mount this volume.")).toBeVisible();
    await expect(remove.getByRole("link", { name: "web" })).toHaveAttribute("href", `/p/${ids.acme}/s/${web.id}/storage`);
    await expect(remove.getByRole("button", { name: "Remove volume" })).toBeDisabled();
    await page.screenshot({ path: `${shots}/remove-in-use.png` });
    await remove.getByRole("button", { name: "Cancel" }).click();
    expect(sent).toHaveLength(3);
  });

  test("Advanced: the Network card lists what needs a network, then the running version keeps it until the next deploy", async ({
    page,
  }) => {
    const sent: Record<string, unknown>[] = [];
    let network = "project";
    let refuseNext = true;
    // Its HTTP check is gone already; the panel names the rest.
    const apiNow = () =>
      network === "none"
        ? { ...base, network, liveNetwork: "project", ports: [], healthCheck: null }
        : { ...base, network, liveNetwork: "project", healthCheck: null };
    await installDemo(page, {
      overrides: {
        "services.get": (input) =>
          input.serviceId === svc.api ? apiNow() : (servicesById as Record<string, object>)[String(input.serviceId)],
        "services.setNetwork": (input) => {
          sent.push(input);
          if (refuseNext) {
            refuseNext = false;
            throw new DemoRefusal(409, "CONFLICT", "Remove its domains and ports first.", { reason: "inUse", blockers: "domains,ports" });
          }
          network = String(input.network);
          return { network, liveNetwork: "project" };
        },
        "previews.getSettings": () => ({ settings: { enabled: false, domainPattern: "", maxPreviews: 5 }, available: true, unavailableReason: null }),
      },
    });
    await page.goto(`${api}/advanced`);
    const net = card(page, "Network");
    await expect(net.getByRole("radio", { name: /Project network/ })).toBeChecked();
    await expect(net.getByRole("button", { name: "Save" })).toBeDisabled();
    await net.getByRole("radio", { name: /No network/ }).click();
    await expect(net.getByText("It reaches nothing: not other services, the node or the internet")).toBeVisible();
    await net.getByRole("button", { name: "Save" }).click();
    await expect(net.getByText("Remove what needs a network first:")).toBeVisible();
    await expect(net.getByText("Its domains (Domains tab)")).toBeVisible();
    await expect(net.getByText("Its ports (Container card)")).toBeVisible();
    await page.screenshot({ path: `${shots}/network-refused.png`, fullPage: true });
    await net.getByRole("button", { name: "Save" }).click();
    await expect(net.getByText("The running version still has the project network until the next deploy.")).toBeVisible();
    expect(sent).toEqual([
      { serviceId: svc.api, network: "none" },
      { serviceId: svc.api, network: "none" },
    ]);
    // No ports, and only a command or the default checks it (a fresh page: the forms start from what is saved).
    await page.reload();
    await expect(card(page, "Network").getByRole("radio", { name: /No network/ })).toBeChecked();
    const container = card(page, "Container");
    await expect(container.getByText("No ports without a network")).toBeVisible();
    await expect(container.getByRole("button", { name: "Add port" })).toBeDisabled();
    const health = card(page, "Health check and deploys");
    await expect(health.getByText("TCP and HTTP checks need a network")).toBeVisible();
    await health.getByLabel("Check").click();
    await expect(page.getByRole("option", { name: "TCP port" })).toHaveAttribute("aria-disabled", "true");
    await expect(page.getByRole("option", { name: "HTTP request" })).toHaveAttribute("aria-disabled", "true");
    await expect(page.getByRole("option", { name: "Command in the container" })).not.toHaveAttribute("aria-disabled", "true");
    await page.keyboard.press("Escape");
    await page.screenshot({ path: `${shots}/advanced-no-network.png`, fullPage: true });

    // The Domains tab: nothing to add, with why and a way back to the setting.
    await page.goto(`${api}/domains`);
    await expect(page.getByText("No network: nothing can reach this service, so it takes no domains.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Add domain" })).toBeDisabled();
    await expect(page.getByText("No network: nothing can reach this service, so timed exposes and the tunnel stay off.")).toBeVisible();
    await expect(page.getByRole("switch", { name: "Cloudflare Tunnel" })).toBeDisabled();
    await expect(page.getByRole("button", { name: "Open a port" })).toBeDisabled();
    await expect(page.getByRole("link", { name: "Network settings" }).first()).toHaveAttribute("href", `${api}/advanced`);
    await page.screenshot({ path: `${shots}/domains-no-network.png`, fullPage: true });

    // Previews: off, and cannot be turned on.
    await page.goto(`${api}/previews`);
    await expect(page.getByText("Previews need a network, and this service has none.")).toBeVisible();
    await expect(page.getByRole("switch", { name: "Previews" })).toBeDisabled();
  });

  test("Clone: a volume mounted from another service becomes the clone's own", async ({ page }) => {
    await installDemo(page, {
      overrides: {
        "services.clonePreview": (input) => ({
          name: "api-copy",
          kind: "app",
          projectId: input.projectId ?? ids.acme,
          nodeId: input.nodeId ?? ids.de,
          env: "copied",
          volumes: [
            { name: "uploads", mountPath: "/app/uploads", sharedFrom: null },
            { name: "jobs", mountPath: "/srv/jobs", sharedFrom: "web" },
          ],
          data: { available: true, blockedBy: null, alwaysStops: false },
          autoDomain: null,
          middlewares: false,
          references: [],
        }),
      },
    });
    await page.goto(api);
    await page.getByRole("button", { name: "More actions", exact: true }).click();
    await page.getByRole("menuitem", { name: "Clone" }).click();
    const dialog = page.getByRole("dialog");
    await expect(
      dialog.getByText("jobs is mounted from web. The clone gets a volume of its own instead, empty or with a copy of the data."),
    ).toBeVisible();
    await expect(dialog.getByTestId("shared-from")).toHaveCount(1);
  });

  test("Compose file: a member with network_mode: none shows No network in the preview", async ({ page }) => {
    const member = (name: string, network: string) => ({
      composeService: name,
      name,
      action: "update",
      image: `${name}:latest`,
      ports: [],
      volumes: [{ name: "jobs", mountPath: "/jobs", sharedWith: [] }],
      dependsOn: [],
      envKeys: [],
      hasHealthCheck: false,
      network,
    });
    await installDemo(page, {
      overrides: { "compose.update": () => ({ members: [member("grafana", "project"), member("renderer", "none")], warnings: [] }) },
    });
    await page.goto(`/p/${ids.acme}/s/${svc.stack}/source`);
    await page.getByRole("button", { name: "Preview changes" }).click();
    const changes = card(page, "What changes");
    // One chip, on renderer's row.
    await expect(changes.getByText("No network")).toHaveCount(1);
    await expect(changes.locator("div.border-t").filter({ hasText: "renderer:latest" }).getByText("No network")).toBeVisible();
  });
});
