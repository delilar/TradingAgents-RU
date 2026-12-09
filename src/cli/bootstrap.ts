// SPDX-License-Identifier: Apache-2.0
// The single-file bundler can otherwise evaluate AI SDK's mini-Zod schemas before
// their constructors when an ARC controller uses lazy imports. Initialize the
// dependency explicitly before loading the existing CLI; Node's ordinary entry
// point remains main.tsx and retains its original behavior.
await import("zod/v4-mini");
await import("./main.js");
