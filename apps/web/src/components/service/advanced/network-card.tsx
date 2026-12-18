// The Advanced tab's Network card: the project network or none at all
// (services.setNetwork), what none means, and that it applies on the next
// deploy (a notice while the running version still has the other one).
// The panel refuses none while the service has something that needs a
// network; that refusal is listed in plain words. A compose member's
// network comes from network_mode in its stack's file, so the card only
// shows it; databases, Boxes, stacks and the panel do not get the card.

import { services } from "@seylo/ops";
import { useOpMutation } from "@seylo/ops/react";
import { Callout } from "@seylo/ui/components/alert";
import { Button } from "@seylo/ui/components/button";
import { RadioCard, RadioGroup } from "@seylo/ui/components/radio-group";
import { SectionCard } from "@seylo/ui/components/section-card";
import { toast } from "@seylo/ui/components/toast";
import { IconNetwork, IconNetworkOff } from "@tabler/icons-react";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { t } from "../../../i18n/t";
import { useInvalidate } from "../invalidate";
import { type NetworkMode, networkLock, pendingNetwork, refusedFor } from "../network";
import { MutationError } from "../op-state";
import type { ServiceDetail } from "../use-service";

const modes = ["project", "none"] as const satisfies readonly NetworkMode[];

export function NetworkCard({ service }: { service: ServiceDetail }) {
  const lock = networkLock(service);
  const saved: NetworkMode = service.network ?? "project";
  const [network, setNetwork] = useState<NetworkMode>(saved);
  const invalidate = useInvalidate();
  const save = useOpMutation(services.setNetwork, {
    onSuccess: () => {
      invalidate(services.get);
      toast.success(t("service.saved"));
    },
  });
  if (lock === "kind") return null;
  const member = lock === "member";
  const pending = pendingNetwork(service);
  const blockers = refusedFor(save.error);

  return (
    <SectionCard
      title={t("serviceAdvanced.network.title")}
      description={t("serviceAdvanced.network.description")}
      footer={
        member ? undefined : (
          <>
            <Button
              size="sm"
              variant="primary"
              disabled={save.isPending || network === saved}
              onClick={() => save.mutate({ serviceId: service.id, network })}
            >
              {t("service.save")}
            </Button>
            <span>{t("serviceAdvanced.nextDeploy")}</span>
            {!blockers && <MutationError error={save.error} />}
          </>
        )
      }
    >
      <RadioGroup
        value={member ? saved : network}
        onValueChange={(v) => {
          setNetwork(v as NetworkMode);
          save.reset();
        }}
        disabled={member}
        aria-label={t("serviceAdvanced.network.label")}
        className="grid gap-2 md:grid-cols-2"
      >
        {modes.map((m) => (
          <RadioCard
            key={m}
            value={m}
            className="items-start"
            icon={m === "project" ? <IconNetwork size={18} /> : <IconNetworkOff size={18} />}
            title={t(`serviceAdvanced.network.${m}`)}
            description={t(`serviceAdvanced.network.${m}Hint`)}
          />
        ))}
      </RadioGroup>
      {member && service.parentId && (
        <p className="m-0 text-[12.5px] text-muted-foreground">
          {t("serviceAdvanced.network.member")}{" "}
          <Link
            to="/p/$projectId/s/$serviceId/source"
            params={{ projectId: service.projectId, serviceId: service.parentId }}
            className="font-medium text-link"
          >
            {t("serviceAdvanced.network.memberLink")}
          </Link>
        </p>
      )}
      {pending && <Callout tone="info">{t(`serviceAdvanced.network.pending.${pending}`)}</Callout>}
      {blockers && (
        <Callout tone="danger" title={t("serviceAdvanced.network.inUse")}>
          <ul className="m-0 flex list-disc flex-col gap-0.5 pl-4">
            {blockers.map((b) => (
              <li key={b}>{t(`serviceAdvanced.network.blockers.${b}`)}</li>
            ))}
          </ul>
        </Callout>
      )}
    </SectionCard>
  );
}
