// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Build src/agents/builtin.generated.ts from the agent files under specs/agents and the skills' SKILL.md under
 * specs/skills. Run with Bun from the repository root, with the options `--check` and `--root <dir>`. `--check`
 * writes nothing and exits 1 when the file is not what the specs give; `--root` reads the specs, and finds or
 * writes the file, under another tree.
 *
 * The specs are read with the application's own parsers, as strictly as the built-in files are held when
 * they are compiled in, so the file holds exactly what the application would read from a directory. A spec
 * that cannot be used is an error naming its file and line; nothing is guessed.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { type AgentFile, parseAgentFile } from "../src/agents/agent-file.ts";
import { listSkillFiles, readSkillFiles } from "../src/agents/skill-dir.ts";
import { parseSkill, type SkillFile } from "../src/agents/skill-file.ts";

const FILE = "src/agents/builtin.generated.ts";
const USAGE = "usage: bun scripts/gen-builtin.ts [--check] [--root <dir>]";

/** The command line's `--check` and `--root`; anything else is a usage error (exit 2). */
function options(): { check: boolean; root: string } {
  try {
    const { values } = parseArgs({
      args: process.argv.slice(2),
      options: { check: { type: "boolean" }, root: { type: "string", default: "." } },
    });
    return { check: values.check ?? false, root: values.root ?? "." };
  } catch (error) {
    console.error(`${USAGE}\n${(error as Error).message}`);
    process.exit(2);
  }
}

/** The agents of `specs/agents`, by file name; two files naming one agent is an error naming both. */
function readAgents(root: string): AgentFile[] {
  const dir = join(root, "specs", "agents");
  const seen = new Map<string, string>();
  return readdirSync(dir)
    .filter((name) => name.endsWith(".md"))
    .sort()
    .map((name) => {
      const file = `specs/agents/${name}`;
      const agent = parseAgentFile(file, readFileSync(join(dir, name), "utf8"));
      const first = seen.get(agent.name);
      if (first) throw new Error(`${file}: its name "${agent.name}" is also ${first}'s`);
      seen.set(agent.name, file);
      return agent;
    });
}

/** The skills of `specs/skills`, by directory name, with the bundled files a compiled-in skill holds. */
function readSkills(root: string): SkillFile[] {
  const dir = join(root, "specs", "skills");
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
    .map((name) => {
      const at = join(dir, name);
      const files = listSkillFiles(at);
      const { skill } = parseSkill(
        `specs/skills/${name}/SKILL.md`,
        readFileSync(join(at, "SKILL.md"), "utf8"),
        {
          dir: name,
          files,
          resources: readSkillFiles(at, files),
          strict: true,
        },
      );
      return skill;
    });
}

/** The module's text: its header, then both lists as JSON, which escapes each string once. */
function render(agents: readonly AgentFile[], skills: readonly SkillFile[]): string {
  return [
    "// Copyright 2026 Tauric Research",
    "// SPDX-License-Identifier: Apache-2.0",
    "// Generated from specs/; do not edit.",
    'import type { SkillFile } from "./skill-file.js";',
    'import type { AgentFile } from "./agent-file.js";',
    "",
    `export const BUILTIN_AGENTS: readonly AgentFile[] = ${JSON.stringify(agents, null, 2)};`,
    "",
    `export const BUILTIN_SKILLS: readonly SkillFile[] = ${JSON.stringify(skills, null, 2)};`,
    "",
  ].join("\n");
}

/** The lines that differ, `-` the file's and `+` the specs', each with its line: a longest-common-subsequence diff. */
function differences(before: string, after: string): string[] {
  const a = before.split("\n");
  const b = after.split("\n");
  // common[i][j]: how many lines a[i:] and b[j:] share.
  const common: number[][] = Array.from({ length: a.length + 1 }, () => Array(b.length + 1).fill(0));
  const shared = (i: number, j: number) => common[i]?.[j] ?? 0;
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--)
      (common[i] as number[])[j] =
        a[i] === b[j] ? shared(i + 1, j) + 1 : Math.max(shared(i + 1, j), shared(i, j + 1));
  const out: string[] = [];
  const line = (sign: string, index: number, text: string | undefined) =>
    out.push(`${sign}${index + 1} ${text ?? ""}`);
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
    } else if (shared(i + 1, j) >= shared(i, j + 1)) {
      line("-", i, a[i]);
      i++;
    } else {
      line("+", j, b[j]);
      j++;
    }
  }
  for (; i < a.length; i++) line("-", i, a[i]);
  for (; j < b.length; j++) line("+", j, b[j]);
  return out;
}

const { check, root } = options();
const file = join(root, FILE);
const shown = root === "." ? FILE : `${FILE} under ${root}`;
let agents: AgentFile[];
let skills: SkillFile[];
try {
  agents = readAgents(root);
  skills = readSkills(root);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
const text = render(agents, skills);
const current = existsSync(file) ? readFileSync(file, "utf8") : undefined;
if (current === text) {
  console.log(`${shown} is up to date (${agents.length} agents, ${skills.length} skills)`);
} else if (check) {
  const run = `bun scripts/gen-builtin.ts${root === "." ? "" : ` --root ${root}`}`;
  console.error(`${shown} is not what specs/ give; run: ${run}`);
  for (const line of differences(current ?? "", text)) console.error(line);
  process.exit(1);
} else {
  writeFileSync(file, text);
  console.log(`wrote ${shown} (${agents.length} agents, ${skills.length} skills)`);
}
