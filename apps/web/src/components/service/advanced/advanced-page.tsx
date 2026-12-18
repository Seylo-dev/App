// The Advanced tab: health check and deploy strategy, crash policy (with
// the fixed 5 second wait), replicas per node and sticky sessions, moving
// to another node (move-card.tsx), resource limits (all off by default),
// container settings and ports, a cron service's schedule, its network
// (network-card.tsx), and the maintenance page. A database's has the move,
// its limits and its command (both saved with a restart) and its crash
// policy: its engine sets the rest. Without a network the ports and the TCP
// and HTTP checks are off, with a line saying why.

import { builds, databases, deployments, type OpInput, services } from "@seylo/ops";
import { useOp, useOpMutation } from "@seylo/ops/react";
import { Callout } from "@seylo/ui/components/alert";
import { Button } from "@seylo/ui/components/button";
import { ConfirmDialog } from "@seylo/ui/components/confirm-dialog";
import { Input } from "@seylo/ui/components/input";
import { SectionCard } from "@seylo/ui/components/section-card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@seylo/ui/components/select";
import { Switch } from "@seylo/ui/components/switch";
import { toast } from "@seylo/ui/components/toast";
import { IconPlus, IconTrash } from "@tabler/icons-react";
import { useState } from "react";
import { t } from "../../../i18n/t";
import { isPanelService } from "../../../lib/service-display";
import { useActiveDeploy } from "../active-deploy";
import { describeCron } from "../cron-text";
import { MaintenanceCard } from "../domains/access-cards";
import { Field, FieldGrid, parseIntOrNull, ToggleRow } from "../field";
import { volumesOf } from "../files/volumes";
import { useInvalidate } from "../invalidate";
import { hasNoNetwork } from "../network";
import { MutationError, retryOp } from "../op-state";
import { servicePort } from "../service-port";
import { isDatabaseKind } from "../status";
import type { ServiceDetail } from "../use-service";
import { joinArgs, splitArgs } from "./args";
import { defaultCheckText } from "./default-check";
import { mainPortNote } from "./main-port";
import { MoveCard } from "./move-card";
import { NetworkCard } from "./network-card";

type HealthCheck = NonNullable<ServiceDetail["healthCheck"]>;
type ProbeType = "default" | HealthCheck["probe"]["type"];
const mb = 1_000_000;

function useSaved(...ops: { id: string }[]) {
  const invalidate = useInvalidate();
  return () => {
    invalidate(services.get, ...ops);
    toast.success(t("service.saved"));
  };
}

export function AdvancedPage({ service }: { service: ServiceDetail }) {
  const runs = service.kind === "app" || service.kind === "cron";
  // A database's engine sets its health check, ports and data volume: what fits is moving it, its limits, its command (server options) and its crash policy.
  if (isDatabaseKind(service.kind)) {
    return (
      <div className="flex flex-col gap-4">
        <MoveCard service={service} />
        <ResourcesCard service={service} />
        <DatabaseCommandCard service={service} />
        <CrashCard service={service} />
      </div>
    );
  }
  return (
    <div className="flex flex-col gap-4">
      {service.kind === "cron" && <CronScheduleCard service={service} />}
      {service.kind !== "cron" && <HealthCard service={service} />}
      <CrashCard service={service} />
      {service.kind !== "cron" && !isPanelService(service) && <PlacementCard service={service} />}
      {!isPanelService(service) && <MoveCard service={service} />}
      <ResourcesCard service={service} />
      {runs && !isPanelService(service) && <NetworkCard service={service} />}
      {runs && <ContainerCard service={service} />}
      {service.kind === "app" && <MaintenanceCard service={service} />}
    </div>
  );
}

function HealthCard({ service }: { service: ServiceDetail }) {
  const hc = service.healthCheck;
  const firstPort = servicePort(service);
  const [type, setType] = useState<ProbeType>(hc?.probe.type ?? "default");
  const [port, setPort] = useState(String(hc && hc.probe.type !== "command" ? hc.probe.port : firstPort));
  const [path, setPath] = useState(hc?.probe.type === "http" ? hc.probe.path : "/health");
  const [host, setHost] = useState(hc?.probe.type === "http" ? hc.probe.host : "");
  const [status, setStatus] = useState(String(hc?.probe.type === "http" ? hc.probe.expectedStatus : 0));
  const [command, setCommand] = useState(hc?.probe.type === "command" ? joinArgs(hc.probe.command) : "");
  const [interval, setIntervalSeconds] = useState(String(hc?.intervalSeconds ?? 5));
  const [timeout, setTimeoutSeconds] = useState(String(hc?.timeoutSeconds ?? 3));
  const [start, setStart] = useState(String(hc?.startPeriodSeconds ?? 10));
  const [failures, setFailures] = useState(String(hc?.failureThreshold ?? 3));
  const [mode, setMode] = useState(service.deploy.mode);
  const [healthTimeout, setHealthTimeout] = useState(String(service.deploy.healthTimeoutSeconds));
  const save = useOpMutation(services.setHealthCheck, { onSuccess: useSaved() });
  // Without a network nothing can dial the container: only a command (or the default) checks it.
  const noNetwork = hasNoNetwork(service);
  const dials = (p: ProbeType) => p === "tcp" || p === "http";

  const submit = () => {
    const n = (s: string, d: number) => parseIntOrNull(s) ?? d;
    const probe: HealthCheck["probe"] | null =
      type === "tcp"
        ? { type: "tcp", port: n(port, firstPort) }
        : type === "http"
          ? { type: "http", port: n(port, firstPort), path: path.startsWith("/") ? path : `/${path}`, host, expectedStatus: n(status, 0) }
          : type === "command"
            ? { type: "command", command: splitArgs(command) }
            : null;
    save.mutate({
      serviceId: service.id,
      healthCheck: probe
        ? {
            probe,
            intervalSeconds: n(interval, 5),
            timeoutSeconds: n(timeout, 3),
            startPeriodSeconds: n(start, 10),
            failureThreshold: n(failures, 3),
          }
        : null,
      deploy: { mode, healthTimeoutSeconds: n(healthTimeout, 60) },
    });
  };

  return (
    <SectionCard
      title={t("serviceAdvanced.health.title")}
      description={t("serviceAdvanced.health.description")}
      footer={
        <>
          <Button size="sm" variant="primary" onClick={submit} disabled={save.isPending}>
            {t("service.save")}
          </Button>
          <span>{t("serviceAdvanced.nextDeploy")}</span>
          <MutationError error={save.error} />
        </>
      }
    >
      <div className="grid gap-4 md:grid-cols-3">
        <Field label={t("serviceAdvanced.health.probe")}>
          <Select value={type} onValueChange={(v) => setType(v as ProbeType)}>
            <SelectTrigger aria-label={t("serviceAdvanced.health.probe")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(["default", "tcp", "http", "command"] as const).map((p) => (
                <SelectItem key={p} value={p} disabled={noNetwork && dials(p) && type !== p}>
                  {t(`serviceAdvanced.health.probes.${p}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        {(type === "tcp" || type === "http") && (
          <Field label={t("serviceAdvanced.health.port")} htmlFor="h-port">
            <Input id="h-port" inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value)} />
          </Field>
        )}
        {type === "http" && (
          <>
            <Field label={t("serviceAdvanced.health.path")} htmlFor="h-path">
              <Input id="h-path" className="font-mono" value={path} onChange={(e) => setPath(e.target.value)} />
            </Field>
            <Field label={t("serviceAdvanced.health.host")} htmlFor="h-host" hint={t("serviceAdvanced.health.hostHint")}>
              <Input id="h-host" className="font-mono" value={host} onChange={(e) => setHost(e.target.value)} />
            </Field>
            <Field label={t("serviceAdvanced.health.status")} htmlFor="h-status" hint={t("serviceAdvanced.health.statusHint")}>
              <Input id="h-status" inputMode="numeric" value={status} onChange={(e) => setStatus(e.target.value)} />
            </Field>
          </>
        )}
        {type === "command" && (
          <Field
            label={t("serviceAdvanced.health.command")}
            htmlFor="h-cmd"
            hint={t("serviceAdvanced.health.commandHint")}
            className="md:col-span-2"
          >
            <Input
              id="h-cmd"
              className="font-mono"
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              placeholder="sh -c 'curl -fs localhost:3000/health'"
            />
          </Field>
        )}
      </div>
      {noNetwork && (
        <p className="m-0 text-[12.5px] text-muted-foreground" data-testid="health-no-network">
          {t("serviceAdvanced.health.noNetwork")}
        </p>
      )}
      {type === "default" && <DefaultCheck service={service} />}
      {type !== "default" && (
        <FieldGrid className="grid-cols-2 md:grid-cols-4">
          <Field label={t("serviceAdvanced.health.interval")} htmlFor="h-int">
            <Input id="h-int" inputMode="numeric" value={interval} onChange={(e) => setIntervalSeconds(e.target.value)} />
          </Field>
          <Field label={t("serviceAdvanced.health.timeout")} htmlFor="h-to">
            <Input id="h-to" inputMode="numeric" value={timeout} onChange={(e) => setTimeoutSeconds(e.target.value)} />
          </Field>
          <Field label={t("serviceAdvanced.health.startPeriod")} htmlFor="h-sp">
            <Input id="h-sp" inputMode="numeric" value={start} onChange={(e) => setStart(e.target.value)} />
          </Field>
          <Field label={t("serviceAdvanced.health.failures")} htmlFor="h-fail">
            <Input id="h-fail" inputMode="numeric" value={failures} onChange={(e) => setFailures(e.target.value)} />
          </Field>
        </FieldGrid>
      )}
      <div className="grid gap-4 border-t border-divider pt-4 md:grid-cols-2">
        <Field label={t("serviceAdvanced.deploy.mode")} hint={t(`serviceAdvanced.deploy.${mode}Hint`)}>
          <Select value={mode} onValueChange={(v) => setMode(v as typeof mode)}>
            <SelectTrigger aria-label={t("serviceAdvanced.deploy.mode")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="rolling">{t("serviceAdvanced.deploy.rolling")}</SelectItem>
              <SelectItem value="recreate">{t("serviceAdvanced.deploy.recreate")}</SelectItem>
            </SelectContent>
          </Select>
        </Field>
        <Field label={t("serviceAdvanced.deploy.healthTimeout")} htmlFor="d-ht" hint={t("serviceAdvanced.deploy.healthTimeoutHint")}>
          <Input id="d-ht" inputMode="numeric" value={healthTimeout} onChange={(e) => setHealthTimeout(e.target.value)} />
        </Field>
      </div>
    </SectionCard>
  );
}

/** What applies without a check of the service's own: the image's HEALTHCHECK, TCP on the first port, or running. */
function DefaultCheck({ service }: { service: ServiceDetail }) {
  const hasPort = service.ports.some((p) => p.protocol === "tcp");
  const hint = service.imageHealthCheck
    ? t("serviceAdvanced.health.imageCheckHint")
    : hasPort && service.kind === "app"
      ? t("serviceAdvanced.health.tcpCheckHint")
      : null;
  return (
    <div className="flex flex-col gap-1">
      <p className="m-0 font-mono text-[12.5px] text-ink-strong">{defaultCheckText(service)}</p>
      {hint && <p className="m-0 text-[12.5px] text-muted-foreground">{hint}</p>}
    </div>
  );
}

function CrashCard({ service }: { service: ServiceDetail }) {
  const [restart, setRestart] = useState(service.crashPolicy.restart);
  const [stopAfter, setStopAfter] = useState(String(service.crashPolicy.stopAfterCrashes));
  const save = useOpMutation(services.setCrashPolicy, { onSuccess: useSaved() });
  return (
    <SectionCard
      title={t("serviceAdvanced.crash.title")}
      description={t("serviceAdvanced.crash.description", { seconds: service.restartDelaySeconds })}
      footer={
        <>
          <Button
            size="sm"
            variant="primary"
            disabled={save.isPending}
            onClick={() =>
              save.mutate({ serviceId: service.id, restart, stopAfterCrashes: restart ? (parseIntOrNull(stopAfter) ?? 0) : 0 })
            }
          >
            {t("service.save")}
          </Button>
          <span>{t("serviceAdvanced.crash.appliesNow")}</span>
          <MutationError error={save.error} />
        </>
      }
    >
      <ToggleRow
        title={t("serviceAdvanced.crash.restart")}
        description={t("serviceAdvanced.crash.restartHint", { seconds: service.restartDelaySeconds })}
        control={<Switch checked={restart} onCheckedChange={setRestart} aria-label={t("serviceAdvanced.crash.restart")} />}
      />
      {restart && (
        <Field
          label={t("serviceAdvanced.crash.stopAfter")}
          htmlFor="c-stop"
          hint={t("serviceAdvanced.crash.stopAfterHint")}
          className="max-w-xs"
        >
          <Input id="c-stop" inputMode="numeric" value={stopAfter} onChange={(e) => setStopAfter(e.target.value)} />
        </Field>
      )}
    </SectionCard>
  );
}

type PlacementRow = { nodeId: string; replicas: string };
/** Select value for "no entry node set": Radix refuses an empty item value. */
const firstEntry = "first";

function PlacementCard({ service }: { service: ServiceDetail }) {
  const nodes = useOp(builds.getSettings, { serviceId: service.id }, { retry: retryOp });
  const [rows, setRows] = useState<PlacementRow[]>(service.placements.map((p) => ({ nodeId: p.nodeId, replicas: String(p.replicas) })));
  const [sticky, setSticky] = useState(service.stickySessions);
  const [entry, setEntry] = useState<string | null>(service.entryNodeId);
  const save = useOpMutation(services.setPlacements, { onSuccess: useSaved() });
  // Other nodes wait for a running deploy, which rolls out on the nodes it started with (replica counts do not).
  const busy = useActiveDeploy(service.id) !== null;
  const nodesChanged =
    rows.length !== service.placements.length || rows.some((r) => !service.placements.some((p) => p.nodeId === r.nodeId));
  const waits = busy && nodesChanged;
  const hasVolumes = volumesOf(service).length > 0;
  const all =
    nodes.data?.nodes ?? service.placements.map((p) => ({ id: p.nodeId, name: p.nodeName, online: true, canBuild: false, queued: 0 }));
  const free = all.filter((n) => !rows.some((r) => r.nodeId === n.id));
  const total = rows.reduce((sum, r) => sum + (parseIntOrNull(r.replicas) ?? 1), 0);
  // The entry node must be one of the rows; when it is gone the panel falls back to the first one.
  const entryNodeId = rows.length > 1 && entry && rows.some((r) => r.nodeId === entry) ? entry : null;
  const nodeName = (id: string) => all.find((n) => n.id === id)?.name ?? id;

  return (
    <SectionCard
      title={t("serviceAdvanced.placement.title")}
      description={t("serviceAdvanced.placement.description")}
      footer={
        <>
          <Button
            size="sm"
            variant="primary"
            disabled={save.isPending || rows.length === 0 || waits}
            title={waits ? t("serviceAdvanced.placement.deployBusy") : undefined}
            onClick={() =>
              save.mutate({
                serviceId: service.id,
                placements: rows.map((r) => ({ nodeId: r.nodeId, replicas: Math.min(32, Math.max(1, parseIntOrNull(r.replicas) ?? 1)) })),
                stickySessions: sticky,
                entryNodeId,
              })
            }
          >
            {t("service.save")}
          </Button>
          <span>{waits ? t("serviceAdvanced.placement.deployBusy") : t("serviceAdvanced.placement.deploysNow", { count: total })}</span>
          <MutationError error={save.error} />
        </>
      }
    >
      {rows.map((r, i) => (
        <div key={r.nodeId} className="flex items-end gap-2">
          <Field label={i === 0 ? t("serviceAdvanced.placement.node") : ""} className="flex-1">
            <Select value={r.nodeId} onValueChange={(v) => setRows(rows.map((x, j) => (j === i ? { ...x, nodeId: v } : x)))}>
              <SelectTrigger aria-label={t("serviceAdvanced.placement.node")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {all
                  .filter((n) => n.id === r.nodeId || !rows.some((x) => x.nodeId === n.id))
                  .map((n) => (
                    <SelectItem key={n.id} value={n.id}>
                      {n.name}
                      {!n.online ? ` · ${t("serviceSource.build.offline")}` : ""}
                    </SelectItem>
                  ))}
              </SelectContent>
            </Select>
          </Field>
          <Field label={i === 0 ? t("serviceAdvanced.placement.replicas") : ""} className="w-28">
            <Input
              inputMode="numeric"
              aria-label={t("serviceAdvanced.placement.replicas")}
              value={r.replicas}
              onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, replicas: e.target.value } : x)))}
            />
          </Field>
          <Button
            size="icon"
            variant="ghost"
            className="size-[38px]"
            disabled={rows.length === 1}
            aria-label={t("service.remove")}
            onClick={() => setRows(rows.filter((_, j) => j !== i))}
          >
            <IconTrash size={15} />
          </Button>
        </div>
      ))}
      {hasVolumes ? (
        <Callout tone="neutral">{t("serviceAdvanced.placement.volumes")}</Callout>
      ) : (
        free.length > 0 && (
          <Button size="sm" className="self-start" onClick={() => setRows([...rows, { nodeId: free[0]?.id ?? "", replicas: "1" }])}>
            <IconPlus size={14} />
            {t("serviceAdvanced.placement.addNode")}
          </Button>
        )
      )}
      {rows.length > 1 && (
        <Field label={t("serviceAdvanced.placement.entry")} hint={t("serviceAdvanced.placement.entryHint")} className="max-w-sm">
          <Select value={entryNodeId ?? firstEntry} onValueChange={(v) => setEntry(v === firstEntry ? null : v)}>
            <SelectTrigger aria-label={t("serviceAdvanced.placement.entry")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={firstEntry}>
                {t("serviceAdvanced.placement.entryFirst", { name: nodeName(rows[0]?.nodeId ?? "") })}
              </SelectItem>
              {rows.slice(1).map((r) => (
                <SelectItem key={r.nodeId} value={r.nodeId}>
                  {nodeName(r.nodeId)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      )}
      <ToggleRow
        title={t("serviceAdvanced.placement.sticky")}
        description={t("serviceAdvanced.placement.stickyHint")}
        control={<Switch checked={sticky} onCheckedChange={setSticky} aria-label={t("serviceAdvanced.placement.sticky")} />}
      />
    </SectionCard>
  );
}

/**
 * Resource limits apply on the next deploy. A database has no Deploy
 * button, so its card saves and restarts it in one go (a recreate deploy of
 * the image it runs: offline for a few seconds, the data stays).
 */
function ResourcesCard({ service }: { service: ServiceDetail }) {
  const database = isDatabaseKind(service.kind);
  const r = service.resources;
  const toMb = (v: number | null) => (v == null ? "" : String(Math.round(v / mb)));
  const [memory, setMemory] = useState(toMb(r.memoryLimitBytes));
  const [reservation, setReservation] = useState(toMb(r.memoryReservationBytes));
  const [weight, setWeight] = useState(r.cpuWeight == null ? "" : String(r.cpuWeight));
  const [pids, setPids] = useState(r.pidsLimit == null ? "" : String(r.pidsLimit));
  const [confirm, setConfirm] = useState(false);
  const saved = useSaved();
  const invalidate = useInvalidate();
  const save = useOpMutation(services.setResources, { onSuccess: database ? undefined : saved });
  const deploy = useOpMutation(deployments.deploy);
  const bytes = (s: string) => {
    const n = parseIntOrNull(s);
    return n == null ? null : n * mb;
  };
  const input = {
    serviceId: service.id,
    memoryLimitBytes: bytes(memory),
    memoryReservationBytes: bytes(reservation),
    cpuWeight: parseIntOrNull(weight),
    pidsLimit: parseIntOrNull(pids),
  };
  const restart = async () => {
    await save.mutateAsync(input);
    await deploy.mutateAsync({ serviceId: service.id });
    invalidate(services.get, deployments.list);
    toast.success(t("serviceAdvanced.resources.restarted", { name: service.name }));
  };
  return (
    <SectionCard
      title={t("serviceAdvanced.resources.title")}
      description={t("serviceAdvanced.resources.description")}
      footer={
        <>
          <Button
            size="sm"
            variant="primary"
            disabled={save.isPending || deploy.isPending}
            onClick={() => (database ? setConfirm(true) : save.mutate(input))}
          >
            {database ? t("serviceAdvanced.resources.saveAndRestart") : t("service.save")}
          </Button>
          <span>{database ? t("serviceAdvanced.resources.restartHint") : t("serviceAdvanced.nextDeploy")}</span>
          <MutationError error={save.error ?? deploy.error} />
          {database && (
            <ConfirmDialog
              open={confirm}
              onOpenChange={setConfirm}
              title={t("serviceAdvanced.resources.restartTitle", { name: service.name })}
              description={t("serviceAdvanced.resources.restartBody")}
              confirmLabel={t("serviceAdvanced.resources.saveAndRestart")}
              onConfirm={restart}
            />
          )}
        </>
      }
    >
      <FieldGrid className="grid-cols-2 md:grid-cols-4">
        <Field label={t("serviceAdvanced.resources.memory")} htmlFor="r-mem" hint={t("serviceAdvanced.resources.emptyOff")}>
          <Input id="r-mem" inputMode="numeric" value={memory} onChange={(e) => setMemory(e.target.value)} placeholder="MB" />
        </Field>
        <Field label={t("serviceAdvanced.resources.reservation")} htmlFor="r-res" hint={t("serviceAdvanced.resources.emptyOff")}>
          <Input id="r-res" inputMode="numeric" value={reservation} onChange={(e) => setReservation(e.target.value)} placeholder="MB" />
        </Field>
        <Field label={t("serviceAdvanced.resources.cpuWeight")} htmlFor="r-cpu" hint={t("serviceAdvanced.resources.cpuWeightHint")}>
          <Input id="r-cpu" inputMode="numeric" value={weight} onChange={(e) => setWeight(e.target.value)} placeholder="100" />
        </Field>
        <Field label={t("serviceAdvanced.resources.pids")} htmlFor="r-pids" hint={t("serviceAdvanced.resources.emptyOff")}>
          <Input id="r-pids" inputMode="numeric" value={pids} onChange={(e) => setPids(e.target.value)} />
        </Field>
      </FieldGrid>
    </SectionCard>
  );
}

type DatabaseEngine = (typeof databases.databaseEngineIds)[number];
const nativePasswordFlag = "--mysql-native-password=ON";

// A database's command, for server options (a MariaDB started with
// mariadbd --max-connections=...). It is saved with a restart, like its
// limits: a database deploys in recreate mode, so a command it does not
// start with fails the deploy and the old container starts again. The
// panel refuses a Redis, Valkey or KeyDB command without its password
// variable (services.update).
function DatabaseCommandCard({ service }: { service: ServiceDetail }) {
  const engine = service.kind as DatabaseEngine;
  const [command, setCommand] = useState(joinArgs(service.container.command));
  const [confirm, setConfirm] = useState(false);
  const invalidate = useInvalidate();
  const save = useOpMutation(services.update);
  const deploy = useOpMutation(deployments.deploy);
  const restart = async () => {
    await save.mutateAsync({ serviceId: service.id, container: { command: splitArgs(command) } });
    await deploy.mutateAsync({ serviceId: service.id });
    invalidate(services.get, deployments.list);
    toast.success(t("serviceAdvanced.dbCommand.restarted", { name: service.name }));
  };
  const hints = [t(`serviceAdvanced.dbCommand.examples.${engine}`)];
  if (engine === "mysql" && service.container.command.includes(nativePasswordFlag))
    hints.push(t("serviceAdvanced.dbCommand.nativePassword"));
  return (
    <SectionCard
      title={t("serviceAdvanced.dbCommand.title")}
      description={t("serviceAdvanced.dbCommand.description")}
      footer={
        <>
          <Button size="sm" variant="primary" disabled={save.isPending || deploy.isPending} onClick={() => setConfirm(true)}>
            {t("serviceAdvanced.dbCommand.saveAndRestart")}
          </Button>
          <span>{t("serviceAdvanced.dbCommand.restartHint")}</span>
          <MutationError error={save.error ?? deploy.error} />
          <ConfirmDialog
            open={confirm}
            onOpenChange={setConfirm}
            title={t("serviceAdvanced.dbCommand.restartTitle", { name: service.name })}
            description={t("serviceAdvanced.dbCommand.restartBody")}
            confirmLabel={t("serviceAdvanced.dbCommand.saveAndRestart")}
            onConfirm={restart}
          />
        </>
      }
    >
      <Field label={t("serviceAdvanced.dbCommand.label")} htmlFor="db-cmd" hint={hints.join(" ")}>
        <Input
          id="db-cmd"
          className="font-mono"
          value={command}
          onChange={(e) => setCommand(e.target.value)}
          placeholder={t("serviceAdvanced.dbCommand.emptyImage")}
        />
      </Field>
    </SectionCard>
  );
}

type Port = ServiceDetail["ports"][number];
type InitProcess = NonNullable<ServiceDetail["container"]["init"]>;

function ContainerCard({ service }: { service: ServiceDetail }) {
  const c = service.container;
  const [command, setCommand] = useState(joinArgs(c.command));
  const [entrypoint, setEntrypoint] = useState(joinArgs(c.entrypoint));
  const [workingDir, setWorkingDir] = useState(c.workingDir);
  const [user, setUser] = useState(c.user);
  const [stopSignal, setStopSignal] = useState(c.stopSignal);
  const [grace, setGrace] = useState(String(c.stopGraceSeconds));
  const [init, setInit] = useState<InitProcess>(c.init ?? "auto");
  const [ports, setPorts] = useState<Port[]>(service.ports);
  const save = useOpMutation(services.update, { onSuccess: useSaved() });
  // A service without a network takes no ports (the panel refuses them): only taking away ones it still has.
  const noNetwork = hasNoNetwork(service);
  const portList = ports.filter((p) => p.containerPort > 0);
  const sendPorts = !(noNetwork && portList.length === 0 && service.ports.length === 0);
  const input: OpInput<typeof services.update> = {
    serviceId: service.id,
    container: {
      command: splitArgs(command),
      entrypoint: splitArgs(entrypoint),
      workingDir: workingDir.trim(),
      user: user.trim(),
      stopSignal: stopSignal.trim().toUpperCase(),
      stopGraceSeconds: parseIntOrNull(grace) ?? 10,
      init,
    },
    ...(sendPorts ? { ports: portList } : {}),
  };
  // What points at the main port follows it (services.update): an app's own ports, not the panel's.
  const mainPort = service.kind === "app" && !service.parentId && !isPanelService(service) ? mainPortNote(service, ports) : null;
  return (
    <SectionCard
      title={t("serviceAdvanced.container.title")}
      description={t("serviceAdvanced.container.description")}
      footer={
        <>
          <Button size="sm" variant="primary" disabled={save.isPending} onClick={() => save.mutate(input)}>
            {t("service.save")}
          </Button>
          <span>{t("serviceAdvanced.nextDeploy")}</span>
          <MutationError error={save.error} />
        </>
      }
    >
      <div className="grid gap-4 md:grid-cols-2">
        <Field label={t("serviceAdvanced.container.command")} htmlFor="ct-cmd" hint={t("serviceAdvanced.container.emptyImage")}>
          <Input id="ct-cmd" className="font-mono" value={command} onChange={(e) => setCommand(e.target.value)} />
        </Field>
        <Field label={t("serviceAdvanced.container.entrypoint")} htmlFor="ct-ep" hint={t("serviceAdvanced.container.emptyImage")}>
          <Input id="ct-ep" className="font-mono" value={entrypoint} onChange={(e) => setEntrypoint(e.target.value)} />
        </Field>
        <Field label={t("serviceAdvanced.container.workingDir")} htmlFor="ct-wd">
          <Input id="ct-wd" className="font-mono" value={workingDir} onChange={(e) => setWorkingDir(e.target.value)} />
        </Field>
        <Field label={t("serviceAdvanced.container.user")} htmlFor="ct-user">
          <Input id="ct-user" className="font-mono" value={user} onChange={(e) => setUser(e.target.value)} />
        </Field>
        <Field label={t("serviceAdvanced.container.stopSignal")} htmlFor="ct-sig">
          <Input
            id="ct-sig"
            className="font-mono"
            value={stopSignal}
            onChange={(e) => setStopSignal(e.target.value)}
            placeholder="SIGTERM"
          />
        </Field>
        <Field label={t("serviceAdvanced.container.grace")} htmlFor="ct-grace">
          <Input id="ct-grace" inputMode="numeric" value={grace} onChange={(e) => setGrace(e.target.value)} />
        </Field>
        <Field label={t("serviceAdvanced.container.init")} hint={t(`serviceAdvanced.container.initHints.${init}`)}>
          <Select value={init} onValueChange={(v) => setInit(v as InitProcess)}>
            <SelectTrigger aria-label={t("serviceAdvanced.container.init")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(["auto", "on", "off"] as const).map((m) => (
                <SelectItem key={m} value={m}>
                  {t(`serviceAdvanced.container.inits.${m}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      </div>
      <div className="flex flex-col gap-2 border-t border-divider pt-4">
        <span className="text-[13px] font-medium text-ink-strong">{t("serviceAdvanced.container.ports")}</span>
        <span className="text-xs text-muted-foreground">
          {noNetwork ? t("serviceAdvanced.container.noNetworkPorts") : t("serviceAdvanced.container.portsHint")}
        </span>
        {ports.map((p, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: unsaved form rows have no id
          <div key={`${i}-${p.protocol}`} className="flex items-center gap-2">
            <Input
              className="w-32 font-mono"
              inputMode="numeric"
              aria-label={t("serviceDomains.form.port")}
              disabled={noNetwork}
              value={p.containerPort || ""}
              onChange={(e) => setPorts(ports.map((x, j) => (j === i ? { ...x, containerPort: Number(e.target.value) || 0 } : x)))}
            />
            <Select
              value={p.protocol}
              disabled={noNetwork}
              onValueChange={(v) => setPorts(ports.map((x, j) => (j === i ? { ...x, protocol: v as Port["protocol"] } : x)))}
            >
              <SelectTrigger className="w-24" aria-label={t("serviceAdvanced.container.protocol")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="tcp">TCP</SelectItem>
                <SelectItem value="udp">UDP</SelectItem>
              </SelectContent>
            </Select>
            <Button
              size="icon"
              variant="ghost"
              className="size-[38px]"
              aria-label={t("service.remove")}
              onClick={() => setPorts(ports.filter((_, j) => j !== i))}
            >
              <IconTrash size={15} />
            </Button>
          </div>
        ))}
        {mainPort && (
          <p className="text-xs text-ink-strong" role="status">
            {mainPort}
          </p>
        )}
        <Button
          size="sm"
          className="self-start"
          disabled={noNetwork}
          onClick={() => setPorts([...ports, { containerPort: 0, protocol: "tcp" }])}
        >
          <IconPlus size={14} />
          {t("serviceAdvanced.container.addPort")}
        </Button>
      </div>
    </SectionCard>
  );
}

function CronScheduleCard({ service }: { service: ServiceDetail }) {
  const c = service.cron;
  const [schedule, setSchedule] = useState(c?.schedule ?? "0 3 * * *");
  const [timeZone, setTimeZone] = useState(c?.timeZone ?? "UTC");
  const [command, setCommand] = useState(joinArgs(c?.command ?? []));
  const [timeout, setTimeoutSeconds] = useState(String(c?.timeoutSeconds ?? 3600));
  const [concurrency, setConcurrency] = useState(c?.concurrency ?? "forbid");
  const save = useOpMutation(services.update, { onSuccess: useSaved() });
  return (
    <SectionCard
      title={t("serviceAdvanced.cron.title")}
      description={t("serviceAdvanced.cron.description")}
      footer={
        <>
          <Button
            size="sm"
            variant="primary"
            disabled={save.isPending}
            onClick={() =>
              save.mutate({
                serviceId: service.id,
                cron: {
                  schedule: schedule.trim(),
                  timeZone: timeZone.trim(),
                  command: splitArgs(command),
                  timeoutSeconds: parseIntOrNull(timeout) ?? 3600,
                  concurrency,
                },
              })
            }
          >
            {t("service.save")}
          </Button>
          <MutationError error={save.error} />
        </>
      }
    >
      <div className="grid gap-4 md:grid-cols-2">
        <Field label={t("serviceCron.schedule")} htmlFor="cs-s" hint={describeCron(schedule)}>
          <Input id="cs-s" className="font-mono" value={schedule} onChange={(e) => setSchedule(e.target.value)} />
        </Field>
        <Field label={t("serviceCron.timeZone")} htmlFor="cs-tz">
          <Input id="cs-tz" className="font-mono" value={timeZone} onChange={(e) => setTimeZone(e.target.value)} />
        </Field>
        <Field label={t("serviceCron.command")} htmlFor="cs-cmd" hint={t("serviceAdvanced.container.emptyImage")}>
          <Input id="cs-cmd" className="font-mono" value={command} onChange={(e) => setCommand(e.target.value)} />
        </Field>
        <Field label={t("serviceCron.timeout")} htmlFor="cs-to">
          <Input id="cs-to" inputMode="numeric" value={timeout} onChange={(e) => setTimeoutSeconds(e.target.value)} />
        </Field>
        <Field label={t("serviceCron.concurrency")}>
          <Select value={concurrency} onValueChange={(v) => setConcurrency(v as typeof concurrency)}>
            <SelectTrigger aria-label={t("serviceCron.concurrency")}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(["forbid", "allow", "replace"] as const).map((x) => (
                <SelectItem key={x} value={x}>
                  {t(`serviceCron.concurrencyOptions.${x}`)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      </div>
    </SectionCard>
  );
}
