// One incident (Incident.dc.html, Ongoing.dc.html). Over: what happened
// (the AI's verdict, or where the analysis is), the traffic around the
// outage, the timeline and the evidence, with what to do, the ticket for
// the provider and the details on the right. Still going: the progress
// steps, the first look and the checks from outside, what it breaks and
// what to do now, and Close incident for a node that is gone for good.
// The "panel" live topic (the signed-in layout follows it) refreshes it as
// it moves on.

import { auth, incidents, OpError } from "@seylo/ops";
import { useOp } from "@seylo/ops/react";
import { Button } from "@seylo/ui/components/button";
import { Card } from "@seylo/ui/components/card";
import { Chip } from "@seylo/ui/components/chip";
import { ConfirmDialog } from "@seylo/ui/components/confirm-dialog";
import { EmptyState } from "@seylo/ui/components/empty-state";
import { PageHeader } from "@seylo/ui/components/page-header";
import { LoadingRegion, Skeleton, SkeletonText } from "@seylo/ui/components/skeleton";
import { IconChevronLeft, IconRefresh, IconZoomQuestion } from "@tabler/icons-react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useState } from "react";
import { CauseChip, StatusChip } from "../../../components/incidents/chips";
import { EvidenceList } from "../../../components/incidents/evidence-list";
import { downFor, formatSpan, type Incident, utcDateTime, utcRange } from "../../../components/incidents/format";
import { BreaksCard, FirstLookCard, NowCard, OutsideChecks } from "../../../components/incidents/ongoing";
import { ProgressSteps } from "../../../components/incidents/progress";
import { DetailsCard, TicketCard, WhatToDo } from "../../../components/incidents/side-cards";
import { Timeline } from "../../../components/incidents/timeline";
import { TrafficChart } from "../../../components/incidents/traffic-chart";
import { WhatHappened } from "../../../components/incidents/what-happened";
import { useServerNow } from "../../../components/service/use-now";
import { useSettingsMutation } from "../../../components/settings/mutation";
import { OpErrorCallout } from "../../../components/settings/op-state";
import { t } from "../../../i18n/t";
import { prefetchOp, startPrefetch } from "../../../lib/prefetch";

export const Route = createFileRoute("/_app/incidents/$incidentId")({
  loader: ({ context, params }) => startPrefetch(() => prefetchOp(context, incidents.get, { incidentId: params.incidentId })),
  component: IncidentPage,
});

function Back() {
  return (
    <Link to="/incidents" className="inline-flex items-center gap-1">
      <IconChevronLeft size={14} stroke={2} aria-hidden="true" />
      {t("incidents.detail.back")}
    </Link>
  );
}

function IncidentPage() {
  const { incidentId } = Route.useParams();
  const query = useOp(incidents.get, { incidentId });
  const me = useOp(auth.whoami, {});
  const canManage = me.data?.viewer.role === "owner" || me.data?.viewer.role === "admin";

  if (query.isError) {
    if (query.error instanceof OpError && query.error.code === "NOT_FOUND") {
      return (
        <>
          <PageHeader breadcrumb={<Back />} title={t("incidents.title")} />
          <Card>
            <EmptyState icon={<IconZoomQuestion size={22} stroke={1.7} />} title={t("incidents.detail.notFound")} />
          </Card>
        </>
      );
    }
    return (
      <>
        <PageHeader breadcrumb={<Back />} title={t("incidents.title")} />
        <OpErrorCallout error={query.error} onRetry={() => void query.refetch()} />
      </>
    );
  }
  if (!query.data) return <IncidentSkeleton />;
  return <IncidentView incident={query.data} canManage={canManage} />;
}

function IncidentView({ incident, canManage }: { incident: Incident; canManage: boolean }) {
  const ongoing = incident.status === "ongoing";
  const now = useServerNow(ongoing ? 1000 : 0);
  return (
    <>
      <PageHeader
        breadcrumb={<Back />}
        title={incident.title}
        subtitle={
          <span className="mt-1 flex flex-wrap gap-1.5">
            <StatusChip status={incident.status}>
              {ongoing ? t("incidents.detail.downFor", { duration: formatSpan(downFor(incident, now)) }) : undefined}
            </StatusChip>
            <CauseChip incident={incident} />
            {incident.confidence && <Chip tone="track">{t(`incidents.confidence.${incident.confidence}`)}</Chip>}
            {ongoing && (
              <Chip tone="track">
                {t(incident.firstLooks.length > 0 ? "incidents.detail.stage.firstLook" : "incidents.detail.stage.detected")}
              </Chip>
            )}
            <Chip tone="track" className="tabular-nums">
              {incident.endedAt
                ? utcRange(incident.startedAt, incident.endedAt)
                : t("incidents.detail.started", { at: utcDateTime(incident.startedAt, true) })}
            </Chip>
          </span>
        }
        actions={canManage && (ongoing ? <CloseButton incident={incident} /> : <ReanalyzeButton incident={incident} />)}
      />
      {incident.status !== "resolved" && <ProgressSteps incident={incident} />}
      {ongoing ? (
        <OngoingBody incident={incident} canManage={canManage} />
      ) : (
        <OverBody incident={incident} canManage={canManage} now={now} />
      )}
    </>
  );
}

function OverBody({ incident, canManage, now }: { incident: Incident; canManage: boolean; now: number }) {
  const { verdict } = incident;
  const nameOf = (id: string) => incident.nodes.find((node) => node.id === id)?.name ?? id;
  return (
    <div className="flex flex-wrap items-start gap-5">
      <div className="flex min-w-0 flex-[999_1_560px] flex-col gap-5">
        <WhatHappened incident={incident} canManage={canManage} />
        {incident.traffic.map((series) => {
          const node = incident.nodes.find((n) => n.id === series.nodeId);
          return (
            <TrafficChart
              key={series.nodeId}
              node={nameOf(series.nodeId)}
              minutes={series.minutes}
              outage={{ from: incident.startedAt, to: node?.backAt ?? incident.endedAt }}
              now={now}
            />
          );
        })}
        <Timeline incident={incident} />
        <EvidenceList incident={incident} />
      </div>
      <div className="flex min-w-0 flex-[1_1_320px] flex-col gap-5">
        {verdict && verdict.whatToDo.length > 0 && <WhatToDo steps={verdict.whatToDo} />}
        {verdict?.ticket && <TicketCard ticket={verdict.ticket} />}
        <DetailsCard incident={incident} />
      </div>
    </div>
  );
}

function OngoingBody({ incident, canManage }: { incident: Incident; canManage: boolean }) {
  return (
    <div className="flex flex-wrap items-start gap-5">
      <div className="flex min-w-0 flex-[999_1_560px] flex-col gap-5">
        <FirstLookCard incident={incident} />
        <OutsideChecks incident={incident} />
        <BreaksCard incident={incident} />
        <Timeline incident={incident} />
      </div>
      <div className="flex min-w-0 flex-[1_1_320px] flex-col gap-5">
        <NowCard canManage={canManage} />
        <DetailsCard incident={incident} />
      </div>
    </div>
  );
}

function ReanalyzeButton({ incident }: { incident: Incident }) {
  const reanalyze = useSettingsMutation(incidents.reanalyze, {
    invalidates: [incidents.get, incidents.list],
    success: t("incidents.detail.reanalyzed"),
    failure: t("incidents.detail.reanalyzeFailed"),
  });
  const running = incident.analysis === "running";
  return (
    <Button disabled={running || reanalyze.isPending} onClick={() => reanalyze.mutate({ incidentId: incident.id })}>
      <IconRefresh size={15} stroke={1.8} aria-hidden="true" className={running || reanalyze.isPending ? "animate-spin" : undefined} />
      {running ? t("incidents.detail.reanalyzeBusy") : t("incidents.detail.reanalyze")}
    </Button>
  );
}

function CloseButton({ incident }: { incident: Incident }) {
  const [open, setOpen] = useState(false);
  // The dialog shows a failure itself.
  const close = useSettingsMutation(incidents.close, {
    invalidates: [incidents.get, incidents.list, incidents.status],
    success: t("incidents.detail.closed"),
    failure: false,
  });
  return (
    <>
      <Button onClick={() => setOpen(true)}>{t("incidents.detail.close")}</Button>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title={t("incidents.detail.closeTitle")}
        description={t("incidents.detail.closeDescription")}
        confirmLabel={t("incidents.detail.closeConfirm")}
        destructive
        onConfirm={async () => {
          await close.mutateAsync({ incidentId: incident.id });
        }}
      />
    </>
  );
}

function IncidentSkeleton() {
  return (
    <LoadingRegion label={t("common.loading")} className="flex flex-col gap-5">
      <div className="flex flex-col gap-2.5">
        <Skeleton className="h-4 w-20" />
        <Skeleton className="h-7 w-[min(520px,80%)]" />
        <div className="flex gap-1.5">
          <Skeleton className="h-[22px] w-20 rounded-chip" />
          <Skeleton className="h-[22px] w-28 rounded-chip" />
          <Skeleton className="h-[22px] w-44 rounded-chip" />
        </div>
      </div>
      <div className="flex flex-wrap items-start gap-5">
        <Card className="min-w-0 flex-[999_1_560px] gap-3">
          <Skeleton className="h-5 w-36" />
          <SkeletonText className="w-full" />
          <SkeletonText className="w-full" />
          <SkeletonText className="w-2/3" />
        </Card>
        <Card className="min-w-0 flex-[1_1_320px] gap-3">
          <Skeleton className="h-5 w-24" />
          <SkeletonText className="w-full" />
          <SkeletonText className="w-full" />
          <SkeletonText className="w-1/2" />
        </Card>
      </div>
    </LoadingRegion>
  );
}
