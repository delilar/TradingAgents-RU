// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { Lock } from "../../dist/store/lock.js";

async function fresh(t) {
  const dir = await mkdtemp(join(tmpdir(), "ta-lock-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, "session.lock");
}

const refuses = (code) => async () => {
  throw Object.assign(new Error(code), { code });
};

test("a hard link takes the lock; the copy is never made", async (t) => {
  const path = await fresh(t);
  t.mock.method(fs, "copyFile", async () => {
    throw new Error("copyFile must not be called when the link works");
  });
  const lock = await Lock.acquire(path);
  assert.ok(lock instanceof Lock);
  t.after(() => lock.release());
  const holder = JSON.parse(await fs.readFile(path, "utf8"));
  const { started, ...identity } = holder;
  assert.deepEqual(Object.keys(identity).sort(), ["host", "pid", "token"]);
  assert.equal(identity.pid, process.pid);
  assert.equal(identity.host, hostname());
  assert.equal(typeof identity.token, "string");
  assert.ok(identity.token.length > 0);
  if (started !== undefined) {
    assert.equal(typeof started, "string");
    assert.match(started, /^\d+$/);
    assert.ok(BigInt(started) > 0n, "process start ticks must be positive");
    if (process.platform === "linux") {
      const stat = await fs.readFile(`/proc/${process.pid}/stat`, "utf8");
      const fieldsAfterName = stat
        .slice(stat.lastIndexOf(")") + 2)
        .trim()
        .split(/\s+/);
      assert.equal(started, fieldsAfterName[19], "lock identifies this process's kernel start time");
    }
  }
  assert.deepEqual(
    (await fs.readdir(dirname(path))).filter((name) => name.includes(".draft")),
    [],
  );
});

test("a lock that is there is reported as held", async (t) => {
  const path = await fresh(t);
  const first = await Lock.acquire(path);
  assert.ok(first instanceof Lock);
  t.after(() => first.release());
  assert.deepEqual(await Lock.acquire(path), { heldBy: { pid: process.pid, host: hostname() } });
});

test("where links are refused the draft is copied in exclusively, and the lock is held", async (t) => {
  const path = await fresh(t);
  const link = t.mock.method(fs, "link", refuses("EPERM"));
  const copy = t.mock.method(fs, "copyFile", fs.copyFile.bind(fs));
  const lock = await Lock.acquire(path);
  assert.ok(lock instanceof Lock);
  t.after(() => lock.release());
  assert.equal(link.mock.callCount(), 1);
  assert.equal(copy.mock.callCount(), 1);
  const holder = JSON.parse(await fs.readFile(path, "utf8"));
  assert.equal(holder.pid, process.pid);
  assert.equal(holder.host, hostname());
  assert.deepEqual(
    (await fs.readdir(dirname(path))).filter((name) => name.includes(".draft")),
    [],
  );
  // Exclusive as the link is: another take is refused.
  assert.deepEqual(await Lock.acquire(path), { heldBy: { pid: process.pid, host: hostname() } });
  await lock.release();
  assert.ok((await Lock.acquire(path)) instanceof Lock);
});

test("where links are refused and a lock is there, it is reported as held", async (t) => {
  const path = await fresh(t);
  await writeFile(path, JSON.stringify({ pid: 1, host: "another-host", token: "t" }));
  t.mock.method(fs, "link", refuses("ENOTSUP"));
  assert.deepEqual(await Lock.acquire(path), { heldBy: { pid: 1, host: "another-host" } });
});

test("where neither works, the error says so and names the lock", async (t) => {
  const path = await fresh(t);
  t.mock.method(fs, "link", refuses("EPERM"));
  t.mock.method(fs, "copyFile", refuses("EACCES"));
  await assert.rejects(Lock.acquire(path), /Cannot create the lock .*EPERM.*EACCES/);
  assert.deepEqual(await fs.readdir(dirname(path)), []);
});
