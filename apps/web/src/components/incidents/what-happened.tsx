// "What happened" on an incident's page (Incident.dc.html): the model, the
// checks it read and what it cost; the verdict's summary with its Impact
// and Not related boxes; and a box that asks the assistant about the
// incident (a new chat, opened where the assistant lives: its page, else
// the bubble). Before there is a verdict it says where the analysis is:
// running, failed (with the panel's reason and Run again), skipped (the AI
// is off or out of budget, with a link to Settings > AI), or not run.

import { ai, incidents } from "@seylo/ops";
import { opQueryKey, useOpClient } from "@seylo/ops/react";
import { Alert } from "@seylo/ui/components/alert";
import { Button } from "@seylo/ui/components/button";
import { Card, CardTitle } from "@seylo/ui/components/card";
import { IconArrowUp, IconLoader2, IconSparkles } from "@tabler/icons-react";
import { Link } from "@tanstack/react-router";
import { type FormEvent, useState } from "react";
import { t } from "../../i18n/t";
import { queryClient } from "../../lib/api";
import { useAssistant, useAssistantAccess } from "../assistant/assistant-context";
import { formatUsd } from "../settings/format";
import { useSettingsMutation } from "../settings/mutation";
import { toastError } from "../settings/op-state";
import { type Incident, modelLabel } from "./format";

export function WhatHappened({ incident, canManage }: { incident: Incident; canManage: boolean }) {
  const { verdict } = incident;
  const model = modelLabel(incident.model);
  return (
    <Card className="gap-3.5">
      <div className="flex flex-wrap items-center gap-2">
        <IconSparkles size={16} stroke={1.8} aria-hidden="true" className="text-chip-violet-fg" />
        <CardTitle>{t("incidents.what.title")}</CardTitle>
        {model && incident.analysis === "done" && (
          <span className="ml-auto text-xs text-muted-foreground">
            {t("incidents.what.meta", {
              model,
              checks: t("incidents.what.checks", { count: incident.checksRun }),
              cost: formatUsd(incident.costUsd),
            })}
          </span>
        )}
      </div>
      {incident.analysis !== "done" && <AnalysisState incident={incident} canManage={canManage} />}
      {/* A new analysis replaces the verdict: while it runs, the old one stays out of sight. */}
      {verdict && incident.analysis !== "running" && <VerdictBody verdict={verdict} />}
      <AskBox incident={incident} />
    </Card>
  );
}

function VerdictBody({ verdict }: { verdict: NonNullable<Incident["verdict"]> }) {
  return (
    <>
      <p className="m-0 text-sm leading-relaxed">{verdict.summary}</p>
      {(verdict.impact.length > 0 || verdict.notRelated.length > 0) && (
        <div className="flex flex-wrap gap-3">
          {verdict.impact.length > 0 && <Box title={t("incidents.what.impact")} lines={verdict.impact} />}
          {verdict.notRelated.length > 0 && <Box title={t("incidents.what.notRelated")} lines={verdict.notRelated} />}
        </div>
      )}
    </>
  );
}

function Box({ title, lines }: { title: string; lines: string[] }) {
  return (
    <div className="flex min-w-0 flex-[1_1_240px] flex-col gap-1 rounded-control bg-raised px-3.5 py-3">
      <span className="text-xs font-semibold text-ink-strong">{title}</span>
      {lines.map((line) => (
        <span key={line} className="text-[13px] leading-normal text-ink-strong">
          {line}
        </span>
      ))}
    </div>
  );
}

function AnalysisState({ incident, canManage }: { incident: Incident; canManage: boolean }) {
  const reanalyze = useSettingsMutation(incidents.reanalyze, {
    invalidates: [incidents.get, incidents.list],
    success: t("incidents.detail.reanalyzed"),
    failure: t("incidents.detail.reanalyzeFailed"),
  });
  switch (incident.analysis) {
    case "running":
      return (
        <p className="m-0 flex items-start gap-2 text-sm leading-relaxed text-ink-strong">
          <IconLoader2 size={16} stroke={1.8} aria-hidden="true" className="mt-0.5 shrink-0 animate-spin text-chip-violet-fg" />
          {t("incidents.what.running")}
        </p>
      );
    case "failed":
      return (
        <Alert
          tone="danger"
          title={t("incidents.what.failed")}
          action={
            canManage && (
              <Button size="sm" disabled={reanalyze.isPending} onClick={() => reanalyze.mutate({ incidentId: incident.id })}>
                {t("incidents.what.runAgain")}
              </Button>
            )
          }
        >
          {incident.analysisError ?? t("common.unknownError")}
        </Alert>
      );
    case "skipped":
      return (
        <Alert tone="neutral">
          {t("incidents.what.skipped")} {canManage && <Link to="/settings/ai">{t("incidents.what.skippedLink")}</Link>}
        </Alert>
      );
    case "waiting":
      return (
        <p className="m-0 text-sm text-muted-foreground">
          {incident.status === "resolved" ? t("incidents.what.closed") : t("incidents.what.waiting")}
        </p>
      );
    case "done":
      return null;
  }
}

/** Starts a chat with the assistant about this incident, then shows it. Only while the assistant is there for the viewer. */
function AskBox({ incident }: { incident: Incident }) {
  const access = useAssistantAccess();
  const assistant = useAssistant();
  const client = useOpClient();
  const [question, setQuestion] = useState("");
  const [busy, setBusy] = useState(false);
  if (!access.available) return null;

  async function ask(event: FormEvent) {
    event.preventDefault();
    const text = question.trim();
    if (!text || busy) return;
    setBusy(true);
    try {
      const out = await client.call(ai.send, {
        message: t("incidents.ask.message", { id: incident.id, title: incident.title, question: text }),
      });
      void queryClient.invalidateQueries({ queryKey: opQueryKey(ai.conversations) });
      setQuestion("");
      assistant.showChat(out.conversationId);
    } catch (error) {
      toastError(error, t("incidents.ask.failed"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={(event) => void ask(event)} className="flex h-10 items-center gap-2 rounded-control bg-field pr-1.5 pl-3">
      <input
        type="text"
        value={question}
        onChange={(event) => setQuestion(event.target.value)}
        placeholder={t("incidents.ask.placeholder")}
        aria-label={t("incidents.ask.label")}
        maxLength={2000}
        className="min-w-0 flex-1 border-0 bg-transparent text-[13.5px] text-foreground outline-none placeholder:text-ink-ghost"
      />
      <Button type="submit" variant="primary" size="icon" aria-label={t("incidents.ask.send")} disabled={!question.trim() || busy}>
        <IconArrowUp size={15} stroke={2} />
      </Button>
    </form>
  );
}
