// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * The slash commands: one registry that the command menu, `/help` and the input all read. A command acts
 * through the app's actions only, so it never reaches into the views.
 */
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { resolvePaths, writeAtomic } from "../config/index.js";
import { errorText, message } from "../contracts/index.js";
import type { McpControl } from "../mcp/control.js";
import type { McpServerState } from "../mcp/lifecycle.js";
import { CHANGELOG } from "./changelog.generated.js";
import type { Copied } from "./clipboard.js";
import { BACK, type FormUI } from "./form/form-ui.js";
import { type Link, REPO, SITE } from "./links.js";
import type { List, ListSection } from "./list.js";
import { ranked } from "./match.js";
import { homePath } from "./output.js";
import { reportPdf, uncovered } from "./report/pdf.js";
import type { Report } from "./report/report.js";
import { SEPARATOR } from "./rows.js";

/** What the app tells a command about the session. */
export type SessionInfo = {
  version: string;
  model: string;
  provider: string;
  contextWindow?: number;
  session?: string;
  /** Where data comes from: Tauric with a key, else Yahoo prices only. */
  data: string;
  /** Whether a Tauric API key is set. */
  tauricKey: boolean;
  /** A public MOEX connection has actually reached ready; independent from Tauric credentials. */
  publicMoexReady?: boolean;
  sync: string;
  /** The agents and skills the session may offer, with where each comes from. */
  agents?: readonly CatalogItem[];
  skills?: readonly CatalogItem[];
  /** The MCP servers of this session in a few words ("2 of 3 ready, 14 tools"). */
  mcp?: string;
};

/**
 * An agent or skill as `/agents` and `/skills` list it: built-in, or from the user's file at `source`;
 * `available`: offered in this session (an agent whose data no source here serves is not).
 */
type CatalogItem = {
  name: string;
  description: string;
  source: string;
  builtIn: boolean;
  available: boolean;
};
type CommandContext = {
  info: SessionInfo;
  /** Write lines into the transcript as one quiet block. */
  say(lines: string[], links?: Link[]): void;
  /** Write a list into the transcript: sections of aligned rows, drawn with the theme's roles. */
  list(list: List, links?: Link[]): void;
  /** Write a notice into the transcript: a warning or an error said as one. */
  notice(level: "warn" | "error", text: string): void;
  /** Run steps in place of the input (a list, a field), as a setup does; a cancel ends it quietly. */
  flow(run: (ui: FormUI) => Promise<void>): void;
  /** The last answer as Markdown, its sources listed, if there is one. */
  answer(): string | undefined;
  /** Put `text` on the clipboard, every way this terminal allows. */
  copy(text: string): Copied;
  exit(): void;
  /** The session so far as Markdown, thinking included while this terminal holds it. */
  transcript(): string;
  /** The last completed answer as a report, if there is one. */
  report(): Report | undefined;
  /** Open a setup in place of the input. */
  setup(kind: "login" | "model" | "tinvest"): void;
  /** Start a new session in place of this one. */
  newSession(): void;
  /** Choose an earlier session to resume, in place of this one. */
  resume(): void;
  /** The MCP servers of this session, when the configuration names any. */
  mcp?: McpControl;
};

export type Command = {
  name: string;
  summary: string;
  /** Whether it runs while a turn is under way (it reads state, it does not start work). */
  whileRunning: boolean;
  run(context: CommandContext, args: string): void;
};

/** The keys, for `/help`. */
const KEYS: [string, string][] = [
  ["Enter", "send; on an empty input, send the next question queued"],
  ["Shift+Enter", "a new line; also Alt+Enter, Ctrl+J, or \\ then Enter"],
  ["Up, Down", "earlier questions"],
  ["Ctrl+R", "search earlier questions"],
  ["Shift+Tab", "switch mode: auto (the agent decides how to work) or plan (it proposes a plan first)"],
  ["Esc", "stop the answer, or close a menu"],
  ["Ctrl+C", "clear the input, stop the answer, or leave"],
  ["Ctrl+D", "leave (with an empty input)"],
];

/** The `/mcp` subcommands, for `/mcp` (its status section follows them). */
const MCP_SUBCOMMANDS: [string, string][] = [
  ["status", "every server: its state, transport, tools and errors, and the mode"],
  ["tools [server]", "each tool as the agents name it, and why one is not offered"],
  ["reconnect <server>", "connect a server again"],
  ["enable <server>", "start a server, or keep it in the session"],
  ["disable <server>", "close a server and keep it out of the session"],
];

export const COMMANDS: readonly Command[] = [
  {
    name: "help",
    summary: "commands and keys",
    whileRunning: true,
    run(context) {
      context.list(
        {
          sections: [
            {
              heading: message("app.helpCommands"),
              rows: COMMANDS.map((command) => ({ name: `/${command.name}`, text: command.summary })),
            },
            { heading: message("app.helpKeys"), rows: KEYS.map(([name, text]) => ({ name, text })) },
          ],
        },
        [REPO, SITE],
      );
    },
  },
  {
    name: "status",
    summary: "model, data, sync and session",
    whileRunning: true,
    run(context) {
      const { info } = context;
      const rows: [string, string | undefined][] = [
        ["model", `${info.model} (${info.provider})`],
        ["context", info.contextWindow ? message("app.tokens", { count: info.contextWindow }) : undefined],
        ["data", info.data],
        ["sync", info.sync],
        ["mcp", context.mcp ? mcpSummary(context.mcp) : info.mcp],
        ["session", info.session],
        ["version", info.version],
      ];
      context.list({
        sections: [
          {
            labels: true,
            rows: rows.flatMap(([name, text]) => (text === undefined ? [] : [{ name, text }])),
          },
        ],
      });
    },
  },
  {
    name: "new",
    summary: "start a new session",
    whileRunning: false,
    run(context) {
      context.newSession();
    },
  },
  {
    name: "resume",
    summary: "resume an earlier session, here or in your Tauric account",
    whileRunning: false,
    run(context) {
      context.resume();
    },
  },
  {
    name: "model",
    summary: "choose the model this session and new ones run on",
    whileRunning: false,
    run(context) {
      context.setup("model");
    },
  },
  {
    name: "login",
    summary: "connect a provider, or add a Tauric API key",
    whileRunning: false,
    run(context, args) {
      if (/^t-?invest$/i.test(args.trim()))
        return context.say(["Подключение Т-Инвестиций открывается командой /tinvest."]);
      context.setup("login");
    },
  },
  {
    name: "tinvest",
    summary: "connect or change the T-Invest data token",
    whileRunning: false,
    run(context, args) {
      if (args.trim())
        return context.notice("warn", "Введите /tinvest без аргументов. Токен вводится в скрытом поле.");
      context.setup("tinvest");
    },
  },
  {
    name: "agents",
    summary: "the agents the main agent can ask",
    whileRunning: true,
    run(context, args) {
      showCatalog(context, context.info.agents ?? [], args, "agent");
    },
  },
  {
    name: "skills",
    summary: "the skills the main agent can load",
    whileRunning: true,
    run(context, args) {
      showCatalog(context, context.info.skills ?? [], args, "skill");
    },
  },
  {
    name: "mcp",
    summary: "the MCP servers: their state and tools; reconnect, enable or disable one",
    whileRunning: true,
    run(context, args) {
      // The subcommand, then the server for the ones that take one.
      const parts = args.trim() ? args.trim().split(/\s+/) : [];
      const [sub = "", typed = ""] = parts;
      const control = context.mcp;
      if (!control) {
        return context.notice(
          "warn",
          message("app.mcpNone", {
            path: homePath(resolvePaths().config),
            example: "config/mcp.example.json",
          }),
        );
      }
      const takesServer = sub === "reconnect" || sub === "enable" || sub === "disable";
      if (sub !== "" && sub !== "status" && sub !== "tools" && !takesServer) {
        return context.notice("warn", message("app.mcpUnknown", { sub }));
      }
      const maxParts = sub === "tools" || takesServer ? 2 : 1;
      if (parts.length > maxParts) {
        return context.notice("warn", message("app.mcpUsage", { sub }));
      }
      if (sub === "" || sub === "status") return showMcp(context, control, sub === "status");
      if (sub === "tools") {
        const server = typed ? mcpNamed(context, control, typed) : undefined;
        if (server || !typed) showMcpTools(context, control, server ? [server] : control.states());
        return;
      }
      if (sub !== "reconnect" && sub !== "enable" && sub !== "disable") {
        return context.notice("warn", message("app.mcpUnknown", { sub }));
      }
      if (!typed) return context.notice("warn", message("app.mcpNeedsServer", { sub }));
      const server = mcpNamed(context, control, typed);
      if (server) void mcpAction(context, control, sub, server.name);
    },
  },
  {
    name: "export",
    summary: "save the last answer as a PDF report, the transcript as Markdown, or both",
    whileRunning: true,
    run(context, args) {
      // `pdf` or `md`, then the file as typed (its own spaces kept); a bare path is the transcript's.
      const direct = /^(pdf|md)(?:\s+([\s\S]*))?$/i.exec(args);
      const kind = (direct?.[1]?.toLowerCase() ?? "md") as "pdf" | "md";
      const typed = direct ? (direct[2] ?? "") : args;
      if (!args) return context.flow((ui) => exportFlow(context, ui));
      if (kind === "pdf" && !context.report()) return context.notice("warn", message("app.noReport"));
      void exportTo(context, [{ kind, path: typed ? expandHome(typed) : defaultPath(context, kind) }]);
    },
  },
  {
    name: "copy",
    summary: "copy the last answer to the clipboard",
    whileRunning: true,
    run(context) {
      const answer = context.answer();
      if (!answer) return context.notice("warn", message("app.noAnswerToCopy"));
      const copied = context.copy(answer);
      if (copied.local) return context.say([message("app.copied")]);
      if (!copied.terminal) return context.notice("warn", message("app.copyTooLong"));
      if (copied.unsupported) return context.notice("warn", message("app.copyUnsupported"));
      context.say([message("app.copiedThroughTerminal")]);
    },
  },
  {
    name: "changelog",
    summary: "what changed in this version",
    whileRunning: true,
    run(context) {
      const { version } = context.info;
      const notes = CHANGELOG.find((entry) => entry.version === version);
      if (!notes?.sections.length) return context.say([message("app.noNotes", { version })]);
      // The version's own items under the version, then each group under its heading.
      context.list({
        sections: notes.sections.map((section) => ({
          heading: section.heading ?? version,
          items: section.items,
        })),
      });
    },
  },
  {
    name: "exit",
    summary: "leave",
    whileRunning: true,
    run(context) {
      context.exit();
    },
  },
];

/** Where an export goes when no path is given: the working directory, named after the session. */
function defaultPath(context: CommandContext, kind: "pdf" | "md"): string {
  return resolve(`tradingagents-${context.info.session ?? "session"}.${kind}`);
}

/** A path as typed, `~` taken as the home folder. */
function expandHome(path: string): string {
  return resolve(path === "~" ? homedir() : path.replace(/^~(?=[/\\])/, homedir()));
}

/**
 * Write each of `files`, the report (`pdf`) or the transcript (`md`), then say where in one block; a file that
 * could not be written is an error notice of its own.
 */
async function exportTo(
  context: CommandContext,
  files: { kind: "pdf" | "md"; path: string }[],
): Promise<void> {
  const saved: string[] = [];
  for (const { kind, path } of files) {
    const what = kind === "pdf" ? "report" : "transcript";
    const report = kind === "pdf" ? context.report() : undefined;
    if (kind === "pdf" && !report) {
      context.notice("warn", message("app.noReport"));
      continue;
    }
    // Owner-only: a transcript or report holds the questions and what the tools returned.
    const error = await (report ? reportPdf(report) : Promise.resolve(context.transcript()))
      .then((data) => writeAtomic(path, data, { mode: 0o600 }))
      .then(
        () => undefined,
        (failure: unknown) => failure ?? new Error("export failed"),
      );
    if (error !== undefined) {
      context.notice(
        "error",
        message("app.exportFailed", { path: homePath(path), what, reason: errorText(error) }),
      );
      continue;
    }
    const missing = report ? uncovered(report) : 0;
    saved.push(
      message("app.exported", { path: homePath(path), what }),
      ...(missing ? [message("app.uncovered", { count: missing })] : []),
    );
  }
  if (saved.length) context.say(saved);
}

/**
 * Bare `/export`: what to save (the report, the transcript, or both), then where, the working directory's
 * file offered; Esc on the path goes back to the choice. Choosing the report with no answer yet says so and
 * asks again.
 */
async function exportFlow(context: CommandContext, ui: FormUI): Promise<void> {
  let start: string | undefined;
  for (;;) {
    const answered = context.report() !== undefined;
    const what = await ui.pick({
      title: message("app.exportWhat"),
      esc: "close",
      options: [
        {
          id: "pdf",
          label: message("app.exportPdf"),
          note: message(answered ? "app.exportPdfNote" : "app.exportNoAnswer"),
        },
        { id: "md", label: message("app.exportMd"), note: message("app.exportMdNote") },
        {
          id: "both",
          label: message("app.exportBoth"),
          note: message(answered ? "app.exportBothNote" : "app.exportNoAnswer"),
        },
      ],
      start: start ?? (answered ? "pdf" : "md"),
    });
    if (what === BACK) return;
    start = what;
    if (what !== "md" && !answered) {
      context.notice("warn", message("app.noReport"));
      continue;
    }
    // Both: one name, the two extensions added to it.
    const offered = defaultPath(context, what === "both" ? "md" : (what as "pdf" | "md"));
    const field = await ui.field({
      title: message(what === "both" ? "app.exportWhereBoth" : "app.exportWhere"),
      kind: "text",
      initial: homePath(what === "both" ? offered.replace(/\.md$/, "") : offered),
      hint: message("app.exportWhereHint", { separator: SEPARATOR }),
    });
    if (field === BACK) continue;
    const typed = field.take() || homePath(offered);
    const path = expandHome(typed);
    if (what === "both") {
      const base = path.replace(/\.(pdf|md)$/i, "");
      await exportTo(context, [
        { kind: "pdf", path: `${base}.pdf` },
        { kind: "md", path: `${base}.md` },
      ]);
    } else await exportTo(context, [{ kind: what as "pdf" | "md", path }]);
    return;
  }
}

/**
 * `/agents` or `/skills`: built-in items, then the user's grouped by the folder they come from, one row each
 * (its description cut to one row; an item this session cannot offer says so). With a name: that item in full.
 */
function showCatalog(
  context: CommandContext,
  items: readonly CatalogItem[],
  name: string,
  kind: "agent" | "skill",
): void {
  const row = (item: CatalogItem) => ({
    name: item.name,
    text: oneParagraph(item.description),
    ...(item.available ? {} : { warn: message("app.catalogUnavailable") }),
  });
  if (name) {
    const item = items.find((candidate) => candidate.name.toLowerCase() === name.toLowerCase());
    if (!item) {
      context.notice("warn", message("app.catalogNone", { kind, name }));
      return;
    }
    context.list({
      sections: [
        {
          heading: item.name,
          aside: item.builtIn ? message("app.catalogBuiltInAside") : homePath(item.source),
          rows: [],
          note: [
            item.description.trim(),
            ...(item.available ? [] : [message("app.catalogUnavailable")]),
          ].join("\n\n"),
        },
      ],
    });
    return;
  }
  const builtIn = items.filter((item) => item.builtIn);
  const folders = new Map<string, CatalogItem[]>();
  for (const item of items.filter((candidate) => !candidate.builtIn)) {
    const folder = homePath(dirname(item.source));
    folders.set(folder, [...(folders.get(folder) ?? []), item]);
  }
  const sections: ListSection[] = [
    ...(builtIn.length ? [{ heading: message("app.catalogBuiltIn"), rows: builtIn.map(row) }] : []),
    ...[...folders].map(([folder, mine]) => ({
      heading: message("app.catalogUser"),
      aside: folder,
      rows: mine.map(row),
    })),
  ];
  // How to read one in full, under the last section.
  const last = sections.at(-1);
  if (last) last.note = message("app.catalogOne", { kind });
  context.list({ oneLine: true, sections });
}

/** Text as one paragraph: its line breaks as spaces. */
function oneParagraph(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/**
 * `/mcp` and `/mcp status`: with `status`, the mode and every server, one row each (its state, tools and
 * transport; what keeps it from working, its error or a variable it needs, as the warning); without it, the
 * subcommands and the servers in a few words.
 */
function showMcp(context: CommandContext, control: McpControl, status: boolean): void {
  const states = control.states();
  const sections: ListSection[] = [
    ...(status ? [] : [{ rows: MCP_SUBCOMMANDS.map(([name, text]) => ({ name: `/mcp ${name}`, text })) }]),
    {
      labels: true,
      rows: [
        ...(status ? [{ name: "mode", text: control.mode() }] : []),
        {
          name: "servers",
          text: mcpSummary(control),
        },
      ],
    },
    ...(status ? [{ rows: states.map(mcpServerRow) }] : []),
  ];
  context.list({ sections });
}

/** Count offered tools separately from discovery: blocked tools never reach an agent. */
function mcpSummary(control: McpControl): string {
  const states = control.states();
  const ready = states.filter((state) => state.status === "ready");
  return message("app.mcpSummary", {
    ready: ready.length,
    of: states.length,
    tools: message("app.toolCount", {
      count: ready.reduce(
        (count, state) => count + control.toolsOf(state.name).filter((tool) => !tool.blocked).length,
        0,
      ),
    }),
  });
}

/** A server as `/mcp status` lists it; its error and the variables it needs are the row's warning. */
function mcpServerRow(state: McpServerState) {
  const problems = [
    state.error,
    ...(state.missingEnv ?? []).map((variable) => message("app.mcpNeedsEnv", { variable })),
  ].filter((problem) => problem);
  return {
    name: state.name,
    text: `${state.status}, ${message("app.toolCount", { count: state.tools })}, ${state.transport}`,
    ...(problems.length ? { warn: problems.join("; ") } : {}),
  };
}

/**
 * `/mcp tools`: each server's tools as the agents name them, with the server's own name when it differs, and
 * why one is not offered as the warning.
 */
function showMcpTools(
  context: CommandContext,
  control: McpControl,
  servers: readonly McpServerState[],
): void {
  context.list({
    sections: servers.map((server) => {
      const tools = control.toolsOf(server.name);
      return {
        heading: server.name,
        rows: tools.map((tool) => ({
          name: tool.name,
          ...(tool.name === tool.tool ? {} : { text: `→ ${tool.tool}` }),
          ...(tool.blocked ? { warn: tool.blocked } : {}),
        })),
        ...(tools.length ? {} : { note: message("app.mcpNoTools", { status: server.status }) }),
      };
    }),
  });
}

/** The server named, in any case, or undefined after a notice that there is none. */
function mcpNamed(context: CommandContext, control: McpControl, typed: string): McpServerState | undefined {
  const states = control.states();
  const matches = states.filter((state) => state.name.toLowerCase() === typed.toLowerCase());
  const server =
    states.find((state) => state.name === typed) ?? (matches.length === 1 ? matches[0] : undefined);
  if (!server && matches.length > 1) {
    context.notice("warn", message("app.mcpAmbiguous", { name: typed }));
    return;
  }
  if (!server) context.notice("warn", message("app.mcpNoneNamed", { name: typed }));
  return server;
}

/**
 * `/mcp reconnect|enable|disable <server>`: awaits the server, then says what it came to, read back from the
 * states. A rejection (a server that cannot be enabled) is an error notice, never one left unhandled: the run
 * has returned by then.
 */
async function mcpAction(
  context: CommandContext,
  control: McpControl,
  action: "reconnect" | "enable" | "disable",
  name: string,
): Promise<void> {
  const failed = (reason: string) =>
    context.notice(
      "error",
      message("app.mcpFailed", { name, action: action === "enable" ? "start" : action, reason }),
    );
  try {
    if (action === "disable") {
      await control.setEnabled(name, false);
      context.say([message("app.mcpDisabled", { name })]);
      return;
    }
    await (action === "reconnect" ? control.reconnect(name) : control.setEnabled(name, true));
    const state = control.states().find((candidate) => candidate.name === name);
    if (state?.status === "ready") {
      const tools = message("app.toolCount", { count: state.tools });
      context.say([
        message(action === "reconnect" ? "app.mcpReconnected" : "app.mcpEnabled", { name, tools }),
      ]);
    } else if (state?.status === "disabled") {
      context.notice("warn", message("app.mcpIsDisabled", { name }));
    } else failed(state?.error ?? state?.status ?? "");
  } catch (failure) {
    failed(errorText(failure));
  }
}

/** The commands matching what follows the slash, best first (see match.ts), else in registry order. */
export function matching(typed: string): Command[] {
  return ranked(COMMANDS, typed.replace(/^\//, ""), (command) => command.name).map(({ item }) => item);
}

/** `/name args` read from the input, or undefined when the input is not a command. */
export function parseCommand(input: string): { name: string; args: string } | undefined {
  const match = /^\/(\S*)\s*([\s\S]*)$/.exec(input.trim());
  return match ? { name: (match[1] ?? "").toLowerCase(), args: (match[2] ?? "").trim() } : undefined;
}
