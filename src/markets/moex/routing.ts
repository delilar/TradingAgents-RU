// SPDX-License-Identifier: Apache-2.0
/** Explicit MOEX listings use the MCP provider; every other market keeps its original routes. */
import { isRecord } from "../../config/json.js";
import { errorText } from "../../contracts/index.js";
import type { Capabilities, DataProvider, QuoteBatch, Sourced } from "../../data/capabilities.js";
import { DataError } from "../../data/errors.js";
import { parseInstrument } from "../../data/instrument-key.js";

export function isMoex(key: string | undefined): boolean {
  if (!key) return false;
  const parsed = parseInstrument(key);
  return parsed.id.startsWith("MOEX:");
}

/**
 * The adapter is deliberately outside the upstream provider chain: failure to obtain Russian data must
 * never silently ask Yahoo for a frozen MOEX series or treat a Russian ticker as a US listing.
 */
export type MoexProviders = {
  quotes?: readonly DataProvider[];
  priceHistory?: readonly DataProvider[];
};

/** Only operational failures advance to a comparable configured Russian source. */
const FALLBACK = new Set([
  "unsupported",
  "unavailable",
  "rate_limited",
  "quota",
  "rejected",
  "not_configured",
]);

export function routeMoex(original: Capabilities, provider?: DataProvider | MoexProviders): Capabilities {
  const routes: MoexProviders =
    provider && "capabilities" in provider
      ? { quotes: [provider], priceHistory: [provider] }
      : (provider ?? {});
  const source = "MOEX MCP";
  const attempt = <T>(
    providers: readonly DataProvider[],
    method: string,
    select: (provider: DataProvider) => (() => Promise<T>) | undefined,
    signal?: AbortSignal,
  ): Promise<Sourced<T>> =>
    (async () => {
      signal?.throwIfAborted();
      if (!providers.length) {
        throw new DataError(
          "not_configured",
          "MOEX data needs a configured, enabled MCP server. No foreign-market fallback is used.",
          { source, code: "moex_not_configured" },
        );
      }
      const failed: { source: string; error: DataError }[] = [];
      const reasons = () =>
        failed.map(({ source, error }) => `${source} (${error.kind}: ${error.message})`).join("; ");
      for (const provider of providers) {
        signal?.throwIfAborted();
        try {
          const run = select(provider);
          if (!run)
            throw new DataError("unsupported", `${provider.name} does not provide ${method} for MOEX`, {
              source: provider.name,
              code: "moex_unsupported",
            });
          const data = await run();
          signal?.throwIfAborted();
          return {
            data,
            source: provider.name,
            notes: [
              ...metadataNotes(data),
              ...(failed.length ? [`MOEX fallback: ${reasons()}; using ${provider.name}.`] : []),
            ],
            after: failed.map(({ source }) => source),
            ...(provider.syncs ? { syncs: true as const } : {}),
          };
        } catch (error) {
          signal?.throwIfAborted();
          if (!(error instanceof DataError) || !FALLBACK.has(error.kind)) {
            if (failed.length && error instanceof DataError) {
              throw new DataError(
                error.kind,
                `${reasons()}; ${provider.name}: ${error.message}`,
                error.details,
              );
            }
            throw error;
          }
          failed.push({ source: provider.name, error });
        }
      }
      const last = failed.at(-1) as { source: string; error: DataError };
      if (failed.length === 1) throw last.error;
      throw new DataError(last.error.kind, reasons(), {
        ...last.error.details,
        source: failed.map(({ source }) => source).join(" and "),
        code: "every_moex_source_failed",
      });
    })();
  const moexQuote: Capabilities["quotes"]["quote"] = (key, call) =>
    attempt(
      routes.quotes ?? [],
      "quotes",
      (provider) => {
        const quotes = provider.capabilities.quotes;
        const quote = quotes?.quote;
        return quote ? () => quote.call(quotes, key, call) : undefined;
      },
      call?.signal,
    );
  const moexMany: Capabilities["quotes"]["many"] = async (keys, call) => {
    const settled = await Promise.allSettled(keys.map((key) => moexQuote(key, call)));
    call?.signal?.throwIfAborted();
    const answers = settled.flatMap((answer) => (answer.status === "fulfilled" ? [answer.value] : []));
    return {
      data: {
        quotes: settled.flatMap((answer, i) =>
          answer.status === "fulfilled"
            ? [{ instrument: keys[i] as string, quote: answer.value.data, source: answer.value.source }]
            : [],
        ),
        errors: settled.flatMap((answer, i) =>
          answer.status === "rejected"
            ? [
                {
                  instrument: keys[i] as string,
                  message: errorText(answer.reason),
                  ...(answer.reason instanceof DataError ? { kind: answer.reason.kind } : {}),
                },
              ]
            : [],
        ),
      },
      source: [...new Set(answers.map((answer) => answer.source))].join(" and ") || source,
      notes: [...new Set(answers.flatMap((answer) => answer.notes))],
      after: [...new Set(answers.flatMap((answer) => answer.after))],
      ...(answers.length && answers.every((answer) => answer.syncs) ? { syncs: true as const } : {}),
    };
  };
  const rejectSymbol = <T>(symbol: string | undefined, run: () => Promise<T>, method: string): Promise<T> =>
    isMoex(symbol)
      ? Promise.reject(
          new DataError(
            "unsupported",
            `MOEX ${method} is not normalized; use an available MCP tool and state its coverage.`,
            { source, code: "moex_unsupported" },
          ),
        )
      : run();

  return {
    ...original,
    quotes: {
      quote: (key, call) => (isMoex(key) ? moexQuote(key, call) : original.quotes.quote(key, call)),
      async many(keys, call) {
        const russian = keys.filter(isMoex);
        if (!russian.length) return original.quotes.many(keys, call);
        const other = keys.filter((key) => !isMoex(key));
        if (!other.length) return moexMany(russian, call);
        const groups = await Promise.allSettled([moexMany(russian, call), original.quotes.many(other, call)]);
        call?.signal?.throwIfAborted();
        const data: QuoteBatch = { quotes: [], errors: [] };
        const sources: string[] = [];
        const notes: string[] = [];
        const after: string[] = [];
        let syncs = true;
        groups.forEach((group, index) => {
          if (group.status === "fulfilled") {
            const answer = group.value;
            data.quotes.push(
              ...answer.data.quotes.map((row) => ({ ...row, source: row.source ?? answer.source })),
            );
            data.errors.push(...answer.data.errors);
            if (answer.data.quotes.length) sources.push(answer.source);
            notes.push(...answer.notes);
            after.push(...answer.after);
            if (!answer.syncs && answer.data.quotes.length) syncs = false;
          } else {
            for (const instrument of index === 0 ? russian : other) {
              data.errors.push({
                instrument,
                message: errorText(group.reason),
                ...(group.reason instanceof DataError ? { kind: group.reason.kind } : {}),
              });
            }
          }
        });
        return {
          data,
          source: [...new Set(sources)].join(" and ") || source,
          notes,
          after,
          ...(syncs && data.quotes.length ? { syncs: true as const } : {}),
        };
      },
    },
    priceHistory: {
      daily: async (key, window, call) => {
        if (!isMoex(key)) return original.priceHistory.daily(key, window, call);
        return attempt(
          routes.priceHistory ?? [],
          "daily history",
          (provider) => {
            const history = provider.capabilities.priceHistory;
            const daily = history?.daily;
            return daily ? () => daily.call(history, key, window, call) : undefined;
          },
          call?.signal,
        );
      },
      dailyPair: async (keys, window, call) => {
        if (!keys.some(isMoex)) return original.priceHistory.dailyPair(keys, window, call);
        if (!keys.every(isMoex))
          throw new DataError(
            "unsupported",
            "A daily pair requires one provider for both instruments; request MOEX and foreign history separately and state the different sources.",
            { source, code: "mixed_market_pair" },
          );
        return attempt(
          routes.priceHistory ?? [],
          "paired daily history",
          (provider) => {
            const history = provider.capabilities.priceHistory;
            const pair = history?.dailyPair;
            return pair ? () => pair.call(history, keys, window, call) : undefined;
          },
          call?.signal,
        );
      },
      intraday: (key, query, call) =>
        rejectSymbol(key, () => original.priceHistory.intraday(key, query, call), "intraday history"),
      referenceRates: (key, window, call) =>
        rejectSymbol(key, () => original.priceHistory.referenceRates(key, window, call), "reference rates"),
    },
    statements: {
      statement: (key, query, call) =>
        rejectSymbol(key, () => original.statements.statement(key, query, call), "statements"),
    },
    filings: {
      list: (key, query, call) => rejectSymbol(key, () => original.filings.list(key, query, call), "filings"),
      section: (target, query, call) =>
        rejectSymbol(target.symbol, () => original.filings.section(target, query, call), "filings"),
    },
    profiles: {
      profile: (key, call) => rejectSymbol(key, () => original.profiles.profile(key, call), "profiles"),
      analyst: (key, call) =>
        rejectSymbol(key, () => original.profiles.analyst(key, call), "analyst forecasts"),
      calendar: (key, call) => rejectSymbol(key, () => original.profiles.calendar(key, call), "calendar"),
    },
    ownership: {
      transactions: (key, query, call) =>
        rejectSymbol(key, () => original.ownership.transactions(key, query, call), "ownership"),
      holders: (key, query, call) =>
        rejectSymbol(key, () => original.ownership.holders(key, query, call), "ownership"),
    },
    corporateActions: {
      list: (key, call) =>
        rejectSymbol(key, () => original.corporateActions.list(key, call), "corporate actions"),
    },
    technicals: {
      latest: (key, call) =>
        rejectSymbol(key, () => original.technicals.latest(key, call), "technical indicators"),
    },
    syntheses: {
      ...original.syntheses,
      digest: (key, call) => rejectSymbol(key, () => original.syntheses.digest(key, call), "digest"),
      thesis: (key, call) => rejectSymbol(key, () => original.syntheses.thesis(key, call), "thesis"),
      research: (key, call) => rejectSymbol(key, () => original.syntheses.research(key, call), "research"),
    },
    news: {
      ...original.news,
      articles: (query, call) =>
        rejectSymbol(query.symbol, () => original.news.articles(query, call), "news"),
    },
  };
}

/** Additive provider metadata remains visible above the normalized data boundary. */
function metadataNotes(data: unknown): string[] {
  if (Array.isArray(data)) return [...new Set(data.flatMap(metadataNotes))];
  if (!isRecord(data) || !isRecord(data.metadata)) return [];
  const meta = data.metadata;
  const fields = [
    "source",
    "as_of",
    "retrieved_at",
    "stale",
    "delay_minutes",
    "volume_unit",
    "price_unit",
    "notice",
  ];
  const parts = fields.flatMap((field) => {
    const value = meta[field];
    return typeof value === "string" ||
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value))
      ? [`${field}=${value}`]
      : [];
  });
  return parts.length ? [`MOEX data metadata: ${parts.join("; ")}`] : [];
}
