// SPDX-License-Identifier: Apache-2.0
/** Fixed-origin, unauthenticated MOEX ISS GETs. No redirects, broker tokens or TLS bypass. */
import { get, type RequestOptions } from "node:https";
import { rootCertificates } from "node:tls";
import { PUBLIC_MOEX_RU_CA } from "./public-ca.js";

export type PublicIssGet = (
  path: string,
  parameters: Readonly<Record<string, string>>,
  signal?: AbortSignal,
) => Promise<unknown>;
export const PUBLIC_ISS_MAX_BYTES = 8 * 1024 * 1024;
export const PUBLIC_ISS_TIMEOUT_MS = 20_000;

/** Exported for deterministic transport-policy tests; no caller can change the hostname or trust policy. */
export function publicIssRequest(path: string, parameters: Readonly<Record<string, string>>): RequestOptions {
  if (!path.startsWith("/iss/") || /[?#\\]|\.\.|\/\//.test(path))
    throw new Error("Invalid fixed-origin ISS path");
  const query = new URLSearchParams({ "iss.meta": "off", ...parameters });
  return {
    protocol: "https:",
    hostname: "iss.moex.com",
    port: 443,
    method: "GET",
    path: `${path}?${query}`,
    rejectUnauthorized: true,
    ca: [...rootCertificates, PUBLIC_MOEX_RU_CA],
    headers: {
      Accept: "application/json",
      "Accept-Encoding": "identity",
      "User-Agent": "TradingAgents-RU/public-moex-mcp",
    },
  };
}

export const getPublicIss: PublicIssGet = (path, parameters, signal) =>
  new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const request = get(
      { ...publicIssRequest(path, parameters), ...(signal ? { signal } : {}) },
      (response) => {
        if (response.statusCode !== 200) {
          response.resume();
          const error = Object.assign(new Error(`MOEX ISS HTTP ${response.statusCode ?? "unknown"}`), {
            status: response.statusCode,
          });
          reject(error);
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > PUBLIC_ISS_MAX_BYTES) {
            request.destroy(new Error("MOEX ISS response exceeds size limit"));
            return;
          }
          chunks.push(chunk);
        });
        response.on("error", reject);
        response.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch {
            reject(new Error("MOEX ISS did not return valid JSON"));
          }
        });
      },
    );
    // A wall-clock deadline also bounds a slow response that sends occasional bytes.
    const timer = setTimeout(
      () => request.destroy(new Error("MOEX ISS request timed out")),
      PUBLIC_ISS_TIMEOUT_MS,
    );
    request.once("close", () => clearTimeout(timer));
    request.on("error", reject);
  });
