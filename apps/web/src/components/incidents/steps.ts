// The stepper on an incident that is not over yet (Ongoing.dc.html):
// Detected, First look, Waiting for the nodes, Evidence, Verdict. Each
// step is done, the current one, still to come, failed or skipped, read
// from the incident's status and its analysis state.

import { t } from "../../i18n/t";
import type { Incident } from "./format";
import { utcTime } from "./format";

export type StepState = "done" | "current" | "pending" | "failed" | "skipped";

export interface Step {
  id: "detected" | "firstLook" | "waiting" | "evidence" | "verdict";
  label: string;
  state: StepState;
  /** The line under the label: a time, or what happens next. */
  hint: string;
}

type Input = Pick<Incident, "status" | "analysis" | "detectedAt" | "endedAt" | "analyzedAt" | "firstLooks" | "evidence">;

export function progressSteps(incident: Input): Step[] {
  const away = incident.status === "ongoing";
  const firstLook = incident.firstLooks[0];
  const evidence = incident.evidence.length;
  const { analysis } = incident;

  const evidenceStep = (): Pick<Step, "state" | "hint"> => {
    if (analysis === "waiting") return { state: "pending", hint: t("incidents.steps.evidencePending") };
    if (evidence > 0) return { state: "done", hint: t("incidents.steps.evidenceCount", { count: evidence }) };
    if (analysis === "running") return { state: "current", hint: t("incidents.steps.evidenceRunning") };
    if (analysis === "failed") return { state: "failed", hint: t("incidents.steps.failed") };
    return { state: "skipped", hint: t("incidents.steps.skipped") };
  };
  const verdictStep = (): Pick<Step, "state" | "hint"> => {
    switch (analysis) {
      case "waiting":
        return { state: "pending", hint: t("incidents.steps.verdictPending") };
      case "running":
        return evidence > 0
          ? { state: "current", hint: t("incidents.steps.verdictRunning") }
          : { state: "pending", hint: t("incidents.steps.verdictPending") };
      case "done":
        return { state: "done", hint: incident.analyzedAt ? utcTime(incident.analyzedAt, true) : "" };
      case "failed":
        return { state: "failed", hint: t("incidents.steps.failed") };
      case "skipped":
        return { state: "skipped", hint: t("incidents.steps.skipped") };
    }
  };

  return [
    { id: "detected", label: t("incidents.steps.detected"), state: "done", hint: utcTime(incident.detectedAt, true) },
    firstLook
      ? { id: "firstLook", label: t("incidents.steps.firstLook"), state: "done", hint: utcTime(firstLook.at, true) }
      : {
          id: "firstLook",
          label: t("incidents.steps.firstLook"),
          // A node back before the first look was taken never gets one.
          state: away ? "current" : "skipped",
          hint: away ? t("incidents.steps.firstLookPending") : t("incidents.steps.skipped"),
        },
    away
      ? { id: "waiting", label: t("incidents.steps.waiting"), state: "current", hint: t("incidents.steps.waitingHint") }
      : {
          id: "waiting",
          label: t("incidents.steps.waiting"),
          state: "done",
          hint: incident.endedAt ? t("incidents.steps.back", { at: utcTime(incident.endedAt, true) }) : "",
        },
    { id: "evidence", label: t("incidents.steps.evidence"), ...evidenceStep() },
    { id: "verdict", label: t("incidents.steps.verdict"), ...verdictStep() },
  ];
}
