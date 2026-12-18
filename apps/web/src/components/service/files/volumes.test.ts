import { describe, expect, test } from "bun:test";
import { t } from "../../../i18n/t";
import {
  checkMountPath,
  checkNewVolume,
  choiceBlock,
  choiceBlockText,
  groupChoices,
  removalOf,
  sharedWithOthers,
  sharesAVolume,
  type Volume,
  type VolumeChoice,
  volumeInputs,
  withMount,
} from "./volumes";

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

const builder = { id: "svcbuilder000001", name: "builder" };
const worker = { id: "svcworker0000001", name: "worker" };

const choice = (over: Partial<VolumeChoice>): VolumeChoice => ({
  ownerServiceId: builder.id,
  ownerName: builder.name,
  name: "jobs",
  mountPath: "/srv/jobs",
  mounted: false,
  blockedBy: null,
  ...over,
});

describe("volumes", () => {
  test("setVolumes input keeps named volumes and leaves file mounts out", () => {
    const list = [vol({}), vol({ id: "v000000000000002", name: "app.yml", mountPath: "/app.yml", kind: "file", readOnly: true })];
    expect(volumeInputs(list)).toEqual([{ name: "data", mountPath: "/data", readOnly: false }]);
  });

  test("a volume mounted from another service keeps its owner in the list, so saving another change does not drop it", () => {
    const list = [vol({}), vol({ id: "v000000000000002", name: "jobs", mountPath: "/jobs", readOnly: true, owner: builder })];
    expect(volumeInputs(list)).toEqual([
      { name: "data", mountPath: "/data", readOnly: false },
      { name: "jobs", mountPath: "/jobs", readOnly: true, ownerServiceId: builder.id },
    ]);
  });

  test("mounting another service's volume sends the existing list plus the new mount with its owner", () => {
    const list = [vol({}), vol({ id: "v000000000000002", name: "cache", mountPath: "/cache", owner: worker })];
    expect(withMount(list, choice({}), { mountPath: "/work/jobs", readOnly: true })).toEqual([
      { name: "data", mountPath: "/data", readOnly: false },
      { name: "cache", mountPath: "/cache", readOnly: false, ownerServiceId: worker.id },
      { name: "jobs", mountPath: "/work/jobs", readOnly: true, ownerServiceId: builder.id },
    ]);
  });

  test("a new volume needs a valid unique name and a free absolute path", () => {
    const list = [vol({})];
    expect(checkNewVolume({ name: "uploads", mountPath: "/app/uploads", readOnly: false }, list)).toBeNull();
    expect(checkNewVolume({ name: "Uploads", mountPath: "/u", readOnly: false }, list)).toBe("nameFormat");
    expect(checkNewVolume({ name: "data", mountPath: "/u", readOnly: false }, list)).toBe("nameTaken");
    expect(checkNewVolume({ name: "u", mountPath: "u", readOnly: false }, list)).toBe("pathFormat");
    expect(checkNewVolume({ name: "u", mountPath: "/data/", readOnly: false }, list)).toBe("pathTaken");
  });

  test("a mount path starts with / and is not taken", () => {
    const list = [vol({}), vol({ id: "v000000000000002", name: "app.yml", mountPath: "/app.yml", kind: "file" })];
    expect(checkMountPath("/srv/jobs", list)).toBeNull();
    expect(checkMountPath("srv/jobs", list)).toBe("pathFormat");
    expect(checkMountPath("/data//", list)).toBe("pathTaken");
    expect(checkMountPath("/app.yml", list)).toBe("pathTaken");
  });

  test("a choice is blocked when the panel says so, when it is mounted already, or when its name is taken here", () => {
    const list = [vol({})];
    expect(choiceBlock(choice({}), list)).toBeNull();
    expect(choiceBlock(choice({ blockedBy: "otherNode" }), list)).toBe("otherNode");
    expect(choiceBlock(choice({ mounted: true }), [vol({ name: "jobs", owner: builder })])).toBe("mounted");
    // A mount of the same name from another owner clashes too: setVolumes matches by name.
    expect(choiceBlock(choice({}), [vol({ name: "jobs", owner: worker })])).toBe("nameTaken");
    expect(choiceBlock(choice({ name: "data" }), list)).toBe("nameTaken");
  });

  test("every reason reads as one line naming the owner where it helps", () => {
    const c = choice({});
    expect(choiceBlockText("otherNode", c)).toBe("builder runs on another node. Move this service to builder's node first.");
    expect(choiceBlockText("access", c)).toBe("You cannot change builder, so you cannot mount its volumes.");
    expect(choiceBlockText("nameTaken", c)).toBe("This service has a volume named jobs already.");
    for (const block of ["mounted", "otherNode", "placements", "access", "kind", "nameTaken"] as const) {
      const text = choiceBlockText(block, c);
      expect(text).not.toContain("{");
      expect(text).toBe(t(`serviceStorage.mount.blocked.${block}`, { owner: "builder", name: "jobs" }));
    }
  });

  test("choices group by owner in the panel's order", () => {
    const groups = groupChoices([
      choice({ name: "jobs" }),
      choice({ ownerServiceId: worker.id, ownerName: worker.name, name: "cache" }),
      choice({ name: "artifacts" }),
    ]);
    expect(groups.map((g) => [g.ownerName, g.choices.map((c) => c.name)])).toEqual([
      ["builder", ["jobs", "artifacts"]],
      ["worker", ["cache"]],
    ]);
  });

  test("removing a mounted volume only unmounts it; an own volume others mount waits; the rest deletes the data", () => {
    expect(removalOf(vol({ owner: builder, sharedWith: [builder] }))).toBe("unmount");
    expect(removalOf(vol({ sharedWith: [worker] }))).toBe("inUse");
    expect(removalOf(vol({}))).toBe("delete");
  });

  test("Shared with leaves out the owner, which the From chip names", () => {
    expect(sharedWithOthers(vol({ owner: builder, sharedWith: [builder, worker] }))).toEqual([worker]);
    expect(sharedWithOthers(vol({ sharedWith: [worker] }))).toEqual([worker]);
  });

  test("the user note shows once a folder is seen by two services", () => {
    expect(sharesAVolume([vol({})])).toBe(false);
    expect(sharesAVolume([vol({ sharedWith: [worker] })])).toBe(true);
    expect(sharesAVolume([vol({ owner: builder })])).toBe(true);
    // A panel before 0.2.30 sends no owner: an own volume.
    expect(sharesAVolume([{ ...vol({}), owner: undefined } as unknown as Volume])).toBe(false);
  });
});
