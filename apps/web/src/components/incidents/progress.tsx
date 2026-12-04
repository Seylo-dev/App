// The stepper over an incident that is not over yet (Ongoing.dc.html):
// done steps get a green check, the current one an amber pulse on an amber
// ground, the ones to come their number. steps.ts decides which is which.

import { Card } from "@seylo/ui/components/card";
import { cn } from "@seylo/ui/lib/utils";
import { IconCheck, IconMinus, IconX } from "@tabler/icons-react";
import { t } from "../../i18n/t";
import type { Incident } from "./format";
import { progressSteps, type StepState } from "./steps";

export function ProgressSteps({ incident }: { incident: Incident }) {
  const steps = progressSteps(incident);
  return (
    <Card aria-label={t("incidents.steps.label")} className="flex-row flex-wrap gap-2 p-3.5">
      <ol className="m-0 flex w-full list-none flex-wrap gap-2 p-0">
        {steps.map((step, i) => (
          <li
            key={step.id}
            data-state={step.state}
            aria-current={step.state === "current" ? "step" : undefined}
            className={cn(
              "flex min-w-0 flex-[1_1_160px] items-center gap-2.5 rounded-control px-2.5 py-2",
              step.state === "current" && "bg-chip-amber-bg",
            )}
          >
            <StepMark state={step.state} index={i + 1} />
            <span className="flex min-w-0 flex-col">
              <span
                className={cn(
                  "text-[13px] font-medium",
                  step.state === "current" ? "text-chip-amber-fg" : step.state === "pending" && "text-ink-strong",
                )}
              >
                {step.label}
              </span>
              <span
                className={cn("truncate text-xs tabular-nums", step.state === "current" ? "text-chip-amber-fg" : "text-muted-foreground")}
              >
                {step.hint}
              </span>
            </span>
          </li>
        ))}
      </ol>
    </Card>
  );
}

function StepMark({ state, index }: { state: StepState; index: number }) {
  const base = "inline-flex size-[22px] shrink-0 items-center justify-center rounded-full";
  switch (state) {
    case "done":
      return (
        <span className={cn(base, "bg-chip-green-bg text-chip-green-fg")}>
          <IconCheck size={13} stroke={2.6} aria-hidden="true" />
        </span>
      );
    case "current":
      return (
        <span className={cn(base, "animate-pulse bg-status-busy")}>
          <span className="size-2 rounded-full bg-card" />
        </span>
      );
    case "failed":
      return (
        <span className={cn(base, "bg-chip-red-bg text-chip-red-fg")}>
          <IconX size={13} stroke={2.6} aria-hidden="true" />
        </span>
      );
    case "skipped":
      return (
        <span className={cn(base, "bg-muted text-muted-foreground")}>
          <IconMinus size={13} stroke={2.6} aria-hidden="true" />
        </span>
      );
    case "pending":
      return <span className={cn(base, "bg-muted text-[11px] font-semibold text-muted-foreground")}>{index}</span>;
  }
}
