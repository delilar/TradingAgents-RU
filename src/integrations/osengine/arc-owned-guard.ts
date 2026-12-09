// SPDX-License-Identifier: Apache-2.0
type Attest = () => Promise<unknown>;
type Verify = (status: unknown) => unknown;
const owned = new WeakMap<NodeJS.ProcessEnv, { attest: Attest; verify?: Verify }>();
/** Only host code binds process ownership; never accept a proof from JSON or a model. */
export function bindOwnedNativeGuard(env: NodeJS.ProcessEnv, attest: Attest, verify?: Verify) {
  if (owned.has(env)) throw Error("Native ownership guard already bound");
  owned.set(env, { attest, ...(verify ? { verify } : {}) });
  return () => owned.delete(env);
}
export async function guardOwnedNative(env: NodeJS.ProcessEnv) {
  await owned.get(env)?.attest();
}
export function hasOwnedNativeGuard(env: NodeJS.ProcessEnv) {
  return owned.has(env);
}
export function verifyOwnedNativeStatus(env: NodeJS.ProcessEnv, status: unknown) {
  const binding = owned.get(env);
  if (binding && !binding.verify) throw Error("Missing same-session native ownership verifier");
  binding?.verify?.(status);
}
