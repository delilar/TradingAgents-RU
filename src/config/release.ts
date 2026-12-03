// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Where releases come from and how they are installed: the public repository, its latest release,
 * the installer, and the npm packages. The npm launcher (scripts/npm/launcher.js) is shipped as written
 * and repeats its names; a test keeps them equal to these.
 */
import { APP_NAME } from "../contracts/index.js";

/** The public repository. */
export const REPOSITORY_URL = "https://github.com/TauricResearch/TradingAgents";

/** Where a newer release is looked up: the release the public repository marks latest. */
export const RELEASE_URL = "";

/** RU builds have no release feed until their owner explicitly configures a fork. */
export function configuredRelease(
  env: NodeJS.ProcessEnv = process.env,
): { repository: string; url: string } | undefined {
  const repository = env.TRADINGAGENTS_RELEASE_REPOSITORY;
  if (!repository || !/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(repository))
    return undefined;
  if (repository.toLowerCase() === "tauricresearch/tradingagents") return undefined;
  const url = `https://api.github.com/repos/${repository}/releases/latest`;
  if (env.TRADINGAGENTS_RELEASE_FEED && env.TRADINGAGENTS_RELEASE_FEED !== url) return undefined;
  return { repository, url };
}

/** How to install a release from scratch. */
export const INSTALL_COMMAND = "build this TradingAgents RU source checkout with npm ci and npm run build";

/** The npm package people install, and the start of each platform's package name (`<prefix><os>-<cpu>`). */
export const NPM_PACKAGE = `${APP_NAME}-ru-unpublished`;
export const NPM_PLATFORM_PREFIX = `${NPM_PACKAGE}-`;
/** The command that installs or updates the npm package. */
export const NPM_UPDATE_COMMAND = `npm i -g ${NPM_PACKAGE}`;
