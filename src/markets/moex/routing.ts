// SPDX-License-Identifier: Apache-2.0
/** Explicit MOEX listings use the MCP provider; every other market keeps its original routes. */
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
export function routeMoex(original: Capabilities, provider?: DataProvider): Capabilities {
  const source = provider?.name ?? "MOEX MCP";
  const missing = (method: string): never => {
    throw new DataError(
      provider ? "unsupported" : "not_configured",
      provider
        ? `${source} does not provide ${method} for MOEX. Use an available MCP tool or report this data limitation.`
        : "MOEX data needs a configured, enabled T-Invest MCP server. No foreign-market fallback is used.",
      { source, code: provider ? "moex_unsupported" : "moex_not_configured" },
    );
  };
  const sourced = <T>(data: T): Sourced<T> => ({
    data,
    source,
    notes: [],
    after: [],
    ...(provider?.syncs ? { syncs: true as const } : {}),
  });
  const moexQuote: Capabilities["quotes"]["quote"] = async (key, call) => {
    const quote = provider?.capabilities.quotes?.quote;
    if (!quote) return missing("quotes");
    return sourced(await quote(key, call));
  };
  const moexMany: Capabilities["quotes"]["many"] = async (keys, call) => {
    const settled = await Promise.allSettled(keys.map((key) => moexQuote(key, call)));
    call?.signal?.throwIfAborted();
    return sourced({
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
    });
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
        const daily = provider?.capabilities.priceHistory?.daily;
        if (!daily) return missing("daily history");
        return sourced(await daily(key, window, call));
      },
      dailyPair: async (keys, window, call) => {
        if (!keys.some(isMoex)) return original.priceHistory.dailyPair(keys, window, call);
        if (!keys.every(isMoex))
          throw new DataError(
            "unsupported",
            "A daily pair requires one provider for both instruments; request MOEX and foreign history separately and state the different sources.",
            { source, code: "mixed_market_pair" },
          );
        const pair = provider?.capabilities.priceHistory?.dailyPair;
        if (!pair) return missing("paired daily history");
        return sourced(await pair(keys, window, call));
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
