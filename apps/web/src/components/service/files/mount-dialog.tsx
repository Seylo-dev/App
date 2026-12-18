// "Mount from another service" on the Storage tab: the volumes of the
// project's other app and cron services (services.volumeChoices) by owner,
// the ones that cannot be mounted here disabled with why, a mount path
// (the owner's to start with) and Read only. Saving sends the whole list
// to services.setVolumes with the new mount's ownerServiceId; the panel's
// refusal shows under the form as it comes.

import { services } from "@seylo/ops";
import { useOp, useOpMutation } from "@seylo/ops/react";
import { Button } from "@seylo/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@seylo/ui/components/dialog";
import { EmptyState } from "@seylo/ui/components/empty-state";
import { Input } from "@seylo/ui/components/input";
import { RadioCard, RadioGroup } from "@seylo/ui/components/radio-group";
import { LoadingRegion, Skeleton, SkeletonText } from "@seylo/ui/components/skeleton";
import { Switch } from "@seylo/ui/components/switch";
import { toast } from "@seylo/ui/components/toast";
import { Link } from "@tanstack/react-router";
import { type FormEvent, useEffect, useId, useState } from "react";
import { t } from "../../../i18n/t";
import { Field, ToggleRow } from "../field";
import { useInvalidate } from "../invalidate";
import { moveCardId } from "../move-card-id";
import { MutationError, OpErrorNote, retryOp } from "../op-state";
import type { ServiceDetail } from "../use-service";
import {
  checkMountPath,
  choiceBlock,
  choiceBlockText,
  choiceKey,
  groupChoices,
  type Volume,
  type VolumeChoice,
  withMount,
} from "./volumes";

export function MountDialog({
  service,
  volumes,
  open,
  onOpenChange,
}: {
  service: ServiceDetail;
  volumes: readonly Volume[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const id = useId();
  const choices = useOp(services.volumeChoices, { serviceId: service.id }, { enabled: open, retry: retryOp });
  const [picked, setPicked] = useState<string | null>(null);
  const [mountPath, setMountPath] = useState("");
  const [readOnly, setReadOnly] = useState(false);
  const [touched, setTouched] = useState(false);
  const invalidate = useInvalidate();
  const save = useOpMutation(services.setVolumes, {
    onSuccess: () => {
      invalidate(services.get, services.volumeChoices);
      toast.success(t("serviceStorage.mount.saved"));
      onOpenChange(false);
    },
  });
  const { reset } = save;
  // Every opening starts over: nothing picked, no error from the last try.
  useEffect(() => {
    if (!open) return;
    setPicked(null);
    setMountPath("");
    setReadOnly(false);
    setTouched(false);
    reset();
  }, [open, reset]);

  const list = choices.data?.choices ?? [];
  const choice = list.find((c) => choiceKey(c) === picked && choiceBlock(c, volumes) === null) ?? null;
  const path = mountPath.trim();
  const problem = choice ? checkMountPath(path, volumes) : null;
  const pick = (key: string) => {
    const next = list.find((c) => choiceKey(c) === key);
    if (!next) return;
    setPicked(key);
    // Where the owner sees it, as a start: most images look in the same place.
    setMountPath(next.mountPath);
    setTouched(false);
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    setTouched(true);
    if (!choice || problem) return;
    save.mutate({ serviceId: service.id, volumes: withMount(volumes, choice, { mountPath: path, readOnly }) });
  };
  const otherNode = list.some((c) => !c.mounted && c.blockedBy === "otherNode");

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="top-[8%] max-h-[84vh] max-w-xl overflow-y-auto">
        <form onSubmit={submit} className="flex flex-col gap-4" aria-label={t("serviceStorage.mount.title")}>
          <div className="flex flex-col gap-1">
            <DialogTitle>{t("serviceStorage.mount.title")}</DialogTitle>
            <DialogDescription>{t("serviceStorage.mount.description")}</DialogDescription>
          </div>
          {choices.isError ? (
            <OpErrorNote error={choices.error} />
          ) : !choices.data ? (
            <LoadingRegion label={t("common.loading")} className="flex flex-col gap-2">
              <SkeletonText className="w-24 text-xs" />
              <Skeleton className="h-[58px]" />
              <Skeleton className="h-[58px]" />
            </LoadingRegion>
          ) : list.length === 0 ? (
            <EmptyState compact title={t("serviceStorage.mount.empty")} />
          ) : (
            <div className="flex flex-col gap-3">
              <RadioGroup
                value={picked ?? ""}
                onValueChange={pick}
                aria-label={t("serviceStorage.mount.list")}
                className="flex flex-col gap-3"
              >
                {groupChoices(list).map((group) => (
                  <div key={group.ownerServiceId} className="flex flex-col gap-1.5">
                    <span className="text-xs font-medium text-muted-foreground">{group.ownerName}</span>
                    {group.choices.map((c) => (
                      <ChoiceCard key={choiceKey(c)} choice={c} volumes={volumes} />
                    ))}
                  </div>
                ))}
              </RadioGroup>
              {otherNode && (
                <Link
                  to="/p/$projectId/s/$serviceId/advanced"
                  params={{ projectId: service.projectId, serviceId: service.id }}
                  hash={moveCardId}
                  onClick={() => onOpenChange(false)}
                  className="self-start text-[13px] font-medium text-link"
                >
                  {t("serviceStorage.mount.moveFirst")}
                </Link>
              )}
            </div>
          )}

          {choice && (
            <div className="flex flex-col gap-3 border-t border-divider pt-4">
              <Field label={t("serviceStorage.mount.mountPath")} htmlFor={`${id}-path`}>
                <Input
                  id={`${id}-path`}
                  className="font-mono"
                  value={mountPath}
                  onChange={(e) => setMountPath(e.target.value)}
                  placeholder={choice.mountPath}
                />
              </Field>
              <ToggleRow
                title={t("serviceStorage.mount.readOnly")}
                description={t("serviceStorage.mount.readOnlyHint")}
                control={<Switch checked={readOnly} onCheckedChange={setReadOnly} aria-label={t("serviceStorage.mount.readOnly")} />}
              />
            </div>
          )}
          {touched && !choice && list.length > 0 && (
            <p role="alert" className="m-0 text-[13px] text-chip-red-fg">
              {t("serviceStorage.mount.pick")}
            </p>
          )}
          {touched && problem && (
            <p role="alert" className="m-0 text-[13px] text-chip-red-fg">
              {t(`serviceStorage.add.problem.${problem}`)}
            </p>
          )}
          <MutationError error={save.error} />
          {list.length > 0 && <p className="m-0 text-[12.5px] text-muted-foreground">{t("serviceStorage.users")}</p>}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <span className="mr-auto text-xs text-muted-foreground">{t("serviceStorage.mount.nextDeploy")}</span>
            <Button onClick={() => onOpenChange(false)}>{t("service.cancel")}</Button>
            <Button type="submit" variant="primary" disabled={save.isPending || !choices.data || list.length === 0}>
              {t("serviceStorage.mount.submit")}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ChoiceCard({ choice, volumes }: { choice: VolumeChoice; volumes: readonly Volume[] }) {
  const block = choiceBlock(choice, volumes);
  return (
    <RadioCard
      value={choiceKey(choice)}
      disabled={block !== null}
      // Dimmed less than the kit's disabled look: the reason has to stay readable.
      className="disabled:opacity-75"
      title={<span className="font-mono">{choice.name}</span>}
      description={
        block ? choiceBlockText(block, choice) : t("serviceStorage.mount.mountedAt", { path: choice.mountPath, owner: choice.ownerName })
      }
    />
  );
}
