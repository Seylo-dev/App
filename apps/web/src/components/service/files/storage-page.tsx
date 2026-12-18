// The Storage tab: the service's volumes and file mounts from services.get,
// each with a Files button, plus adding and removing named volumes through
// services.setVolumes (applies on the next deploy; a removed volume's data
// is deleted then). File mounts and compose members are shown read only.
// A volume can also be another service's folder mounted here (Mount from
// another service, mount-dialog.tsx): its row says where it comes from,
// removing it only unmounts it, and an own volume others mount waits until
// they unmount it.

import { services } from "@seylo/ops";
import { useOpMutation } from "@seylo/ops/react";
import { Button } from "@seylo/ui/components/button";
import { Card } from "@seylo/ui/components/card";
import { Chip, chipVariants } from "@seylo/ui/components/chip";
import { ConfirmDialog } from "@seylo/ui/components/confirm-dialog";
import { EmptyState } from "@seylo/ui/components/empty-state";
import { Input } from "@seylo/ui/components/input";
import { Switch } from "@seylo/ui/components/switch";
import { toast } from "@seylo/ui/components/toast";
import { cn } from "@seylo/ui/lib/utils";
import { IconFile, IconFolder, IconFolderOpen, IconFolderShare, IconPlus, IconTrash } from "@tabler/icons-react";
import { Link } from "@tanstack/react-router";
import { type FormEvent, useId, useState } from "react";
import { t } from "../../../i18n/t";
import { Field } from "../field";
import { useInvalidate } from "../invalidate";
import { MutationError } from "../op-state";
import type { ServiceDetail } from "../use-service";
import { FilesDialog } from "./files-dialog";
import { MountDialog } from "./mount-dialog";
import { checkNewVolume, ownerOf, removalOf, sharedWithOthers, sharesAVolume, type Volume, volumeInputs, volumesOf } from "./volumes";

export function StoragePage({ service }: { service: ServiceDetail }) {
  const volumes = volumesOf(service);
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [mounting, setMounting] = useState(false);
  const [removing, setRemoving] = useState<Volume | null>(null);
  const invalidate = useInvalidate();
  const save = useOpMutation(services.setVolumes, {
    onSuccess: () => {
      invalidate(services.get);
      toast.success(t("serviceStorage.savedNextDeploy"));
    },
  });
  const multiNode = service.placements.length > 1;
  // A stack's volumes come from its compose file, and members follow it.
  const editable = service.kind !== "compose" && service.parentId === null;
  // Only apps and cron services share volumes (services.volumeChoices).
  const canMount = editable && (service.kind === "app" || service.kind === "cron");
  const removal = removing ? removalOf(removing) : null;
  const removingOwner = removing ? ownerOf(removing) : null;

  return (
    <>
      <Card aria-label={t("serviceStorage.title")} className="gap-0 overflow-hidden p-0">
        <div className="flex flex-wrap items-center gap-2.5 px-5 pt-4 pb-3.5">
          <h2 className="m-0 text-[15px] font-semibold">{t("serviceStorage.title")}</h2>
          <span className="text-[12.5px] text-muted-foreground">{t("serviceStorage.subtitle")}</span>
          {editable && !adding && (
            <span className="ml-auto flex flex-wrap items-center gap-2">
              {canMount && (
                <Button size="sm" onClick={() => setMounting(true)} disabled={multiNode}>
                  <IconFolderShare size={14} />
                  {t("serviceStorage.mount.button")}
                </Button>
              )}
              <Button size="sm" variant="primary" onClick={() => setAdding(true)} disabled={multiNode}>
                <IconPlus size={14} />
                {t("serviceStorage.add.button")}
              </Button>
            </span>
          )}
        </div>
        {adding && (
          <AddVolume
            existing={volumes}
            pending={save.isPending}
            error={save.error}
            onCancel={() => {
              setAdding(false);
              save.reset();
            }}
            onAdd={(v) =>
              save.mutate({ serviceId: service.id, volumes: [...volumeInputs(volumes), v] }, { onSuccess: () => setAdding(false) })
            }
          />
        )}
        {volumes.length === 0
          ? !adding && (
              <div className="border-t border-divider">
                <EmptyState compact title={t("serviceStorage.empty")} description={t("serviceStorage.emptyHint")} />
              </div>
            )
          : volumes.map((v) => (
              <VolumeRow
                key={v.id}
                projectId={service.projectId}
                volume={v}
                onFiles={() => setOpen(v.name)}
                onRemove={editable && v.kind === "volume" ? () => setRemoving(v) : undefined}
              />
            ))}
        {sharesAVolume(volumes) && (
          <div className="border-t border-divider bg-raised px-5 py-2.5 text-xs text-muted-foreground">{t("serviceStorage.users")}</div>
        )}
        {multiNode && (
          <div className="border-t border-divider bg-raised px-5 py-2.5 text-xs text-muted-foreground">
            {editable ? t("serviceStorage.multiNode") : t("serviceStorage.perNode")}
          </div>
        )}
        {!editable && (
          <div className="border-t border-divider bg-raised px-5 py-2.5 text-xs text-muted-foreground">
            {t("serviceStorage.fromCompose")}
          </div>
        )}
      </Card>
      <FilesDialog service={service} volume={open} onClose={() => setOpen(null)} />
      {canMount && <MountDialog service={service} volumes={volumes} open={mounting} onOpenChange={setMounting} />}
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(o) => !o && setRemoving(null)}
        title={
          removal === "unmount"
            ? t("serviceStorage.unmount.title", { name: removing?.name ?? "" })
            : t("serviceStorage.remove.title", { name: removing?.name ?? "" })
        }
        description={
          removal === "unmount"
            ? t("serviceStorage.unmount.body", { owner: removingOwner?.name ?? "" })
            : removal === "inUse"
              ? undefined
              : t("serviceStorage.remove.body")
        }
        confirmLabel={removal === "unmount" ? t("serviceStorage.unmount.confirm") : t("serviceStorage.remove.confirm")}
        // Unmounting keeps the data: no name to type. An own volume others mount cannot go yet.
        confirmText={removal === "delete" ? removing?.name : undefined}
        confirmDisabled={removal === "inUse"}
        destructive={removal !== "unmount"}
        onConfirm={async () => {
          if (!removing) return;
          await save.mutateAsync({ serviceId: service.id, volumes: volumeInputs(volumes.filter((v) => v.id !== removing.id)) });
        }}
      >
        {removal === "inUse" && removing && (
          <div className="flex flex-col gap-1.5 text-[13px] leading-relaxed text-ink-strong">
            <span>{t("serviceStorage.remove.inUse")}</span>
            <ul className="m-0 flex list-disc flex-col gap-0.5 pl-5">
              {removing.sharedWith.map((s) => (
                <li key={s.id}>
                  <Link
                    to="/p/$projectId/s/$serviceId/storage"
                    params={{ projectId: service.projectId, serviceId: s.id }}
                    onClick={() => setRemoving(null)}
                    className="font-medium text-link"
                  >
                    {s.name}
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        )}
      </ConfirmDialog>
    </>
  );
}

function AddVolume({
  existing,
  pending,
  error,
  onAdd,
  onCancel,
}: {
  existing: readonly Volume[];
  pending: boolean;
  error: unknown;
  onAdd: (v: { name: string; mountPath: string; readOnly: boolean }) => void;
  onCancel: () => void;
}) {
  const id = useId();
  const [name, setName] = useState("");
  const [mountPath, setMountPath] = useState("");
  const [readOnly, setReadOnly] = useState(false);
  const [touched, setTouched] = useState(false);
  const volume = { name: name.trim(), mountPath: mountPath.trim(), readOnly };
  const problem = checkNewVolume(volume, existing);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    setTouched(true);
    if (!problem) onAdd(volume);
  };

  return (
    <form
      onSubmit={submit}
      aria-label={t("serviceStorage.add.title")}
      className="flex flex-col gap-3 border-t border-divider bg-raised px-5 py-4"
    >
      <div className="flex flex-wrap items-end gap-3">
        <Field label={t("serviceStorage.add.name")} htmlFor={`${id}-name`} className="w-48">
          <Input
            id={`${id}-name`}
            className="font-mono"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="data"
            autoFocus
          />
        </Field>
        <Field label={t("serviceStorage.add.mountPath")} htmlFor={`${id}-path`} className="min-w-56 flex-1">
          <Input
            id={`${id}-path`}
            className="font-mono"
            value={mountPath}
            onChange={(e) => setMountPath(e.target.value)}
            placeholder="/app/data"
          />
        </Field>
        <span className="flex h-[38px] items-center gap-2 text-[13px] text-ink-strong">
          <Switch id={`${id}-ro`} checked={readOnly} onCheckedChange={setReadOnly} />
          <label htmlFor={`${id}-ro`}>{t("serviceStorage.add.readOnly")}</label>
        </span>
      </div>
      {touched && problem && (
        <p role="alert" className="m-0 text-[13px] text-chip-red-fg">
          {t(`serviceStorage.add.problem.${problem}`)}
        </p>
      )}
      <MutationError error={error} />
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" size="sm" variant="primary" disabled={pending}>
          {t("serviceStorage.add.submit")}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
          {t("serviceStorage.add.cancel")}
        </Button>
        <span className="text-xs text-muted-foreground">{t("serviceStorage.add.nextDeploy")}</span>
      </div>
    </form>
  );
}

function VolumeRow({
  projectId,
  volume: v,
  onFiles,
  onRemove,
}: {
  projectId: string;
  volume: Volume;
  onFiles: () => void;
  onRemove?: () => void;
}) {
  const owner = ownerOf(v);
  const Icon = v.kind === "file" ? IconFile : owner ? IconFolderShare : IconFolder;
  const others = sharedWithOthers(v);
  return (
    <div className="flex flex-wrap items-center gap-3 border-t border-divider px-5 py-3" data-volume={v.name}>
      <span
        aria-hidden="true"
        className="flex size-8 shrink-0 items-center justify-center rounded-control bg-chip-blue-bg text-chip-blue-fg"
      >
        <Icon size={15} stroke={2} />
      </span>
      <span className="flex min-w-0 flex-col gap-0.5">
        <b className="text-[13.5px] font-semibold">{v.name}</b>
        <span className="font-mono text-xs text-muted-foreground">{v.mountPath}</span>
        {owner && <span className="text-xs text-muted-foreground">{t("serviceStorage.ownerNote", { name: owner.name })}</span>}
      </span>
      <Chip tone="gray">{t(`serviceStorage.kind.${v.kind}`)}</Chip>
      {v.readOnly && <Chip tone="amber">{t("serviceStorage.readOnly")}</Chip>}
      {owner && (
        <Link
          to="/p/$projectId/s/$serviceId/storage"
          params={{ projectId, serviceId: owner.id }}
          className={cn(chipVariants({ tone: "blue" }), "hover:underline")}
        >
          {t("serviceStorage.owner", { name: owner.name })}
        </Link>
      )}
      {others.length > 0 && <Chip tone="violet">{t("serviceStorage.sharedWith", { names: others.map((s) => s.name).join(", ") })}</Chip>}
      <span className="ml-auto flex items-center gap-1.5">
        <Button size="sm" onClick={onFiles}>
          <IconFolderOpen size={14} />
          {t("serviceStorage.files.button")}
        </Button>
        {onRemove && (
          <Button
            size="icon"
            variant="ghost"
            className="size-8"
            aria-label={owner ? t("serviceStorage.unmount.button", { name: v.name }) : t("serviceStorage.remove.button", { name: v.name })}
            onClick={onRemove}
          >
            <IconTrash size={15} />
          </Button>
        )}
      </span>
    </div>
  );
}
