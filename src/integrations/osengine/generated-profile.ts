// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { generatedSizingIdentity, loadGeneratedStrategy } from "./generation.js";
import type { GenerationModel } from "./generation-template.js";

/** Native expanded declarations wait for slow*2 completed bars. Legacy v1 and
 * position-sizing templates use their original slow-period warmup. */
export function generatedWarmup(model: GenerationModel, slow: number) {
  return model === "sma_cross" || model === "price_channel" ? slow : 2 * slow;
}

export function generatedProfile(id: string) {
  for (const model of ["sma_cross", "price_channel"] as const) {
    const hash = generatedSizingIdentity(model);
    if (id === `gen_${hash}`)
      return {
        strategy: `TA_Gen_${hash}`,
        model,
        axes:
          model === "sma_cross"
            ? (["fast SMA period", "slow SMA period"] as const)
            : (["Up Line Length", "Down Line Length"] as const),
      };
  }
  for (const model of [
    "sma_cross",
    "price_channel",
    "ema_cross",
    "rsi_mean_reversion",
    "bollinger_bands",
    "macd_momentum",
    "donchian_breakout",
  ] as const) {
    const hash = createHash("sha256")
      .update(JSON.stringify({ model, template_version: 1 }))
      .digest("hex")
      .slice(0, 16);
    if (id === `gen_${hash}`)
      return {
        strategy: `TA_Gen_${hash}`,
        model,
        axes:
          model === "sma_cross"
            ? (["fast SMA period", "slow SMA period"] as const)
            : model === "price_channel"
              ? (["Up Line Length", "Down Line Length"] as const)
              : (["fast period", "slow period"] as const),
      };
  }
  if (/^gen_[0-9a-f]{16}$/.test(id))
    return {
      strategy: `TA_Gen_${id.slice(4)}`,
      model: "declarative" as const,
      axes: ["fast period", "slow period"] as const,
    };
  throw new Error("Unknown generated robot template identity.");
}

export async function registeredProfile(root: string, id: string, nativeEnv?: NodeJS.ProcessEnv) {
  const profile = generatedProfile(id);
  const manifest = await loadGeneratedStrategy(root, id);
  if (manifest.status !== "registered" || manifest.class_name !== profile.strategy)
    throw new Error("Generated robot must be compiled and registered first.");
  if (nativeEnv) {
    const anchors: string[] = [];
    for (const value of [nativeEnv.OSENGINE_BINARY_FILE, nativeEnv.OSENGINE_LOCAL_DATA_DIR]) {
      if (!value) continue;
      if (!isAbsolute(value))
        throw Error("Generated native source requires an absolute isolated engine path");
      anchors.push(dirname(await realpath(value)));
    }
    const engineRoot = anchors[0];
    if (!engineRoot || anchors.some((path) => relative(engineRoot, path) !== ""))
      throw Error("Generated native source requires consistent isolated engine binary/data paths");
    const expected = await realpath(join(engineRoot, "Custom", "Robots"));
    if (
      nativeEnv.OSENGINE_GENERATED_DIR &&
      (!isAbsolute(nativeEnv.OSENGINE_GENERATED_DIR) ||
        relative(expected, await realpath(nativeEnv.OSENGINE_GENERATED_DIR)) !== "")
    )
      throw Error("Generated robot directory differs from the isolated native engine");
    const expectedSource = await realpath(join(expected, `${manifest.class_name}.cs`));
    if (
      !manifest.registered_file ||
      relative(expectedSource, await realpath(manifest.registered_file)) !== ""
    )
      throw Error("Registered source is not the selected native engine's reviewed file");
  }
  return {
    ...profile,
    model: manifest.model,
    axes: manifest.axes,
    source: manifest.source_file,
    positionSizingEnabled: manifest.position_sizing_enabled === true,
  };
}
