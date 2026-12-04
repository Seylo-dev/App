// The right column of an incident's page (Incident.dc.html): what to do,
// the ticket for the provider with a Copy button, and the details (nodes
// with their address, when it started, ended and was opened, the model and
// what the analysis cost).

import { Button } from "@seylo/ui/components/button";
import { Card, CardTitle } from "@seylo/ui/components/card";
import { useCopy } from "@seylo/ui/components/copy-field";
import { IconCheck, IconCopy } from "@tabler/icons-react";
import { Link } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { t } from "../../i18n/t";
import { useServerNow } from "../service/use-now";
import { formatUsd } from "../settings/format";
import { downFor, formatSpan, type Incident, modelLabel, sameUtcDay, utcDateTime, utcTime } from "./format";

export function WhatToDo({ steps }: { steps: { title: string; detail: string }[] }) {
  return (
    <Card className="gap-3">
      <CardTitle>{t("incidents.todo.title")}</CardTitle>
      <ol className="m-0 flex list-decimal flex-col gap-2 pl-[18px] text-[13.5px] leading-normal marker:text-muted-foreground">
        {steps.map((step) => (
          <li key={step.title}>
            <span className="font-medium">{step.title}</span>
            {step.detail && <span className="block text-[13px] text-muted-foreground">{step.detail}</span>}
          </li>
        ))}
      </ol>
    </Card>
  );
}

export function TicketCard({ ticket }: { ticket: { subject: string; body: string } }) {
  const [copied, copy] = useCopy();
  const text = `Subject: ${ticket.subject}\n\n${ticket.body}`;
  return (
    <Card className="gap-3">
      <div className="flex items-center gap-2">
        <CardTitle>{t("incidents.todo.ticket")}</CardTitle>
        <Button size="sm" className="ml-auto" onClick={() => void copy(text)}>
          {copied ? <IconCheck size={13} stroke={2} aria-hidden="true" /> : <IconCopy size={13} stroke={2} aria-hidden="true" />}
          {copied ? t("incidents.todo.copied") : t("incidents.todo.copy")}
        </Button>
      </div>
      <div className="rounded-control bg-raised px-3.5 py-3 text-[13px] leading-relaxed [overflow-wrap:anywhere] whitespace-pre-line">
        {text}
      </div>
    </Card>
  );
}

/** "12:51:57 UTC" when it is the incident's day, else "Dec 5, 08:02:11 UTC". */
function at(iso: string, day: string): string {
  return t("incidents.details.utc", { at: sameUtcDay(iso, day) ? utcTime(iso, true) : utcDateTime(iso, true) });
}

export function DetailsCard({ incident }: { incident: Incident }) {
  const ongoing = incident.status === "ongoing";
  const now = useServerNow(ongoing ? 1000 : 0);
  const day = incident.startedAt;
  const address = (id: string) => {
    for (const look of incident.firstLooks) {
      const hit = look.panel.find((probe) => probe.nodeId === id) ?? look.peers.find((peer) => peer.targetNodeId === id);
      if (hit) return hit.address;
      if (look.routing?.nodeId === id) return look.routing.address;
    }
    return null;
  };
  const model = modelLabel(incident.model);
  const firstLook = incident.firstLooks[0];
  const rows: [string, ReactNode][] = [
    [
      t("incidents.details.nodes", { count: incident.nodes.length }),
      <span key="nodes" className="flex flex-col items-end gap-0.5">
        {incident.nodes.map((node) => {
          const ip = address(node.id);
          const state = node.backAt
            ? t("incidents.details.backAt", { at: at(node.backAt, day) })
            : ongoing
              ? t("incidents.details.away")
              : null;
          return (
            <span key={node.id} className="text-right">
              <Link to="/nodes" search={{ node: node.id }} className="text-link hover:text-link-hover">
                {node.name}
                {ip && <span className="font-mono text-[12.5px]"> · {ip}</span>}
              </Link>
              {incident.nodes.length > 1 && state && <span className="block text-xs text-muted-foreground">{state}</span>}
              {node.rebooted && <span className="block text-xs text-muted-foreground">{t("incidents.details.rebooted")}</span>}
            </span>
          );
        })}
      </span>,
    ],
    [t("incidents.details.kind"), t(`incidents.kinds.${incident.kind}`)],
    [t("incidents.details.started"), t("incidents.details.utc", { at: utcDateTime(incident.startedAt, true) })],
  ];
  if (incident.endedAt) rows.push([t("incidents.details.ended"), at(incident.endedAt, day)]);
  rows.push([t("incidents.details.duration"), formatSpan(downFor(incident, now))]);
  rows.push([t("incidents.details.detected"), at(incident.detectedAt, day)]);
  if (firstLook) rows.push([t("incidents.details.firstLook"), at(firstLook.at, day)]);
  if (incident.analyzedAt) rows.push([t("incidents.details.analyzedAt"), at(incident.analyzedAt, day)]);
  if (model) rows.push([t("incidents.details.model"), model]);
  if (incident.costUsd > 0) rows.push([t("incidents.details.cost"), formatUsd(incident.costUsd)]);
  return (
    <Card className="gap-0">
      <CardTitle className="mb-2">{t("incidents.details.title")}</CardTitle>
      <dl className="m-0 flex flex-col">
        {rows.map(([label, value]) => (
          <div key={label} className="flex items-start justify-between gap-3 border-t border-divider py-[7px] text-[13px] first:border-t-0">
            <dt className="shrink-0 text-muted-foreground">{label}</dt>
            <dd className="m-0 min-w-0 text-right tabular-nums [overflow-wrap:anywhere]">{value}</dd>
          </div>
        ))}
      </dl>
    </Card>
  );
}
