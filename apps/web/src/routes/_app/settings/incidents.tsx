// Settings > Incidents (Settings.dc.html): the main switch and where the AI
// comes from; then which nodes are watched, when an incident opens, what
// evidence the nodes keep and the panel collects, which model analyzes and
// how much it may spend, and which alerts go out. Like the rest of
// settings, every control saves as it changes. While incidents are off the
// rest stays usable but quiet, so it can be set up first.

import { incidents, notifications, type OpOutput } from "@seylo/ops";
import { opQueryKey, useOp } from "@seylo/ops/react";
import { Alert } from "@seylo/ui/components/alert";
import { Checkbox } from "@seylo/ui/components/checkbox";
import { Chip, StatusDot } from "@seylo/ui/components/chip";
import { SectionCard, SectionCardSkeleton } from "@seylo/ui/components/section-card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@seylo/ui/components/select";
import { Switch } from "@seylo/ui/components/switch";
import { cn } from "@seylo/ui/lib/utils";
import { IconSparkles } from "@tabler/icons-react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { formatUsd } from "../../../components/settings/format";
import { useSettingsMutation } from "../../../components/settings/mutation";
import { QueryView } from "../../../components/settings/op-state";
import { SettingRow, SettingsPage } from "../../../components/settings/page";
import { SettingRowSkeleton } from "../../../components/settings/skeletons";
import { t } from "../../../i18n/t";
import { queryClient } from "../../../lib/api";
import { formatNames } from "../../../lib/format";

export const Route = createFileRoute("/_app/settings/incidents")({
  component: IncidentsSettingsPage,
});

type View = OpOutput<typeof incidents.settings>;
type Patch = Partial<Omit<View, "nodes" | "ai">>;

const openAfterChoices = [30, 60, 120, 300];
const limitChoices = [0.5, 1, 2, 5, 10];

function IncidentsSettingsPage() {
  const query = useOp(incidents.settings, {});
  return (
    <SettingsPage title={t("settingsIncidents.title")} subtitle={t("settingsIncidents.subtitle")}>
      <QueryView query={query} skeleton={<IncidentsSkeleton />} className="flex flex-col gap-5">
        {(data) => <IncidentsForm saved={data} />}
      </QueryView>
    </SettingsPage>
  );
}

function IncidentsSkeleton() {
  return (
    <>
      <SectionCardSkeleton header={false}>
        <SettingRowSkeleton titleWidth="w-56" />
      </SectionCardSkeleton>
      <SectionCardSkeleton titleWidth="w-32" description="w-[min(480px,100%)]">
        <SettingRowSkeleton titleWidth="w-36" />
        <SettingRowSkeleton titleWidth="w-24" />
        <SettingRowSkeleton titleWidth="w-24" />
      </SectionCardSkeleton>
      <SectionCardSkeleton titleWidth="w-24">
        <SettingRowSkeleton titleWidth="w-44" />
        <SettingRowSkeleton titleWidth="w-48" />
      </SectionCardSkeleton>
    </>
  );
}

/** "30 seconds", "60 seconds", "2 minutes": whole minutes from 2 up, seconds below. */
function openAfterLabel(seconds: number): string {
  return seconds >= 120 && seconds % 60 === 0
    ? t("settingsIncidents.detection.minutes", { count: seconds / 60 })
    : t("settingsIncidents.detection.seconds", { count: seconds });
}

/** "$1", "$0.50". */
function usdLabel(amount: number): string {
  return Number.isInteger(amount) ? `$${amount}` : formatUsd(amount);
}

/** Text with a "{link}" in it, the link put in its place. */
function withLink(text: string, link: React.ReactNode): React.ReactNode {
  const [before, after] = text.split("{link}");
  return (
    <>
      {before}
      {link}
      {after}
    </>
  );
}

function IncidentsForm({ saved }: { saved: View }) {
  const save = useSettingsMutation(incidents.updateSettings, {
    invalidates: [incidents.status, incidents.list],
    success: t("settings.saved"),
    onSuccess: (out) => queryClient.setQueryData(opQueryKey(incidents.settings, {}), out),
  });
  // A control shows what it is being set to while that saves.
  const value: View = save.isPending && save.variables ? { ...saved, ...save.variables } : saved;
  const set = (patch: Patch) => save.mutate(patch);
  const busy = save.isPending;

  return (
    <>
      <SectionCard contentClassName="gap-3.5">
        <SettingRow
          title={t("settingsIncidents.enabled")}
          description={t("settingsIncidents.enabledHint")}
          control={
            <Switch
              checked={value.enabled}
              disabled={busy}
              onCheckedChange={(enabled) => set({ enabled })}
              aria-label={t("settingsIncidents.enabled")}
            />
          }
        />
        <AiNote ai={saved.ai} />
      </SectionCard>

      <div data-enabled={value.enabled} className={cn("flex flex-col gap-5 transition-opacity", !value.enabled && "opacity-55")}>
        <NodesCard value={value} busy={busy} set={set} />
        <DetectionCard value={value} busy={busy} set={set} />
        <EvidenceCard value={value} busy={busy} set={set} />
        <AnalysisCard value={value} busy={busy} set={set} />
        <NotifyCard value={value} busy={busy} set={set} />
      </div>
    </>
  );
}

function AiNote({ ai }: { ai: View["ai"] }) {
  const link = (
    <Link to="/settings/ai" className="font-medium">
      {t("settingsIncidents.ai.link")}
    </Link>
  );
  if (!ai.ready) {
    return <Alert tone="warning">{withLink(t("settingsIncidents.ai.notReady"), link)}</Alert>;
  }
  const text =
    ai.monthlyBudgetUsd === null
      ? t("settingsIncidents.ai.readyNoBudget", { used: formatUsd(ai.usedThisMonthUsd) })
      : t("settingsIncidents.ai.ready", { budget: usdLabel(ai.monthlyBudgetUsd), used: formatUsd(ai.usedThisMonthUsd) });
  return (
    <div className="flex items-start gap-2.5 rounded-[10px] bg-chip-violet-bg px-3.5 py-3 text-[13px] leading-normal text-chip-violet-fg">
      <IconSparkles size={16} stroke={1.8} aria-hidden="true" className="mt-0.5 shrink-0" />
      <span className="[&_a]:text-chip-violet-fg [&_a]:underline [&_a]:underline-offset-2">
        {withLink(text, link)} {t("settingsIncidents.ai.limit")}
      </span>
    </div>
  );
}

type CardProps = { value: View; busy: boolean; set: (patch: Patch) => void };

function NodesCard({ value, busy, set }: CardProps) {
  const every = value.nodeIds === null;
  const watched = new Set(value.nodeIds ?? value.nodes.map((node) => node.id));
  const toggle = (id: string, on: boolean) => {
    const next = value.nodes.map((node) => node.id).filter((nodeId) => (nodeId === id ? on : watched.has(nodeId)));
    set({ nodeIds: next });
  };
  return (
    <SectionCard title={t("settingsIncidents.nodes.title")} description={t("settingsIncidents.nodes.description")}>
      <SettingRow
        title={t("settingsIncidents.nodes.every")}
        description={t("settingsIncidents.nodes.everyHint")}
        control={
          <Switch
            checked={every}
            disabled={busy}
            // Off keeps every node watched for now: the switches below then pick.
            onCheckedChange={(on) => set({ nodeIds: on ? null : value.nodes.map((node) => node.id) })}
            aria-label={t("settingsIncidents.nodes.every")}
          />
        }
      />
      {value.nodes.length === 0 && (
        <p className="m-0 border-t border-divider py-3 text-[13px] text-muted-foreground">{t("settingsIncidents.nodes.none")}</p>
      )}
      {value.nodes.map((node) => (
        <div key={node.id} data-node={node.name} className="flex flex-wrap items-center gap-x-4 gap-y-2.5 border-t border-divider py-3">
          <StatusDot status={node.online ? "ok" : "off"} className="size-2" />
          <span className="flex min-w-0 flex-[1_1_220px] flex-col gap-0.5">
            <span className="font-mono text-[13px] font-medium">{node.name}</span>
            <span className="text-[12.5px] text-muted-foreground">
              {node.online ? t("settingsIncidents.nodes.online") : t("settingsIncidents.nodes.offline")}
              {!node.agentSupported && (
                <>
                  {t("format.separator")}
                  <span className="text-chip-amber-fg">{t("settingsIncidents.nodes.oldAgent")}</span>
                </>
              )}
            </span>
          </span>
          {node.isPanelNode && <Chip tone="track">{t("settingsIncidents.nodes.panelNode")}</Chip>}
          <Switch
            checked={watched.has(node.id)}
            disabled={busy || every}
            onCheckedChange={(on) => toggle(node.id, on)}
            aria-label={t("settingsIncidents.nodes.watch", { name: node.name })}
          />
        </div>
      ))}
    </SectionCard>
  );
}

function DetectionCard({ value, busy, set }: CardProps) {
  const afterChoices = [...new Set([...openAfterChoices, value.openAfterSeconds])].sort((a, b) => a - b);
  const confirmNode = value.confirmFromNodeId ?? "any";
  return (
    <SectionCard title={t("settingsIncidents.detection.title")}>
      <SettingRow
        stack
        title={<label htmlFor="incidents-open-after">{t("settingsIncidents.detection.openAfter")}</label>}
        description={t("settingsIncidents.detection.openAfterHint")}
        control={
          <Select value={String(value.openAfterSeconds)} onValueChange={(v) => set({ openAfterSeconds: Number(v) })} disabled={busy}>
            <SelectTrigger id="incidents-open-after" className="sm:w-44">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {afterChoices.map((seconds) => (
                <SelectItem key={seconds} value={String(seconds)}>
                  {openAfterLabel(seconds)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      <SettingRow
        stack
        title={<label htmlFor="incidents-confirm">{t("settingsIncidents.detection.confirm")}</label>}
        description={t("settingsIncidents.detection.confirmHint")}
        control={
          <Select value={confirmNode} onValueChange={(v) => set({ confirmFromNodeId: v === "any" ? null : v })} disabled={busy}>
            <SelectTrigger id="incidents-confirm" className="sm:w-44">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="any">{t("settingsIncidents.detection.anyNode")}</SelectItem>
              {value.nodes.map((node) => (
                <SelectItem key={node.id} value={node.id}>
                  {node.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      <div className="flex flex-col gap-2 border-t border-divider pt-3 pb-1">
        <span className="text-[13.5px] font-medium">{t("settingsIncidents.detection.alsoWhen")}</span>
        <label htmlFor="incidents-on-reboot" className="flex items-center gap-2.5 text-[13px] text-ink-strong">
          <Checkbox
            id="incidents-on-reboot"
            checked={value.onReboot}
            disabled={busy}
            onCheckedChange={(on) => set({ onReboot: on === true })}
          />
          {t("settingsIncidents.detection.onReboot")}
        </label>
        <label htmlFor="incidents-on-agent-down" className="flex items-center gap-2.5 text-[13px] text-ink-strong">
          <Checkbox
            id="incidents-on-agent-down"
            checked={value.onAgentDown}
            disabled={busy}
            onCheckedChange={(on) => set({ onAgentDown: on === true })}
          />
          {t("settingsIncidents.detection.onAgentDown")}
        </label>
      </div>
    </SectionCard>
  );
}

const evidenceSwitches = ["recorderSamples", "recorderMinutes", "publicRouting", "askOtherNodes"] as const;

function EvidenceCard({ value, busy, set }: CardProps) {
  return (
    <SectionCard title={t("settingsIncidents.evidence.title")}>
      {evidenceSwitches.map((key) => (
        <SettingRow
          key={key}
          title={t(`settingsIncidents.evidence.${key}`)}
          description={t(`settingsIncidents.evidence.${key}Hint`)}
          control={
            <Switch
              checked={value[key]}
              disabled={busy}
              onCheckedChange={(on) => set({ [key]: on })}
              aria-label={t(`settingsIncidents.evidence.${key}`)}
            />
          }
        />
      ))}
      <div className="mt-1.5 mb-1 flex flex-col gap-2.5 rounded-[10px] bg-raised p-3.5">
        <span className="text-[13px] font-medium">{t("settingsIncidents.evidence.checks")}</span>
        <ul aria-label={t("settingsIncidents.evidence.checks")} className="m-0 flex list-none flex-wrap gap-1.5 p-0">
          {incidents.incidentChecks.map((check) => (
            <li key={check} className="rounded-chip bg-card px-2 py-[3px] text-xs text-ink-strong">
              {t(`incidents.checks.${check}`)}
            </li>
          ))}
        </ul>
        <span className="text-[12.5px] text-muted-foreground">{t("settingsIncidents.evidence.checksHint")}</span>
      </div>
    </SectionCard>
  );
}

function AnalysisCard({ value, busy, set }: CardProps) {
  const limits = [...new Set([...limitChoices, value.maxUsdPerIncident])].sort((a, b) => a - b);
  return (
    <SectionCard title={t("settingsIncidents.analysis.title")}>
      <SettingRow
        stack
        title={<label htmlFor="incidents-model">{t("settingsIncidents.analysis.model")}</label>}
        description={t("settingsIncidents.analysis.modelHint")}
        control={
          <Select value={value.model} onValueChange={(v) => set({ model: v as View["model"] })} disabled={busy}>
            <SelectTrigger id="incidents-model" className="sm:w-44">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="opus">{t("incidents.models.opus")}</SelectItem>
              <SelectItem value="sonnet">{t("incidents.models.sonnet")}</SelectItem>
            </SelectContent>
          </Select>
        }
      />
      <SettingRow
        stack
        title={<label htmlFor="incidents-limit">{t("settingsIncidents.analysis.limit")}</label>}
        description={t("settingsIncidents.analysis.limitHint")}
        control={
          <Select value={String(value.maxUsdPerIncident)} onValueChange={(v) => set({ maxUsdPerIncident: Number(v) })} disabled={busy}>
            <SelectTrigger id="incidents-limit" className="sm:w-44">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {limits.map((amount) => (
                <SelectItem key={amount} value={String(amount)}>
                  {usdLabel(amount)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        }
      />
      <SettingRow
        title={t("settingsIncidents.analysis.hideIps")}
        description={t("settingsIncidents.analysis.hideIpsHint")}
        control={
          <Switch
            checked={value.hideIps}
            disabled={busy}
            onCheckedChange={(hideIps) => set({ hideIps })}
            aria-label={t("settingsIncidents.analysis.hideIps")}
          />
        }
      />
    </SectionCard>
  );
}

const notifySwitches = [
  { key: "notifyOpened", event: "incident_opened", label: "opened" },
  { key: "notifyAnalyzed", event: "incident_analyzed", label: "analyzed" },
  { key: "notifyStillDown", event: "incident_still_down", label: "stillDown" },
] as const;

function NotifyCard({ value, busy, set }: CardProps) {
  // Where each alert goes is the panel's default alert rules (Settings > Notifications).
  const defaults = useOp(notifications.defaults, {}, { retry: false });
  const channels = useOp(notifications.channels, {}, { retry: false });
  const goesTo = (event: (typeof notifySwitches)[number]["event"]): string | null => {
    if (!defaults.data || !channels.data) return null;
    const rule = defaults.data.rules.find((r) => r.event === event);
    const names = (rule?.enabled ? rule.channelIds : [])
      .map((id) => channels.data.channels.find((channel) => channel.id === id && channel.enabled)?.name)
      .filter((name): name is string => !!name);
    return names.length > 0
      ? t("settingsIncidents.notify.goesTo", { channels: formatNames(names) })
      : t("settingsIncidents.notify.noChannels");
  };
  return (
    <SectionCard
      title={t("settingsIncidents.notify.title")}
      actions={
        <Link to="/settings/notifications" className="text-[13px]">
          {t("settingsIncidents.notify.manage")}
        </Link>
      }
    >
      {notifySwitches.map(({ key, event, label }) => {
        const on = value[key];
        const where = on ? goesTo(event) : null;
        return (
          <SettingRow
            key={key}
            title={t(`settingsIncidents.notify.${label}`)}
            description={
              <>
                {t(`settingsIncidents.notify.${label}Hint`)}
                {where && <span className="block text-ink-strong">{where}</span>}
              </>
            }
            control={
              <Switch
                checked={on}
                disabled={busy}
                onCheckedChange={(next) => set({ [key]: next })}
                aria-label={t(`settingsIncidents.notify.${label}`)}
              />
            }
          />
        );
      })}
    </SectionCard>
  );
}
