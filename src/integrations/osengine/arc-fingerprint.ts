// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";

// Canonical ARC JSON identity, shared by the policy/evidence layer without
// importing lifecycle modules (which depend on evidence schemas themselves).
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${stable(v)}`)
      .join(",")}}`;
  const result = JSON.stringify(value);
  if (result === undefined) throw new Error("Non-JSON value");
  return result;
}
export function arcFingerprint(value: unknown) {
  return createHash("sha256").update(stable(value)).digest("hex");
}
