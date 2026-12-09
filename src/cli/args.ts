// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * The command line's words: its flags, the commands and the arguments each takes, the usage text, and
 * what is wrong with a command line before anything runs.
 */
import { parseArgs } from "node:util";
import { APP_NAME, message } from "../contracts/index.js";

export const USAGE = message("cli.usage", { app: APP_NAME });

/** Exit codes besides the headless run's own: wrong usage, missing settings. */
export const EXIT_USAGE = 2;

/** The command line read into its flags and positionals. */
export type Args = ReturnType<typeof parse>;

export function parse(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      prompt: { type: "string", short: "p" },
      limit: { type: "string", multiple: true },
      json: { type: "boolean" },
      yes: { type: "boolean" },
      continue: { type: "boolean", short: "c" },
      resume: { type: "string" },
      model: { type: "string" },
      reasoning: { type: "string" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
}

/** The arguments each command takes after its name; a question takes none. */
const ARGUMENTS: Record<string, number> = {
  key: 1,
  sessions: 2,
  sync: 1,
  portfolio: 1,
  osengine: 2,
  experiments: 3,
  research: 1,
  tinvest: 1,
  login: 2,
  logout: 1,
  update: 0,
};
/** Flags only a question (a session or -p) reads. */
const RUN_FLAGS = ["prompt", "limit", "json", "continue", "resume", "model", "reasoning"] as const;

/**
 * What is wrong with `command`, its arguments `rest` and the flags given, if anything: a flag or an
 * argument that does not apply, a command that does not exist, or an empty question.
 */
export function misuseOf(
  command: string | undefined,
  rest: string[],
  values: Args["values"],
): string | undefined {
  if (command !== undefined && Object.hasOwn(ARGUMENTS, command)) {
    const flag = RUN_FLAGS.find((name) => values[name] !== undefined);
    if (flag) return message("cli.flagNotFor", { flag, command });
    const extra = rest[ARGUMENTS[command] ?? 0];
    if (extra !== undefined) return message("cli.unexpectedArgument", { argument: extra });
    if (command === "portfolio") {
      if (rest[0] !== "on" && rest[0] !== "off") return message("portfolio.usage", { app: APP_NAME });
      if (rest[0] === "off" && values.yes)
        return message("cli.flagNotFor", { flag: "yes", command: "portfolio off" });
    }
    if (command === "tinvest" && rest[0] !== "connect") return `Usage: ${APP_NAME} tinvest connect`;
    if (
      command === "experiments" &&
      !(
        (rest[0] === "list" && rest.length <= 2) ||
        (["get", "import", "replay"].includes(rest[0] ?? "") && rest.length === 2) ||
        (["compare", "report"].includes(rest[0] ?? "") && rest.length === 3)
      )
    )
      return `Usage: ${APP_NAME} experiments list [filters.json] | get <id> | report <id> <file> | compare <id> <id> | import <run-directory> | replay <id>`;
    if (
      command === "osengine" &&
      !(
        (rest[0] === "check" && rest.length === 1) ||
        ([
          "backtest",
          "optimize",
          "validate",
          "allocate",
          "generate",
          "generation-cycle",
          "paper",
          "allocation-plan",
          "registry",
          "prepare-dataset",
          "dataset-status",
        ].includes(rest[0] ?? "") &&
          rest.length === 2) ||
        (["allocation-status", "allocation-resume"].includes(rest[0] ?? "") && rest.length === 1) ||
        (rest[0] === "allocation-fixture" && rest.length === 1)
      )
    )
      return `Usage: ${APP_NAME} osengine check | registry <request.json> | prepare-dataset <request.json> | dataset-status <request.json> | backtest <request.json> | optimize <request.json> | validate <request.json> | allocate <request.json> | allocation-fixture`;
    if (command === "login" && rest[0] === "t-invest")
      return rest[1] === undefined ? undefined : message("cli.unexpectedArgument", { argument: rest[1] });
    if ((command === "login" || command === "logout") && rest[0] !== "chatgpt")
      return message("cli.sayChatgpt", { app: APP_NAME, command });
    return undefined;
  }
  if (values.yes && command !== "sessions")
    return message("cli.flagNotFor", { flag: "yes", command: command ?? "a question" });
  if (values.json && values.prompt === undefined) return message("cli.jsonNeedsPrompt");
  if (values.resume !== undefined && values.continue) return message("cli.resumeOrContinue");
  if (command !== undefined) return message("cli.unknownCommand", { command });
  if (values.prompt !== undefined && !values.prompt.trim()) return message("cli.emptyQuestion");
  return undefined;
}
