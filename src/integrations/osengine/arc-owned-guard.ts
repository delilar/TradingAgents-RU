// SPDX-License-Identifier: Apache-2.0
import type { OwnedCompile } from "./arc-local-worker.js";

type Attest = () => Promise<unknown>;
type Verify = (status: unknown) => unknown;
const owned = new WeakMap<NodeJS.ProcessEnv, { attest: Attest; verify?: Verify; compile?: OwnedCompile }>();
/** Only host code binds process ownership; never accept a proof from JSON or a model. */
export function bindOwnedNativeGuard(
  env: NodeJS.ProcessEnv,
  attest: Attest,
  verify?: Verify,
  compile?: OwnedCompile,
) {
  if (owned.has(env)) throw Error("Native ownership guard already bound");
  owned.set(env, { attest, ...(verify ? { verify } : {}), ...(compile ? { compile } : {}) });
  return () => owned.delete(env);
}
export async function guardOwnedNative(env: NodeJS.ProcessEnv) {
  await owned.get(env)?.attest();
}
export function ownedCompiler(env: NodeJS.ProcessEnv) {
  const guard = owned.get(env);
  if (guard && !guard.compile) throw Error("Owned generation requires an in-job compiler");
  return guard?.compile;
}
export function hasOwnedNativeGuard(env: NodeJS.ProcessEnv) {
  return owned.has(env);
}
export function verifyOwnedNativeStatus(env: NodeJS.ProcessEnv, status: unknown) {
  const binding = owned.get(env);
  if (binding && !binding.verify) throw Error("Missing same-session native ownership verifier");
  binding?.verify?.(status);
}
