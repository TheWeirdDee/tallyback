import { readdirSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { evidenceRuns, type Db } from "@tallyback/database";
import { evidenceRunSchema } from "@tallyback/shared";

export interface ImportResult {
  imported: string[];
  rejected: { file: string; reason: string }[];
}

/**
 * Loads recorded runs from the repository's evidence directory into the database. Files are validated
 * against the evidence schema; invalid files are rejected and reported, never partially imported.
 */
export async function importEvidence(db: Db, dir: string): Promise<ImportResult> {
  const result: ImportResult = { imported: [], rejected: [] };
  if (!existsSync(dir)) return result;
  for (const f of readdirSync(dir)
    .filter((x) => x.endsWith(".json"))
    .sort()) {
    try {
      const run = evidenceRunSchema.parse(JSON.parse(readFileSync(join(dir, f), "utf8")));
      await db
        .insert(evidenceRuns)
        .values({
          runId: run.runId,
          scenario: run.scenario,
          commitSha: run.commitSha,
          deploymentId: run.deploymentId,
          startedAt: new Date(run.startedAt),
          endedAt: run.endedAt ? new Date(run.endedAt) : null,
          status: run.status,
          conditions: { ...run.conditions, kind: run.kind },
          links: run.steps.map((s) => ({ label: s.label, chainId: s.chainId, txHash: s.txHash })),
          measurements: run.measurements,
          failures: run.failures,
          record: run,
        })
        .onConflictDoUpdate({
          target: evidenceRuns.runId,
          set: {
            status: run.status,
            endedAt: run.endedAt ? new Date(run.endedAt) : null,
            conditions: { ...run.conditions, kind: run.kind },
            measurements: run.measurements,
            failures: run.failures,
            record: run,
          },
        });
      result.imported.push(run.runId);
    } catch (e) {
      result.rejected.push({
        file: f,
        reason: e instanceof Error ? e.message.slice(0, 300) : "invalid",
      });
    }
  }
  return result;
}
