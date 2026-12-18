// The Domains tab (Domains.dc.html): the domain list with DNS help, then
// IP:port access, maintenance pages, the visitor country header and dev
// access. A compose stack or a
// cron service takes no domains: it shows this tab only for the domains it
// has from before (service-tabs.ts), each saying where it belongs, with
// nothing to add. A service without a network (services.setNetwork none)
// takes no domains, IP:port access, timed exposes or tunnel: Add and the
// switches that open them are off, with a line saying why.

import { domains } from "@seylo/ops";
import { useOp, useOpMutation } from "@seylo/ops/react";
import { Button } from "@seylo/ui/components/button";
import { Card } from "@seylo/ui/components/card";
import { EmptyState } from "@seylo/ui/components/empty-state";
import { IconPlus, IconWorld } from "@tabler/icons-react";
import { useState } from "react";
import { t } from "../../../i18n/t";
import { useInvalidate } from "../invalidate";
import { hasNoNetwork } from "../network";
import { NoNetworkNote } from "../no-network-note";
import { MutationError, OpErrorNote, retryOp } from "../op-state";
import { RowsSkeleton } from "../service-skeletons";
import type { ServiceDetail } from "../use-service";
import { CountryHeaderCard, DevAccessCard, FirstRunCard, MaintenanceCard } from "./access-cards";
import { toastAutoAdded } from "./added-toast";
import { AccessRulesSheet, AddDomainDialog, CertificateDialog, RoutingDialog } from "./domain-dialogs";
import { type DomainDialog, DomainRow } from "./domain-row";

export function DomainsPage({ service }: { service: ServiceDetail }) {
  const list = useOp(domains.list, { serviceId: service.id }, { retry: retryOp });
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<{ id: string; dialog: DomainDialog } | null>(null);
  const invalidate = useInvalidate();
  const addAuto = useOpMutation(domains.addAuto, {
    onSuccess: (domain) => {
      invalidate(domains.list);
      toastAutoAdded(domain);
    },
  });
  const rows = list.data?.domains ?? [];
  const current = editing ? rows.find((d) => d.id === editing.id) : undefined;
  // A stack or a cron service: only its leftover domains, to remove.
  const takesDomains = service.kind !== "compose" && service.kind !== "cron";
  // Without a network nothing can reach it: the panel refuses new domains (noNetwork).
  const noNetwork = hasNoNetwork(service);
  const suggestion = takesDomains && !noNetwork ? list.data?.autoDomainSuggestion : null;
  const hasAuto = rows.some((d) => d.auto);

  return (
    <>
      <Card aria-label={t("serviceDomains.title")} className="gap-0 overflow-hidden p-0">
        <div className="flex flex-wrap items-center gap-2.5 px-5 pt-4 pb-3.5">
          <h2 className="m-0 text-[15px] font-semibold">{t("serviceDomains.title")}</h2>
          <span className="text-[12.5px] text-muted-foreground">{t("serviceDomains.subtitle")}</span>
          {takesDomains && (
            <Button
              size="sm"
              variant="primary"
              className="ml-auto"
              onClick={() => setAdding(true)}
              disabled={noNetwork}
              title={noNetwork ? t("serviceDomains.noNetwork.add") : undefined}
            >
              <IconPlus size={14} />
              {t("serviceDomains.add")}
            </Button>
          )}
        </div>
        {takesDomains && noNetwork && (
          <div className="border-t border-divider bg-raised px-5 py-2.5">
            <NoNetworkNote service={service} text={t("serviceDomains.noNetwork.domains")} className="text-xs" />
          </div>
        )}
        {list.isPending ? (
          <RowsSkeleton rows={3} lead="dot" lines={1} width="w-72" />
        ) : list.isError ? (
          <div className="border-t border-divider px-5 py-4">
            <OpErrorNote error={list.error} />
          </div>
        ) : (
          <>
            {rows.map((d) => (
              <DomainRow
                key={d.id}
                projectId={service.projectId}
                serviceId={service.id}
                serviceName={service.name}
                domain={d}
                onEdit={(dialog) => setEditing({ id: d.id, dialog })}
              />
            ))}
            {suggestion && !hasAuto && (
              <div className="flex flex-wrap items-center gap-3 border-t border-divider px-5 py-3">
                <span
                  aria-hidden="true"
                  className="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-muted-foreground"
                >
                  <IconWorld size={14} stroke={2} />
                </span>
                <span className="font-mono text-[13px] text-muted-foreground">https://{suggestion}</span>
                <span className="text-xs text-muted-foreground">{t("serviceDomains.autoHint")}</span>
                <Button
                  size="sm"
                  className="ml-auto"
                  disabled={addAuto.isPending}
                  onClick={() => addAuto.mutate({ serviceId: service.id })}
                >
                  {t("serviceDomains.addAuto")}
                </Button>
                <MutationError error={addAuto.error} />
              </div>
            )}
            {rows.length === 0 && !suggestion && !noNetwork && (
              <div className="border-t border-divider">
                <EmptyState compact title={t("serviceDomains.empty")} description={t("serviceDomains.emptyHint")} />
              </div>
            )}
          </>
        )}
      </Card>
      {takesDomains && (
        <>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(240px,1fr))] gap-4">
            <FirstRunCard service={service} />
            <MaintenanceCard service={service} />
            <CountryHeaderCard service={service} />
          </div>
          <DevAccessCard service={service} />
        </>
      )}
      <AddDomainDialog
        service={service}
        open={adding}
        onOpenChange={setAdding}
        // The panel makes the first routed domain primary: the same rule the dialog shows.
        becomesPrimary={list.data !== undefined && !list.data.domains.some((d) => d.primary)}
      />
      {current && editing?.dialog === "routing" && (
        <RoutingDialog service={service} domain={current} onOpenChange={() => setEditing(null)} />
      )}
      {current && editing?.dialog === "access" && (
        <AccessRulesSheet serviceId={service.id} domain={current} onOpenChange={() => setEditing(null)} />
      )}
      {current && editing?.dialog === "certificate" && (
        <CertificateDialog serviceId={service.id} domain={current} onOpenChange={() => setEditing(null)} />
      )}
    </>
  );
}
