// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { readdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import audit from "../docs/evidence/generation-native-tabs-adr0013.json" with { type: "json" };

export async function verifyNativeFixtureDataset(dataRoot, selected) {
  const name = selected.set_name?.replace(/^Set_/, "");
  if (selected.source_type !== "Set" || !["TESTONLY", "TESTONLYGRID"].includes(name))
    throw new Error("Unknown native fixture dataset.");
  const prefix = `bin/Data/Set_${name}/`;
  const expected = Object.fromEntries(
    Object.entries(audit.raw_sha256)
      .filter(([path]) => path.startsWith(prefix))
      .map(([path, digest]) => [path.slice(prefix.length), digest]),
  );
  if (Object.keys(expected).length !== 3) throw new Error("Incomplete pinned native candle manifest.");
  const root = join(await realpath(dataRoot), `Set_${name}`);
  if ((await realpath(root)) !== root) throw new Error("Unexpected native dataset link.");
  const files = {};
  async function verifyFolder(subfolder) {
    const folder = join(root, subfolder);
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      const relative = subfolder ? `${subfolder}/${entry.name}` : entry.name;
      const path = join(folder, entry.name);
      if (entry.isDirectory()) {
        await verifyFolder(relative);
        continue;
      }
      if (!entry.isFile()) throw new Error("Unexpected link or special file in native dataset.");
      const digest = createHash("sha256")
        .update(await readFile(path))
        .digest("hex");
      const wanted =
        name === "TESTONLY" && relative === "SecurityTestSettings.txt"
          ? "fae79938fba0926bc667897a981ec09ac737529b2316097f6f29cf66ded29566"
          : expected[relative];
      if (!wanted || digest !== wanted) throw new Error(`Unverified native dataset file ${relative}.`);
      files[relative] = digest;
    }
  }
  await verifyFolder("");
  if (Object.keys(expected).some((path) => !Object.hasOwn(files, path)))
    throw new Error("Missing native fixture candles.");
  return { name, files };
}
