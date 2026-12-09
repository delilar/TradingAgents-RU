import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { runLocalWorker } from "../../dist/integrations/osengine/arc-local-worker.js";
import {
  ownedBinFingerprint,
  withOwnedOsEngine,
} from "../../dist/integrations/osengine/arc-owned-osengine.js";

const win = { skip: process.platform !== "win32" };
const limits = { machineCpuPercent: 20, committedMemoryBytes: 512 * 1024 ** 2 };
const python = () =>
  execFileSync("python", ["-I", "-S", "-c", "import sys; print(sys.executable)"], {
    encoding: "utf8",
  }).trim();
const unused = async () => {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = server.address().port;
  await new Promise((done) => server.close(done));
  return port;
};
const dead = async (pid) => {
  for (let i = 0; i < 120; i++) {
    try {
      process.kill(pid, 0);
    } catch (e) {
      if (e.code === "ESRCH") return;
      throw e;
    }
    await sleep(25);
  }
  assert.fail(`Owned PID survived job closure: ${pid}`);
};
const marker = async (path) => {
  for (let i = 0; i < 700; i++) {
    try {
      return JSON.parse(await readFile(path, "utf8"));
    } catch (e) {
      if (e.code !== "ENOENT" && !(e instanceof SyntaxError)) throw e;
    }
    await sleep(25);
  }
  assert.fail("Missing fixture readiness");
};

async function fixture(t, scenario = "ready") {
  const root = await realpath(await mkdtemp(join(tmpdir(), "arc-owner-"))),
    bin = join(root, "bin");
  t.after(() => rm(root, { force: true, recursive: true, maxRetries: 4, retryDelay: 200 }));
  for (const path of ["Engine", "Custom/Robots", "Data"]) await mkdir(join(bin, path), { recursive: true });
  // Harmless non-OsEngine image. It starts a private loopback fixture, then waits.
  const source = join(root, "Fixture.cs"),
    exe = join(bin, "OsEngine.exe");
  await writeFile(
    source,
    `using System; using System.IO; using System.Diagnostics;
class Fixture {
 static void Main(string[] args) {
  if(args.Length==1 && args[0]=="fixture-incumbent"){Console.WriteLine("READY");Console.Out.Flush();System.Threading.Thread.Sleep(60000);return;}
  var self=Process.GetCurrentProcess();
  var psi=new ProcessStartInfo(@"${process.execPath.replaceAll('"', '""')}", "fixture.cjs " + self.StartTime.ToUniversalTime().ToString("o"));
  psi.UseShellExecute=false; psi.CreateNoWindow=true;
  var stub=Process.Start(psi);File.WriteAllText("fixture-pids.json", "["+self.Id+","+stub.Id+"]");stub.WaitForExit();
 }
}`,
  );
  execFileSync(
    join(process.env.SystemRoot, "Microsoft.NET/Framework64/v4.0.30319/csc.exe"),
    ["/nologo", "/target:exe", `/out:${exe}`, source],
    { windowsHide: true },
  );
  await writeFile(
    join(bin, "fixture.cjs"),
    `const fs=require("node:fs"),http=require("node:http");
const [port,key]=fs.readFileSync("Engine/McpSettings.txt","utf8").split(/\\r?\\n/);
const started=process.argv[2],scenario=${JSON.stringify(scenario)};
http.createServer(async(req,res)=>{
 if(req.headers["x-api-key"]!==key){res.writeHead(401);return res.end();}
 if(req.method!=="POST"){res.writeHead(405);return res.end();}
 let data="";for await(const chunk of req)data+=chunk;
 const msg=JSON.parse(data);
 if(!("id" in msg)){res.writeHead(202);return res.end();}
 let result;
 if(msg.method==="initialize")result={protocolVersion:"2024-11-05",capabilities:{tools:{}},serverInfo:{name:"controlled",version:"1"}};
 else{
 const values={terminal_get_status:{mode:"IsTester",processStarted:scenario==="wrong-owner"?"2000-01-01T00:00:00Z":started},
 tester_get_status:{regime:scenario==="busy"?"Play":"NotActive",is_already_started:false},bot_get_list:{count:0,bots:[]}};
 result={content:[{type:"text",text:JSON.stringify(values[msg.params.name])}]};
 }
 res.writeHead(200,{"content-type":"application/json","Mcp-Session-Id":"fixture"});res.end(JSON.stringify({jsonrpc:"2.0",id:msg.id,result}));
}).listen(Number(port),"127.0.0.1");`,
  );
  const sha = async (path) =>
    createHash("sha256")
      .update(await readFile(path))
      .digest("hex");
  const dll = join(bin, "OsEngine.dll");
  await writeFile(dll, "Harmless fixture DLL pin");
  const dotnetRoot = join(root, "sdk");
  await mkdir(dotnetRoot);
  await writeFile(join(dotnetRoot, "dotnet.exe"), "unused");
  const spec = {
    profileRoot: root,
    pythonExecutable: python(),
    dotnetRoot,
    port: await unused(),
    exeSha256: await sha(exe),
    dllSha256: await sha(dll),
    mode: "IsTester",
    startupTimeoutMs: 15000,
  };
  return {
    root,
    bin,
    spec,
    pids: () => marker(join(bin, "fixture-pids.json")),
    run: (use) => withOwnedOsEngine(spec, limits, Date.now() + 30000, new AbortController().signal, use),
  };
}

test(
  "controlled pinned service verifies live Job member, closes descendants and rejects profile reuse",
  win,
  async (t) => {
    const f = await fixture(t);
    let retained;
    const actual = await f.run(async (s) => {
      retained = s;
      assert.throws(
        () => s.verifyTerminal({ mode: "IsTester", processStarted: "2000-01-01T00:00:00Z" }),
        /member mismatch/,
      );
      assert.throws(
        () => s.verifyTerminal({ mode: "IsOsOptimizer", processStarted: s.startedAt }, "IsTester"),
        /member mismatch/,
      );
      assert.equal(
        s.verifyTerminal({ mode: "IsTester", processStarted: s.startedAt }, "IsTester").pid,
        s.pid,
      );
      // Windows share-read pin prevents replacement or writes for the lifetime of this service.
      await assert.rejects(writeFile(s.env.OSENGINE_BINARY_FILE, "changed"), (e) =>
        ["EBUSY", "EACCES", "EPERM"].includes(e.code),
      );
      const observed = await s.attest("IsTester");
      assert.equal(observed.pid, (await f.pids())[0]);
      assert.equal(s.env.OSENGINE_LOCAL_DATA_DIR, join(f.bin, "Data"));
      return observed;
    });
    assert.equal(actual.port, f.spec.port);
    assert.equal((await marker(join(f.root, "owned-closed.json"))).jobEmpty, true);
    for (const pid of await f.pids()) await dead(pid);
    await assert.rejects(retained.attest("IsTester"));
    await assert.rejects(
      f.run(async () => assert.fail()),
      /fresh empty Engine/,
    );
  },
);

for (const [scenario, reason] of [
  ["wrong-owner", /member mismatch/],
  ["busy", /empty and idle/],
]) {
  test(`controlled service refuses ${scenario} before dispatch`, win, async (t) => {
    const f = await fixture(t, scenario);
    await assert.rejects(
      f.run(async () => assert.fail("foreign/busy dispatch")),
      reason,
    );
    for (const pid of await f.pids()) await dead(pid);
  });
}

test(
  "bad pins, occupied port and expired deadline never create a service marker or stop its incumbent",
  win,
  async (t) => {
    const f = await fixture(t),
      controller = new AbortController();
    await assert.rejects(
      withOwnedOsEngine(
        { ...f.spec, exeSha256: "0".repeat(64) },
        limits,
        Date.now() + 5000,
        controller.signal,
        () => assert.fail(),
      ),
      /pin mismatch/,
    );
    const incumbent = createServer();
    incumbent.listen(f.spec.port, "127.0.0.1");
    await once(incumbent, "listening");
    try {
      await assert.rejects(
        f.run(() => assert.fail()),
        /Dedicated port occupied/,
      );
      assert.ok(incumbent.listening);
    } finally {
      await new Promise((done) => incumbent.close(done));
    }
    await assert.rejects(
      withOwnedOsEngine(f.spec, limits, Date.now() - 1, controller.signal, () => assert.fail()),
      /deadline/,
    );
    await assert.rejects(readFile(join(f.root, "owned-attempt.json")), { code: "ENOENT" });
  },
);

test("refuses an active same-image incumbent even when the port is free", win, async (t) => {
  const f = await fixture(t);
  const incumbent = spawn(join(f.bin, "OsEngine.exe"), ["fixture-incumbent"], {
    stdio: ["ignore", "pipe", "ignore"],
    cwd: f.bin,
    windowsHide: true,
  });
  const closed = once(incumbent, "close");
  try {
    assert.match(String((await once(incumbent.stdout, "data"))[0]), /READY/);
    await assert.rejects(
      f.run(() => assert.fail("must not launch")),
      /occupied OsEngine image/,
    );
    assert.equal(incumbent.exitCode, null);
    await assert.rejects(readFile(join(f.root, "owned-attempt.json")), { code: "ENOENT" });
  } finally {
    incumbent.kill();
    await closed;
  }
});

test("ADR-0016 controlled resource readiness and same-path reprovision retain history", win, async (t) => {
  const f = await fixture(t);
  const assets = await realpath(await mkdtemp(join(tmpdir(), "arc-reference-")));
  t.after(() => rm(assets, { force: true, recursive: true }));
  await mkdir(join(assets, "Wiki"));
  await mkdir(join(assets, "Images", "InstructionPosts"), { recursive: true });
  const png = Buffer.alloc(24);
  Buffer.from("89504E470D0A1A0A", "hex").copy(png);
  png.write("IHDR", 12);
  await writeFile(join(assets, "Images", "InstructionPosts", "GreenPostCollection.png"), png);
  for (const [file, connector] of [
    ["alor", "Alor"],
    ["moex_iss", "MoexDataServer"],
    ["qscalp", "QscalpMarketDepth"],
    ["tinvest", "TInvest"],
  ]) {
    const fence = String.fromCharCode(96).repeat(3);
    const refs = [
      fence + "json",
      JSON.stringify({ connector, collectedAt: "2026-01-01", source: "server_instance_get_securities" }),
      fence,
      fence + "jsonl",
      '{"fixture":true}',
      fence,
    ].join("\n");
    await writeFile(join(assets, "Wiki", file + "_securities.md"), refs);
  }
  const spec = { ...f.spec, controllerId: "adaptive_" + "1".repeat(32), resourceSourceBin: assets };
  const run = (s) =>
    withOwnedOsEngine(
      s,
      limits,
      Date.now() + 30000,
      new AbortController().signal,
      async (session) => session.pid,
    );
  await cp(join(assets, "Images"), join(f.bin, "Images"), { recursive: true });
  await cp(join(assets, "Wiki"), join(f.bin, "Wiki"), { recursive: true });
  const template = join(assets, "seed");
  await cp(f.bin, template, { recursive: true });
  const digest = await ownedBinFingerprint(template);
  // Original replay symptom. The remaining three files and PNG do not establish readiness.
  await unlink(join(f.bin, "Wiki", "alor_securities.md"));
  await assert.rejects(run(spec), /Alor.*resource target not found/);
  await assert.rejects(readFile(join(f.root, "owned-attempt.json")), { code: "ENOENT" });
  await cp(join(assets, "Wiki", "alor_securities.md"), join(f.bin, "Wiki", "alor_securities.md"));
  await unlink(join(template, "Wiki", "alor_securities.md"));
  await writeFile(join(f.root, "archive-keep"), "immutable fixture");
  const next = { ...spec, reprovision: { templateBin: template, readyBinSha256: digest } };
  await crashControlledOwner(t, f, spec, () =>
    assert.rejects(run(next), /port occupied|occupied OsEngine image/),
  );
  const prior = await marker(join(f.root, "owned-attempt.json"));
  await assert.rejects(run({ ...next, controllerId: "adaptive_" + "2".repeat(32) }), /different controller/);
  await assert.rejects(
    run({ ...next, reprovision: { ...next.reprovision, readyBinSha256: "0".repeat(64) } }),
    /inventory/,
  );
  assert.equal((await marker(join(f.root, "owned-attempt.json"))).attempt, prior.attempt);
  await assert.rejects(readFile(join(f.root, "owned-closed.json")), { code: "ENOENT" });
  await run(next);
  const retired = join(f.root, "owned-retired-" + prior.attempt);
  assert.deepEqual(await marker(join(retired, "owned-attempt.json")), prior);
  assert.notEqual((await marker(join(f.root, "owned-attempt.json"))).attempt, prior.attempt);
  assert.notEqual(
    await readFile(join(retired, "bin", "Engine", "McpSettings.txt"), "utf8"),
    await readFile(join(f.bin, "Engine", "McpSettings.txt"), "utf8"),
  );
  assert.equal(await readFile(join(f.root, "archive-keep"), "utf8"), "immutable fixture");
  assert.equal((await readdir(join(f.bin, "Wiki"))).length, 4);
});

test("ADR-0016 compiler and descendant share native job limits and close with service", win, async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "arc-compiler-")));
  t.after(() => rm(root, { force: true, recursive: true }));
  const py = python();
  let spawned;
  await runLocalWorker(
    {
      pythonExecutable: py,
      executable: py,
      compilerExecutable: py,
      cwd: root,
      args: ["-c", "import time;time.sleep(60)"],
      service: async (_members, signal, compile) => {
        // Native Win32 job queries return the limits of the calling process's job.
        const script = [
          "import ctypes as c,struct,subprocess,sys",
          "from ctypes import wintypes as w",
          "k=c.WinDLL('kernel32',use_last_error=True)",
          "def info(which,n):",
          " b=c.create_string_buffer(n); assert k.QueryInformationJobObject(None,which,b,n,None); return b.raw",
          "rate=struct.unpack('II',info(15,8))[1]",
          "raw=info(9,144); mem=int.from_bytes(raw[120:128], 'little')",
          "p=subprocess.Popen([sys.executable,'-c','import time;time.sleep(60)'],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)",
          "print(rate,mem,p.pid)",
        ].join("\n");
        const result = await compile(["-c", script], root, { SystemRoot: process.env.SystemRoot }, signal);
        assert.equal(result.code, 0, result.output);
        const [rate, mem, pid] = result.output.trim().split(" ").map(Number);
        spawned = pid;
        assert.equal(rate, limits.machineCpuPercent * 100);
        assert.equal(mem, limits.committedMemoryBytes);
      },
    },
    limits,
    Date.now() + 20000,
    new AbortController().signal,
  );
  await dead(spawned);
});

async function crashControlledOwner(t, f, spec, beforeCrash) {
  const owner = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import {withOwnedOsEngine} from ${JSON.stringify(new URL("../../dist/integrations/osengine/arc-owned-osengine.js", import.meta.url).href)};
    await withOwnedOsEngine(${JSON.stringify(spec)},${JSON.stringify(limits)},Date.now()+30000,new AbortController().signal,async()=>new Promise(()=>{}));`,
    ],
    { stdio: "ignore", windowsHide: true },
  );
  t.after(() => {
    if (owner.exitCode === null && owner.signalCode === null) owner.kill();
  });
  await marker(join(f.root, "owned-ready.json"));
  const pids = await f.pids();
  await beforeCrash?.();
  const closed = once(owner, "close");
  owner.kill();
  await closed;
  for (const pid of pids) await dead(pid);
}

test("owner loss closes the Windows job without using saved PIDs for cleanup", win, async (t) => {
  const f = await fixture(t);
  await crashControlledOwner(t, f, f.spec);
  await assert.rejects(
    f.run(async () => assert.fail()),
    /fresh empty Engine/,
  );
});

test("same-image child replacement survives first root exit, then dies on deadline", win, async (t) => {
  const root = await mkdtemp(join(tmpdir(), "arc-owner-replace-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const py = python(),
    file = join(root, "replacement.json");
  let receipt;
  const script =
    "import json,os,subprocess,sys; p=subprocess.Popen([sys.executable,'-c','import time; time.sleep(30)']); open(sys.argv[1],'w').write(json.dumps([os.getpid(),p.pid]))";
  await assert.rejects(
    runLocalWorker(
      {
        pythonExecutable: py,
        executable: py,
        args: ["-c", script, file],
        cwd: root,
        service: async (members, signal) => {
          const [first, next] = await marker(file);
          while (
            !signal.aborted &&
            (!members().some((p) => p.pid === next) || members().some((p) => p.pid === first))
          )
            await sleep(30, undefined, { signal });
          receipt = next;
          await sleep(30000, undefined, { signal });
        },
      },
      limits,
      Date.now() + 4000,
      new AbortController().signal,
    ),
  );
  assert.ok(receipt);
  await dead(receipt);
});
