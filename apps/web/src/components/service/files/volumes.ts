// A service's volumes (ServiceDetail.volumes) and the edits the Storage tab
// makes through services.setVolumes, which replaces the whole list of named
// volumes (file mounts are not part of it and stay as they are). A volume
// with an owner is another service's folder mounted here too
// (ownerServiceId): its data, backups and Files stay with the owner, and
// leaving it out of the list only unmounts it.

import { type OpOutput, services } from "@seylo/ops";
import { t } from "../../../i18n/t";
import type { ServiceDetail } from "../use-service";

export type Volume = ServiceDetail["volumes"][number];
export type VolumeInput = { name: string; mountPath: string; readOnly: boolean; ownerServiceId?: string };
export type VolumeChoice = OpOutput<typeof services.volumeChoices>["choices"][number];

export function volumesOf(service: Pick<ServiceDetail, "volumes">): Volume[] {
  return service.volumes ?? [];
}

/** The service whose folder this is, when it is not this service's own; null for its own. */
export function ownerOf(volume: Volume): Volume["owner"] {
  return volume.owner ?? null;
}

/** The named volumes as setVolumes takes them: one mounted from another service keeps its ownerServiceId. */
export function volumeInputs(volumes: readonly Volume[]): VolumeInput[] {
  return volumes
    .filter((v) => v.kind === "volume")
    .map((v) => {
      const owner = ownerOf(v);
      return { name: v.name, mountPath: v.mountPath, readOnly: v.readOnly, ...(owner ? { ownerServiceId: owner.id } : {}) };
    });
}

/** The list setVolumes takes to mount another service's volume here as well. */
export function withMount(
  volumes: readonly Volume[],
  choice: VolumeChoice,
  mount: { mountPath: string; readOnly: boolean },
): VolumeInput[] {
  return [
    ...volumeInputs(volumes),
    { name: choice.name, mountPath: mount.mountPath, readOnly: mount.readOnly, ownerServiceId: choice.ownerServiceId },
  ];
}

/** The other services that mount the same folder, the owner left out (a "From" chip names it). */
export function sharedWithOthers(volume: Volume): Volume["sharedWith"] {
  const owner = ownerOf(volume);
  return volume.sharedWith.filter((s) => s.id !== owner?.id);
}

const namePattern = new RegExp(services.VolumeName.pattern ?? "^[a-z0-9][a-z0-9_.-]*$");

export type VolumeProblem = "nameFormat" | "nameTaken" | "pathFormat" | "pathTaken";

const trimSlashes = (path: string) => path.replace(/\/+$/, "");

/** What is wrong with a mount path next to the existing mounts, or null. */
export function checkMountPath(mountPath: string, existing: readonly Volume[]): "pathFormat" | "pathTaken" | null {
  if (!mountPath.startsWith("/") || mountPath.length > 500) return "pathFormat";
  if (existing.some((v) => trimSlashes(v.mountPath) === trimSlashes(mountPath))) return "pathTaken";
  return null;
}

/** What is wrong with a new volume next to the existing ones, or null. */
export function checkNewVolume(volume: VolumeInput, existing: readonly Volume[]): VolumeProblem | null {
  if (!namePattern.test(volume.name) || volume.name.length > 60) return "nameFormat";
  if (existing.some((v) => v.name === volume.name)) return "nameTaken";
  return checkMountPath(volume.mountPath, existing);
}

/** Why a choice cannot be mounted here: the panel's blockedBy, already mounted, or a name this service uses. */
export type ChoiceBlock = NonNullable<VolumeChoice["blockedBy"]> | "mounted";

export function choiceBlock(choice: VolumeChoice, existing: readonly Volume[]): ChoiceBlock | null {
  if (choice.mounted) return "mounted";
  if (choice.blockedBy) return choice.blockedBy;
  // setVolumes matches by name: another mount of that name here (one of another owner too) would clash.
  if (existing.some((v) => v.name === choice.name)) return "nameTaken";
  return null;
}

/** One line on why a choice cannot be picked. */
export function choiceBlockText(block: ChoiceBlock, choice: VolumeChoice): string {
  const params = { owner: choice.ownerName, name: choice.name };
  return t(`serviceStorage.mount.blocked.${block}`, params);
}

export function choiceKey(choice: Pick<VolumeChoice, "ownerServiceId" | "name">): string {
  return `${choice.ownerServiceId}/${choice.name}`;
}

/** The choices by owner, in the order the panel listed them. */
export function groupChoices(choices: readonly VolumeChoice[]): { ownerServiceId: string; ownerName: string; choices: VolumeChoice[] }[] {
  const groups = new Map<string, { ownerServiceId: string; ownerName: string; choices: VolumeChoice[] }>();
  for (const choice of choices) {
    const group = groups.get(choice.ownerServiceId) ?? { ownerServiceId: choice.ownerServiceId, ownerName: choice.ownerName, choices: [] };
    group.choices.push(choice);
    groups.set(choice.ownerServiceId, group);
  }
  return [...groups.values()];
}

/**
 * What removing a volume from this service does: unmount another
 * service's folder (its data stays with the owner), wait until the other
 * services that mount this one's own folder unmount it (the panel refuses
 * the removal meanwhile), or delete it with its data.
 */
export function removalOf(volume: Volume): "unmount" | "inUse" | "delete" {
  if (ownerOf(volume)) return "unmount";
  return volume.sharedWith.length > 0 ? "inUse" : "delete";
}

/** Whether any volume of the service is a folder another service sees too (its own lent out, or one mounted from another). */
export function sharesAVolume(volumes: readonly Volume[]): boolean {
  return volumes.some((v) => v.kind === "volume" && (ownerOf(v) !== null || v.sharedWith.length > 0));
}
