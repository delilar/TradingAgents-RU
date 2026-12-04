// SPDX-License-Identifier: Apache-2.0
/** Official REST proxy only. The allowlist contains no account, order, sandbox or write methods.
 * https://developer.tbank.ru/invest/intro/developer/protocols/
 */
import { type RequestOptions, request } from "node:https";
import { rootCertificates } from "node:tls";
import { PUBLIC_MOEX_RU_CA } from "./public-ca.js";

export const BUILTIN_TINVEST_HOST = "invest-public-api.tbank.ru";
export const BUILTIN_TINVEST_METHODS = [
  "InstrumentsService/FindInstrument",
  "InstrumentsService/GetInstrumentBy",
  "MarketDataService/GetLastPrices",
  "MarketDataService/GetCandles",
  "InstrumentsService/TradingSchedules",
  "InstrumentsService/GetAssetFundamentals",
  "InstrumentsService/GetDividends",
  "InstrumentsService/GetForecastBy",
] as const;
export type BuiltinTinvestMethod = (typeof BUILTIN_TINVEST_METHODS)[number];
export type BuiltinTinvestPost = (
  method: BuiltinTinvestMethod,
  body: Readonly<Record<string, unknown>>,
  signal?: AbortSignal,
) => Promise<unknown>;

export class BuiltinTinvestError extends Error {
  constructor(
    readonly kind: "rejected" | "invalid" | "rate_limited" | "unavailable",
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "BuiltinTinvestError";
  }
}
function checkedToken(token: string): string {
  const value = token.trim();
  if (!value || value.length > 4096 || /\s|[^\x21-\x7e]/.test(value))
    throw new BuiltinTinvestError(
      "rejected",
      "Unauthenticated: TINKOFF_API_TOKEN is missing or has an invalid format",
    );
  return value;
}
export function builtinTinvestRequest(method: BuiltinTinvestMethod, token: string): RequestOptions {
  if (!(BUILTIN_TINVEST_METHODS as readonly string[]).includes(method))
    throw new BuiltinTinvestError("invalid", "T-Invest method is outside the built-in read-only allowlist");
  return {
    protocol: "https:",
    hostname: BUILTIN_TINVEST_HOST,
    port: 443,
    method: "POST",
    path: `/rest/tinkoff.public.invest.api.contract.v1.${method}`,
    rejectUnauthorized: true,
    ca: [...rootCertificates, PUBLIC_MOEX_RU_CA],
    headers: {
      Authorization: `Bearer ${checkedToken(token)}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      "Accept-Encoding": "identity",
      "User-Agent": "TradingAgents-RU/builtin-readonly-tinvest",
    },
  };
}
export function createBuiltinTinvestRest(token: string): BuiltinTinvestPost {
  const secret = checkedToken(token);
  return (method, body, signal) =>
    new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const encoded = JSON.stringify(body);
      if (Buffer.byteLength(encoded) > 256 * 1024)
        throw new BuiltinTinvestError("invalid", "T-Invest request body exceeds the built-in size limit");
      const settings = builtinTinvestRequest(method, secret);
      const req = request(
        {
          ...settings,
          ...(signal ? { signal } : {}),
          headers: { ...settings.headers, "Content-Length": Buffer.byteLength(encoded) },
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status !== 200) {
            res.resume();
            reject(
              status === 401 || status === 403
                ? new BuiltinTinvestError(
                    "rejected",
                    `Unauthenticated: T-Invest token was rejected (HTTP ${status})`,
                    status,
                  )
                : status === 429
                  ? new BuiltinTinvestError("rate_limited", "Rate limit exceeded: T-Invest HTTP 429", status)
                  : new BuiltinTinvestError(
                      status === 400 ? "invalid" : "unavailable",
                      `T-Invest REST request failed (HTTP ${status})`,
                      status,
                    ),
            );
            return;
          }
          const chunks: Buffer[] = [];
          let bytes = 0;
          res.on("data", (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > 8 * 1024 * 1024) {
              req.destroy(new Error("T-Invest response exceeds the built-in size limit"));
              return;
            }
            chunks.push(chunk);
          });
          res.on("error", () =>
            reject(new BuiltinTinvestError("unavailable", "T-Invest response stream failed")),
          );
          res.on("end", () => {
            try {
              resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            } catch {
              reject(new BuiltinTinvestError("unavailable", "T-Invest REST did not return valid JSON"));
            }
          });
        },
      );
      const timer = setTimeout(() => req.destroy(new Error("T-Invest request timed out")), 20_000);
      req.once("close", () => clearTimeout(timer));
      req.on("error", (error) => {
        if (signal?.aborted) {
          reject(signal.reason);
          return;
        }
        // Never repeat the request options, response body or credential in a user-facing failure.
        const message = error.message.replaceAll(secret, "***");
        reject(new BuiltinTinvestError("unavailable", `T-Invest connection failed: ${message}`));
      });
      req.end(encoded);
    });
}
