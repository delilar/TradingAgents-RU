// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { loadGeneratedStrategy } from "./generation.js";

export function generatedProfile(id: string) {
  for (const model of ["sma_cross", "price_channel"] as const) {
    const hash = createHash("sha256").update(JSON.stringify({ model, template_version: 1 })).digest("hex").slice(0, 16);
    if (id === `gen_${hash}`) return { strategy: `TA_Gen_${hash}`, model,
      axes: model === "sma_cross" ? ["fast SMA period", "slow SMA period"] as const : ["Up Line Length", "Down Line Length"] as const };
  }
  throw new Error("Unknown generated robot template identity.");
}

export async function registeredProfile(root: string, id: string) {
  const profile = generatedProfile(id);
  const manifest = await loadGeneratedStrategy(root, id);
  if (manifest.status !== "registered" || manifest.class_name !== profile.strategy) throw new Error("Generated robot must be compiled and registered first.");
  return { ...profile, source: manifest.source_file };
}
