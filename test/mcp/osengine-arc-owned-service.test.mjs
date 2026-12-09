import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { runLocalWorker } from "../../dist/integrations/osengine/arc-local-worker.js";
import { withOwnedOsEngine } from "../../dist/integrations/osengine/arc-owned-osengine.js";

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

test("owner loss closes the Windows job without using saved PIDs for cleanup", win, async (t) => {
  const f = await fixture(t);
  const owner = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import {withOwnedOsEngine} from ${JSON.stringify(new URL("../../dist/integrations/osengine/arc-owned-osengine.js", import.meta.url).href)};
    await withOwnedOsEngine(${JSON.stringify(f.spec)},${JSON.stringify(limits)},Date.now()+30000,new AbortController().signal,async()=>new Promise(()=>{}));`,
    ],
    { stdio: "ignore", windowsHide: true },
  );
  t.after(() => {
    if (owner.exitCode === null && owner.signalCode === null) owner.kill();
  });
  await marker(join(f.root, "owned-ready.json"));
  const pids = await f.pids();
  const closed = once(owner, "close");
  owner.kill();
  await closed;
  for (const pid of pids) await dead(pid);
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
