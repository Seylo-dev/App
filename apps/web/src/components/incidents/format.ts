// How incidents read on screen: lengths of time ("4h 51m"), UTC times (the
// list says "Started (UTC)", an incident's page "12:50:57 - 13:00:17 UTC"),
// cause and status chips' tones, the cause's words and the model's name.
// Pure functions, so they read the same everywhere and are easy to test.

import type { incidents } from "@seylo/ops";
import type { ChipProps } from "@seylo/ui/components/chip";
import { t } from "../../i18n/t";

export type Summary = incidents.IncidentSummary;
export type Incident = incidents.Incident;
export type Cause = incidents.IncidentCause;
type Tone = NonNullable<ChipProps["tone"]>;

/** 41000 -> "41s", 560000 -> "9m 20s", 17460000 -> "4h 51m", 2 days and 3 hours -> "2d 3h". */
export function formatSpan(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return t("incidents.span.seconds", { s: total });
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return t("incidents.span.minutes", { m: minutes, s: total % 60 });
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return t("incidents.span.hours", { h: hours, m: minutes % 60 });
  return t("incidents.span.days", { d: Math.floor(hours / 24), h: hours % 24 });
}

const month = new Intl.DateTimeFormat("en", { month: "short", timeZone: "UTC" });
const pad = (n: number) => String(n).padStart(2, "0");

/** "12:50" in UTC; with seconds "12:50:57". */
export function utcTime(iso: string, seconds = false): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "-";
  const time = `${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`;
  return seconds ? `${time}:${pad(date.getUTCSeconds())}` : time;
}

/** "Dec 4" in UTC. */
export function utcDay(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "-";
  return `${month.format(date)} ${date.getUTCDate()}`;
}

/** "Dec 4, 12:50" in UTC; with seconds "Dec 4, 12:50:57". */
export function utcDateTime(iso: string, seconds = false): string {
  return `${utcDay(iso)}, ${utcTime(iso, seconds)}`;
}

/** Whether two times fall on the same UTC day. */
export function sameUtcDay(a: string, b: string): boolean {
  return new Date(a).toISOString().slice(0, 10) === new Date(b).toISOString().slice(0, 10);
}

/** "Dec 4, 12:50:57 - 13:00:17 UTC", or both days when it ran past midnight. */
export function utcRange(from: string, to: string): string {
  return t("incidents.detail.range", {
    from: utcDateTime(from, true),
    to: sameUtcDay(from, to) ? utcTime(to, true) : utcDateTime(to, true),
  });
}

/** How long the nodes were (or are, while ongoing) away. */
export function downFor(incident: Pick<Summary, "startedAt" | "endedAt">, now: number): number {
  const end = incident.endedAt ? Date.parse(incident.endedAt) : now;
  return Math.max(0, end - Date.parse(incident.startedAt));
}

const causeTones: Record<Cause, Tone> = {
  provider_network: "sky",
  provider_routing: "sky",
  power: "amber",
  server: "red",
  agent: "violet",
  planned: "blue",
  unknown: "gray",
};

export function causeTone(cause: Cause | null): Tone {
  return cause ? causeTones[cause] : "gray";
}

/** The analysis's own label for its cause ("Power or rack"), else the cause's name; null before there is one. */
export function causeText(incident: Pick<Summary, "cause" | "causeLabel">): string | null {
  if (incident.causeLabel) return incident.causeLabel;
  return incident.cause ? t(`incidents.causes.${incident.cause}`) : null;
}

export const statusTones: Record<Summary["status"], Tone> = { ongoing: "red", analyzing: "violet", resolved: "green" };

/** "Opus" for the tier the panel names, else what it sent. */
export function modelLabel(model: string | null): string | null {
  if (!model) return null;
  return model === "opus" || model === "sonnet" ? t(`incidents.models.${model}`) : model;
}

/** Node names, "il-tlv, il-ra", for a row or a sentence. */
export function nodeNames(incident: Pick<Summary, "nodes">): string[] {
  return incident.nodes.map((node) => node.name);
}
