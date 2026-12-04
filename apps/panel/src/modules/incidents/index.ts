// Incidents (since 0.2.27): watched nodes that stop answering, reboot or
// lose their agent get an incident with a look from outside while they are
// down and an AI analysis of the cause once they are back. detect.ts
// notices them, probe.ts looks from outside, evidence.ts reads the node's
// checks, analyze.ts asks the model, ops.ts serves the pages. Off until an
// owner or admin turns it on (Settings > Incidents).
// Contracts: packages/ops/src/ops/incidents.ts, proto incident.proto.

import { lt } from "drizzle-orm";
import { incidentEvidence, incidents, nodes } from "../../db/schema";
import type { Deps } from "../../deps";
import { defineJob } from "../../jobs/queue";
import { defineModule } from "../module";
import { analyzeJob } from "./analyze";
import { detectJob, onConnectionChange, recheckJob, resumeAfterStart } from "./detect";
import { close, get, list, reanalyze, settings, status, updateSettings } from "./ops";
import { forgetNodes, readIncidentSettings, watches } from "./settings";

const pruneJobType = "incidents.prune";
/** Incidents are kept a year; the checks' raw output 90 days. */
const keepIncidentsMs = 365 * 24 * 3600_000;
const keepEvidenceMs = 90 * 24 * 3600_000;

export const pruneJob = defineJob<Record<string, never>>({
  type: pruneJobType,
  maxAttempts: 1,
  async run(_payload, ctx) {
    const now = Date.now();
    ctx.db
      .delete(incidentEvidence)
      .where(lt(incidentEvidence.ranAt, new Date(now - keepEvidenceMs)))
      .run();
    ctx.db
      .delete(incidents)
      .where(lt(incidents.startedAt, new Date(now - keepIncidentsMs)))
      .run();
    forgetNodes(
      ctx.db,
      new Set(
        ctx.db
          .select({ id: nodes.id })
          .from(nodes)
          .all()
          .map((n) => n.id),
      ),
    );
  },
});

function start(deps: Deps): void {
  deps.agents.onConnection((nodeId, online) => onConnectionChange(deps, nodeId, online));
  // The connectivity recorder runs on the watched nodes only.
  deps.agents.desired.contribute({
    name: "incidents",
    node(ctx) {
      const settings = readIncidentSettings(ctx.db);
      if (!watches(settings, ctx.nodeId)) return;
      ctx.settings.connectivity = {
        $typeName: "seylo.agent.v1.ConnectivityRecorder",
        samples: settings.recorderSamples,
        minutes: settings.recorderMinutes,
      };
    },
  });
  deps.schedules.ensure({ key: pruneJobType, jobType: pruneJobType, cron: "17 3 * * *", missedRun: "runOnce" });
  resumeAfterStart(deps);
}

export default defineModule({
  name: "incidents",
  ops: [list, get, status, reanalyze, close, settings, updateSettings],
  jobs: [detectJob, recheckJob, analyzeJob, pruneJob],
  start,
});
