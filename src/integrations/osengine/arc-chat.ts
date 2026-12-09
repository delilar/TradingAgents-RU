// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { defineTool } from "../../tools/tool.js";
import { arcCommandInput, runArcCommand } from "./arc-command.js";

export function arcTools(env: NodeJS.ProcessEnv, root: string) {
  // Final authorization/run/assessment are operator-only JSON CLI operations.
  // Chat agents may observe lifecycle, never sealed outcomes or authorization.
  return [
    "create",
    "plan",
    "start",
    "pause",
    "resume",
    "cancel",
    "status",
    "budget-status",
    "compare-campaigns",
    "native-adaptive-preview",
    "native-adaptive-prepare",
    "native-adaptive-start",
    "native-adaptive-status",
    "native-adaptive-pause",
    "native-adaptive-resume",
    "native-adaptive-cancel",
    "native-adaptive-report",
    "intent-preview",
    "intent-prepare",
    "role-reports",
    "list",
    "report",
    "hypothesis",
    "memory",
    "loop-plan",
    "loop-run",
    "audit-run",
    "preflight",
    "staged-preflight",
    "staged-plan",
    "staged-run",
    "comparison-plan",
    "comparison-run",
    "final-status",
  ].map((operation) =>
    defineTool({
      name: `research_${operation.replaceAll("-", "_")}_campaign`,
      kind: "data",
      parallelSafe: false,
      description: `ARC ${operation}: operate only on explicit user research requests and a frozen protocol with bounded budget. Historical research only. Screening cannot produce ACCEPT. Never expose sealed results to hypothesis generators.`,
      input: arcCommandInput.omit({ operation: true }),
      output: z.record(z.string(), z.unknown()),
      label: () => `ARC ${operation}`,
      async run(input) {
        const result = await runArcCommand(env, root, { ...input, operation });
        return {
          payload: { result },
          provenance: { source: "local:ARC", subject: input.campaign ?? "campaign" },
          summary: `ARC ${operation} completed`,
        };
      },
    }),
  );
}
