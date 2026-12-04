// Incidents (Main.dc.html): nodes that stopped answering, rebooted or lost
// their agent, with the cause the analysis found. The header says which
// nodes are watched; three cards sum up the last 30 days; All, Ongoing and
// Resolved tabs (counted from what is loaded), a node and a cause filter
// and a search narrow the list; under it, how an incident is handled.
// While incidents are off it says so and links to Settings > Incidents.
// The "panel" live topic (the signed-in layout follows it) refreshes the
// list whenever an incident opens, changes or ends.

import { auth, incidents } from "@seylo/ops";
import { useOp } from "@seylo/ops/react";
import { Button } from "@seylo/ui/components/button";
import { Card, CardTitle } from "@seylo/ui/components/card";
import { Chip, StatusDot } from "@seylo/ui/components/chip";
import { EmptyState } from "@seylo/ui/components/empty-state";
import { Input } from "@seylo/ui/components/input";
import { PageHeader } from "@seylo/ui/components/page-header";
import { Segmented, SegmentedItem } from "@seylo/ui/components/segmented";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@seylo/ui/components/select";
import { Skeleton } from "@seylo/ui/components/skeleton";
import { IconAdjustmentsHorizontal, IconAlertTriangle, IconCircleCheck, IconSearch, IconX } from "@tabler/icons-react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useDeferredValue, useState } from "react";
import { IncidentRows, IncidentRowsSkeleton } from "../../../components/incidents/incident-rows";
import { StatCards, StatCardsSkeleton } from "../../../components/incidents/stat-cards";
import { OpErrorCallout } from "../../../components/settings/op-state";
import { useOpPages } from "../../../components/settings/paging";
import { t } from "../../../i18n/t";
import { formatNames } from "../../../lib/format";

export const Route = createFileRoute("/_app/incidents/")({
  component: IncidentsPage,
});

type Tab = "all" | "ongoing" | "resolved";
type Cause = incidents.IncidentCause;
const tabs: Tab[] = ["all", "ongoing", "resolved"];

function IncidentsPage() {
  const me = useOp(auth.whoami, {});
  const canManage = me.data?.viewer.role === "owner" || me.data?.viewer.role === "admin";
  const [tab, setTab] = useState<Tab>("all");
  const [nodeId, setNodeId] = useState("all");
  const [cause, setCause] = useState<Cause | "all">("all");
  const [search, setSearch] = useState("");
  const q = useDeferredValue(search.trim());
  // One list for every tab: the counts on the tabs come from it, and an ongoing incident is always among the newest.
  const pages = useOpPages(
    incidents.list,
    { limit: 100, ...(nodeId !== "all" && { nodeId }), ...(cause !== "all" && { cause }), ...(q && { q }) },
    (page) => page.nextCursor,
  );
  const first = pages.data?.pages[0];
  const all = pages.data?.pages.flatMap((page) => page.incidents) ?? [];
  const shown = tab === "all" ? all : all.filter((incident) => (tab === "resolved") === (incident.status === "resolved"));
  const more = pages.hasNextPage ? "+" : "";
  const counts: Record<Tab, string> = {
    all: `${all.length}${more}`,
    ongoing: String(all.filter((incident) => incident.status !== "resolved").length),
    resolved: `${all.filter((incident) => incident.status === "resolved").length}${more}`,
  };
  const filtered = nodeId !== "all" || cause !== "all" || q !== "";

  // The node filter offers the watched nodes and any other node an incident or the downtime names.
  const nodeChoices = new Map<string, string>();
  for (const node of first?.watching ?? []) nodeChoices.set(node.id, node.name);
  for (const node of first?.stats.downtimeByNode ?? []) if (!nodeChoices.has(node.nodeId)) nodeChoices.set(node.nodeId, node.name);
  for (const incident of all) for (const node of incident.nodes) if (!nodeChoices.has(node.id)) nodeChoices.set(node.id, node.name);

  return (
    <>
      <PageHeader
        title={t("incidents.title")}
        subtitle={t("incidents.subtitle")}
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {first
              ? first.enabled && <WatchingChip watching={first.watching} />
              : pages.isPending && <Skeleton className="h-[22px] w-36 rounded-chip" />}
            {canManage && (
              <Button asChild>
                <Link to="/settings/incidents">
                  <IconAdjustmentsHorizontal size={15} stroke={1.8} />
                  {t("incidents.settings")}
                </Link>
              </Button>
            )}
          </div>
        }
      />

      {pages.error ? (
        <OpErrorCallout error={pages.error} onRetry={() => void pages.refetch()} />
      ) : (
        <>
          {first && !first.enabled && <OffCard canManage={canManage} />}
          {first ? (first.enabled || all.length > 0) && <StatCards stats={first.stats} /> : <StatCardsSkeleton />}

          {(!first || first.enabled || all.length > 0 || filtered) && (
            <>
              <div className="flex flex-wrap items-center gap-2.5">
                <Segmented value={tab} onValueChange={(v) => setTab(v as Tab)} aria-label={t("incidents.tabs.label")} tone="track">
                  {tabs.map((item) => (
                    <SegmentedItem key={item} value={item}>
                      {t(`incidents.tabs.${item}`)}
                      <span className="tabular-nums text-muted-foreground">{first ? counts[item] : ""}</span>
                    </SegmentedItem>
                  ))}
                </Segmented>
                <FilterSelect
                  label={t("incidents.filters.node")}
                  value={nodeId}
                  onChange={setNodeId}
                  options={[["all", t("incidents.filters.anyNode")], ...[...nodeChoices].sort((a, b) => a[1].localeCompare(b[1]))]}
                />
                <FilterSelect
                  label={t("incidents.filters.cause")}
                  value={cause}
                  onChange={(v) => setCause(v as Cause | "all")}
                  options={[
                    ["all", t("incidents.filters.anyCause")],
                    ...incidents.incidentCauses.map((c): [string, string] => [c, t(`incidents.causes.${c}`)]),
                  ]}
                />
                {filtered && (
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setNodeId("all");
                      setCause("all");
                      setSearch("");
                    }}
                  >
                    <IconX size={14} />
                    {t("incidents.filters.clear")}
                  </Button>
                )}
                <div className="relative min-w-[180px] flex-[1_1_220px] md:ml-auto md:max-w-[260px]">
                  <IconSearch size={15} className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-ink-faint" />
                  <Input
                    type="search"
                    value={search}
                    onChange={(event) => setSearch(event.target.value)}
                    placeholder={t("incidents.filters.search")}
                    aria-label={t("incidents.filters.search")}
                    className="h-8 pl-8 text-[12.5px]"
                  />
                </div>
              </div>

              <Card className="gap-0 overflow-hidden p-0">
                {pages.isPending ? (
                  <IncidentRowsSkeleton />
                ) : (
                  <IncidentRows incidents={shown} empty={<ListEmpty tab={tab} filtered={filtered} watching={first?.watching ?? []} />} />
                )}
              </Card>
              {pages.hasNextPage && (
                <Button className="self-center" size="sm" disabled={pages.isFetchingNextPage} onClick={() => void pages.fetchNextPage()}>
                  {pages.isFetchingNextPage ? t("common.loading") : t("incidents.loadMore")}
                </Button>
              )}
            </>
          )}
        </>
      )}

      <HowItWorks />
      <p className="m-0 text-[12.5px] text-muted-foreground">{t("incidents.utcNote")}</p>
    </>
  );
}

function WatchingChip({ watching }: { watching: { id: string; name: string }[] }) {
  const names = watching.map((node) => node.name);
  const text =
    names.length === 0
      ? t("incidents.watchingNone")
      : names.length <= 3
        ? t("incidents.watching", { names: names.join(", ") })
        : t("incidents.watchingCount", { count: names.length });
  return (
    <Chip tone={names.length === 0 ? "gray" : "green"} className="px-2.5 py-1 text-[12.5px]" title={names.join(", ")}>
      <StatusDot status={names.length === 0 ? "off" : "ok"} />
      {text}
    </Chip>
  );
}

function OffCard({ canManage }: { canManage: boolean }) {
  return (
    <Card>
      <EmptyState
        icon={<IconAlertTriangle />}
        title={t("incidents.off.title")}
        description={canManage ? t("incidents.off.description") : `${t("incidents.off.description")} ${t("incidents.off.member")}`}
        action={
          canManage && (
            <Button asChild variant="primary">
              <Link to="/settings/incidents">{t("incidents.off.action")}</Link>
            </Button>
          )
        }
      />
    </Card>
  );
}

function ListEmpty({ tab, filtered, watching }: { tab: Tab; filtered: boolean; watching: { name: string }[] }) {
  if (tab === "ongoing" && !filtered) {
    return (
      <div className="flex flex-col items-center gap-1.5 px-5 py-11 text-center">
        <IconCircleCheck size={28} stroke={1.8} className="mb-1 text-status-ok" aria-hidden="true" />
        <span className="text-sm font-medium">{t("incidents.empty.ongoingTitle")}</span>
        <span className="text-[13px] text-muted-foreground">
          {watching.length > 0
            ? t("incidents.empty.ongoingHint", { names: formatNames(watching.map((node) => node.name)) })
            : t("incidents.empty.ongoingHintNone")}
        </span>
      </div>
    );
  }
  if (filtered) return <EmptyState compact title={t("incidents.empty.noMatch")} description={t("incidents.empty.noMatchHint")} />;
  if (tab === "resolved") return <EmptyState compact title={t("incidents.empty.resolvedTitle")} />;
  return <EmptyState compact title={t("incidents.empty.title")} description={t("incidents.empty.hint")} />;
}

function FilterSelect({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: [string, string][];
}) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger size="sm" aria-label={label} className="w-auto min-w-[130px]">
        <span className="text-muted-foreground">{label}</span>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map(([v, text]) => (
          <SelectItem key={v} value={v}>
            {text}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

const steps = [
  ["incidents.how.detect", "incidents.how.detectText"],
  ["incidents.how.firstLook", "incidents.how.firstLookText"],
  ["incidents.how.evidence", "incidents.how.evidenceText"],
  ["incidents.how.verdict", "incidents.how.verdictText"],
] as const;

function HowItWorks() {
  return (
    <Card className="gap-3.5">
      <CardTitle>{t("incidents.how.title")}</CardTitle>
      <ol className="m-0 grid list-none grid-cols-1 gap-3 p-0 sm:grid-cols-2 xl:grid-cols-4">
        {steps.map(([title, text], i) => (
          <li key={title} className="flex flex-col gap-1.5 rounded-control bg-raised p-3.5">
            <span className="font-mono text-xs text-link">
              {i + 1} · {t(title)}
            </span>
            <span className="text-[13px] leading-normal text-ink-strong">{t(text)}</span>
          </li>
        ))}
      </ol>
    </Card>
  );
}
