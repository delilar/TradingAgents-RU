// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";

async function fingerprint(path: string | undefined) {
  if (!path || !isAbsolute(path)) return undefined;
  try {
    const hash = createHash("sha256");
    for await (const bytes of createReadStream(path)) hash.update(bytes);
    return hash.digest("hex");
  } catch {
    return undefined;
  }
}

/** A local byte identity, not an attestation of a DLL already loaded in another process. */
export async function assertPinnedNativeEngine(env: NodeJS.ProcessEnv, version: string) {
  if (env.OSENGINE_TESTER_ISOLATED !== "1" || !/^[^+]+\+sha256:[0-9a-f]{64}$/.test(version))
    throw Error("Pinned isolated native engine version is required");
  const hash = await fingerprint(env.OSENGINE_BINARY_FILE);
  if (!hash || !version.endsWith(`+sha256:${hash}`)) throw Error("Pinned native engine hash mismatch");
}

export async function saveExperimentProvenance(
  folder: string,
  env: NodeJS.ProcessEnv,
  version: unknown,
  strategyName = "IntersectionOfTwoEma",
) {
  const directory = env.OSENGINE_STRATEGY_DIR;
  const script =
    directory && isAbsolute(directory)
      ? join(directory, `${strategyName}.cs`)
      : strategyName === "IntersectionOfTwoEma"
        ? env.OSENGINE_STRATEGY_FILE
        : undefined;
  const [strategy, engine] = await Promise.all([fingerprint(script), fingerprint(env.OSENGINE_BINARY_FILE)]);
  const engineVersion = typeof version === "string" && version ? version : undefined;
  await writeFile(
    join(folder, "provenance.json"),
    JSON.stringify({
      strategy_version: strategy ? `sha256:${strategy}` : undefined,
      engine_version: engineVersion && engine ? `${engineVersion}+sha256:${engine}` : engineVersion,
      mcp_api_version: "V2",
    }),
  ).catch(() => {});
}
