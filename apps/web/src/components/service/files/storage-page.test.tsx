import { expect, test } from "bun:test";
import { t } from "../../../i18n/t";
import { renderStatic } from "../../../test/render";
import type { ServiceDetail } from "../use-service";
import { StoragePage } from "./storage-page";
import type { Volume } from "./volumes";

const builder = { id: "svcbuilder000001", name: "builder" };
const worker = { id: "svcworker0000001", name: "worker" };
const vol = (over: Partial<Volume>): Volume => ({
  id: "v000000000000001",
  name: "data",
  mountPath: "/data",
  kind: "volume",
  readOnly: false,
  sharedWith: [],
  owner: null,
  ...over,
});

const service = (over: Partial<ServiceDetail> = {}) =>
  ({
    id: "svcapi0000000001",
    projectId: "projacmeshop0001",
    name: "api",
    kind: "app",
    parentId: null,
    placements: [{ nodeId: "nodea00000000001", nodeName: "de-fsn-1", replicas: 1 }],
    volumes: [],
    ...over,
  }) as unknown as ServiceDetail;

const render = (s: ServiceDetail) => renderStatic(() => <StoragePage service={s} />).then((html) => html.replace(/&#x27;/g, "'"));

test("a volume mounted from another service says where it comes from, links there, and only unmounts", async () => {
  const out = await render(
    service({
      volumes: [
        vol({ name: "uploads", mountPath: "/app/uploads", sharedWith: [worker] }),
        vol({
          id: "v000000000000002",
          name: "jobs",
          mountPath: "/srv/jobs",
          readOnly: true,
          owner: builder,
          sharedWith: [builder, worker],
        }),
      ],
    }),
  );
  // The borrowed row: a From chip linking to the owner's Storage tab, and whose data it is.
  expect(out).toContain(`href="/p/projacmeshop0001/s/${builder.id}/storage"`);
  expect(out).toContain(t("serviceStorage.owner", { name: "builder" }));
  expect(out).toContain(t("serviceStorage.ownerNote", { name: "builder" }));
  expect(out).toContain(`aria-label="${t("serviceStorage.unmount.button", { name: "jobs" })}"`);
  // Shared with on both kinds of row, the owner left out where the From chip names it.
  expect(out).toContain(t("serviceStorage.sharedWith", { names: "worker" }));
  expect(out).not.toContain(t("serviceStorage.sharedWith", { names: "builder, worker" }));
  // Its own volume is removed (with the data), not unmounted.
  expect(out).toContain(`aria-label="${t("serviceStorage.remove.button", { name: "uploads" })}"`);
  // Two services on one folder: who may write the files.
  expect(out).toContain(t("serviceStorage.users"));
  expect(out).toContain(t("serviceStorage.mount.button"));
});

test("Mount from another service is for apps and cron services that edit their volumes; no user note without sharing", async () => {
  const app = await render(service({ volumes: [vol({})] }));
  expect(app).toContain(t("serviceStorage.mount.button"));
  expect(app).not.toContain(t("serviceStorage.users"));
  expect((await render(service({ kind: "cron" }))).includes(t("serviceStorage.mount.button"))).toBe(true);
  for (const over of [{ kind: "postgres" }, { kind: "box" }, { parentId: "svcmonitoring0a6" }] as Partial<ServiceDetail>[]) {
    expect(await render(service(over))).not.toContain(t("serviceStorage.mount.button"));
  }
});
