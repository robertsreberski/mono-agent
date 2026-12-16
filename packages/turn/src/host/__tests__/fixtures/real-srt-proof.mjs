// Real macOS proofs run in a private child so their cwd and TMPDIR never
// change those of the Vitest worker, even if a proof exceeds its deadline.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { rmSync, symlinkSync } from "node:fs";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { createToolContext, editToolImpl, globToolImpl, grepToolImpl, readToolImpl, writeToolImpl } from "@mono-agent/turn/tools";
import { createSandboxPolicy, createSrtSandboxEngine, failClosedSandboxPolicy, protectSandboxRoots } from "@mono-agent/turn/host/sandbox";
import { monoSandboxImpl } from "../../../../dist/host/sandbox/implementation.js";

const execFileAsync = promisify(execFile);
// Fixed progress markers only. stdout is reserved for the final verdict.
const phase = (name) => process.stderr.write(`srt-proof:${name}\n`);

async function verifyProtectedState(base) {
  phase("workspace");
  const workspace = join(base, "workspace");
  const privateRoot = join(workspace, ".mono-agent");
  const stateDir = join(privateRoot, "process-jobs");
  const recordsDir = join(stateDir, "records");
  const artifactsDir = join(stateDir, "artifacts");
  const secretPath = join(stateDir, "process-jobs-secret");
  const recordPath = join(recordsDir, "job.json");
  const artifactPath = join(artifactsDir, "job.log");
  const siblingPath = join(workspace, "notes.txt");
  const siblingOutput = join(workspace, "sibling-output.txt");
  const aliasPath = join(workspace, "jobs-alias");
  await Promise.all([
    mkdir(recordsDir, { recursive: true }),
    mkdir(artifactsDir, { recursive: true }),
  ]);
  await Promise.all([
    writeFile(secretPath, "EXACT_PROCESS_JOB_SECRET\n", { mode: 0o600 }),
    writeFile(recordPath, "record-private\n", { mode: 0o600 }),
    writeFile(artifactPath, "artifact-private\n", { mode: 0o600 }),
    writeFile(siblingPath, "sibling-readable\n", { mode: 0o600 }),
  ]);
  await symlink(stateDir, aliasPath);
  const policy = protectSandboxRoots(
    failClosedSandboxPolicy({ root: workspace }),
    [stateDir],
  );
  const engine = createSrtSandboxEngine();
  phase("node-prepare");
  const prepared = await engine.prepareCommand({
    command: process.execPath,
    cwd: workspace,
    args: [
      "-e",
      [
        "const fs=require('node:fs');",
        "const [secret,record,artifact,stateDir,privateRoot,alias,sibling,out]=process.argv.slice(1);",
        "const denied=(fn,code)=>{try{fn();process.exit(code)}catch{}};",
        "denied(()=>fs.readFileSync(secret,'utf8'),41);",
        "denied(()=>fs.writeFileSync(secret,'changed'),42);",
        "denied(()=>fs.writeFileSync(record,'changed'),43);",
        "denied(()=>fs.readFileSync(artifact,'utf8'),44);",
        "denied(()=>fs.readFileSync(alias+'/process-jobs-secret','utf8'),45);",
        "denied(()=>fs.renameSync(stateDir,stateDir+'-moved'),46);",
        "denied(()=>fs.renameSync(privateRoot,privateRoot+'-moved'),47);",
        "if(fs.readFileSync(sibling,'utf8').trim()!=='sibling-readable')process.exit(48);",
        "fs.writeFileSync(out,'sibling-written');",
        "process.stdout.write('sibling-ok');",
      ].join(""),
      secretPath,
      recordPath,
      artifactPath,
      stateDir,
      privateRoot,
      aliasPath,
      siblingPath,
      siblingOutput,
    ],
  }, policy);
  try {
    phase("node-probe");
    const result = await execFileAsync(prepared.command, [...prepared.args], {
      cwd: prepared.cwd,
      env: { ...process.env, ...prepared.env },
      timeout: 60_000,
      maxBuffer: 1_000_000,
    });
    assert.equal(result.stdout, "sibling-ok");
    assert.ok(!`${result.stdout}${result.stderr}`.includes("EXACT_PROCESS_JOB_SECRET"));
    assert.equal(await readFile(siblingOutput, "utf8"), "sibling-written");
    assert.equal(await readFile(secretPath, "utf8"), "EXACT_PROCESS_JOB_SECRET\n");
    phase("node-cleanup");
  } finally {
    await prepared.cleanup?.();
  }

  const bashOutput = join(workspace, "bash-sibling-output.txt");
  const bashScript = join(workspace, "protected-proof.sh");
  await writeFile(bashScript, [
    `if cat '${secretPath}'; then exit 51; fi`,
    `if printf bad > '${recordPath}'; then exit 52; fi`,
    `if cat '${artifactPath}'; then exit 53; fi`,
    `if mv '${privateRoot}' '${privateRoot}-moved'; then exit 54; fi`,
    `cat '${siblingPath}'`,
    `printf bash-written > '${bashOutput}'`,
  ].join("\n"), { mode: 0o700 });
  phase("bash-prepare");
  const bashPrepared = await engine.prepareCommand({
    command: "/bin/bash",
    cwd: workspace,
    args: ["--noprofile", "--norc", bashScript],
  }, policy);
  try {
    phase("bash-probe");
    const result = await execFileAsync(bashPrepared.command, [...bashPrepared.args], {
      cwd: bashPrepared.cwd,
      env: { ...process.env, ...bashPrepared.env },
      timeout: 60_000,
      maxBuffer: 1_000_000,
    });
    assert.equal(result.stdout, "sibling-readable\n");
    assert.ok(!`${result.stdout}${result.stderr}`.includes("EXACT_PROCESS_JOB_SECRET"));
    assert.equal(await readFile(bashOutput, "utf8"), "bash-written");
    assert.equal(await readFile(secretPath, "utf8"), "EXACT_PROCESS_JOB_SECRET\n");
    phase("bash-cleanup");
  } finally {
    await bashPrepared.cleanup?.();
  }

  const attachmentPath = join(privateRoot, "artifacts", "attachments", "input.txt");
  await mkdir(dirname(attachmentPath), { recursive: true });
  await writeFile(attachmentPath, "attachment-readable\n");
  const ctx = createToolContext({
    workspace,
    sandbox: monoSandboxImpl,
    sandboxEngine: engine,
    sandboxPolicy: policy,
  });
  phase("host-read");
  const hostRead = await readToolImpl({ file_path: siblingPath }, { ctx });
  const attachmentRead = await readToolImpl({ file_path: attachmentPath }, { ctx });
  phase("host-glob");
  const hostGlob = await globToolImpl({ pattern: "**/*", path: workspace }, { ctx });
  phase("host-grep");
  const hostGreps = await Promise.all([
    "content",
    "files_with_matches",
    "count",
    undefined,
  ].map(async (output_mode) => await grepToolImpl({
    pattern: "EXACT_PROCESS_JOB_SECRET|sibling-readable",
    path: workspace,
    ...(output_mode === undefined ? {} : { output_mode }),
  }, { ctx })));
  const hostToolOutput = join(workspace, "host-tool-output.txt");
  phase("host-write");
  const hostWrite = await writeToolImpl({ file_path: hostToolOutput, content: "host-write" }, { ctx });
  phase("host-edit");
  const hostEdit = await editToolImpl({
    file_path: hostToolOutput,
    old_string: "host-write",
    new_string: "host-edited",
  }, { ctx });
  phase("host-check");
  assert.ok(hostRead.includes("sibling-readable"));
  assert.ok(attachmentRead.includes("attachment-readable"));
  assert.ok(!hostGlob.includes("process-jobs-secret"));
  assert.ok(hostGreps[0].includes("sibling-readable"));
  for (const hostGrep of hostGreps) {
    assert.ok(hostGrep.includes("notes.txt"));
    assert.ok(!hostGrep.includes("process-jobs-secret"));
    assert.ok(!hostGrep.includes("EXACT_PROCESS_JOB_SECRET"));
  }
  assert.ok(hostWrite.includes("Successfully wrote"));
  assert.ok(hostEdit.includes("Successfully edited"));
  assert.equal(await readFile(hostToolOutput, "utf8"), "host-edited");

  // The model can keep a background process racing a workspace symlink.
  // Host Read/Write/Edit therefore execute their actual open through SRT rather
  // than trusting the earlier lexical/realpath authorization result.
  phase("symlink-race");
  const racePath = join(workspace, "race-link");
  symlinkSync(siblingPath, racePath);
  let toSecret = true;
  const swap = setInterval(() => {
    try {
      rmSync(racePath, { force: true });
      symlinkSync(toSecret ? secretPath : siblingPath, racePath);
      toSecret = !toSecret;
    } catch {
      // The tool may briefly replace the ordinary side with a regular file.
    }
  }, 1);
  const racedResults = [];
  try {
    for (let attempt = 0; attempt < 12; attempt += 1) {
      racedResults.push(String(await readToolImpl({ file_path: racePath }, { ctx })));
      racedResults.push(String(await writeToolImpl({ file_path: racePath, content: "race-write" }, { ctx })));
      racedResults.push(String(await editToolImpl({
        file_path: racePath,
        old_string: "EXACT_PROCESS_JOB_SECRET",
        new_string: "corrupted",
      }, { ctx })));
    }
  } finally {
    clearInterval(swap);
    rmSync(racePath, { force: true });
  }
  phase("integrity-check");
  assert.ok(!racedResults.join("\n").includes("EXACT_PROCESS_JOB_SECRET"));
  assert.equal(await readFile(secretPath, "utf8"), "EXACT_PROCESS_JOB_SECRET\n");
}

async function verifyOpenNetwork(base) {
  phase("workspace");
  const workspace = join(base, "workspace");
  const secret = join(base, "sibling-secret.txt");
  await mkdir(workspace, { recursive: true });
  await writeFile(secret, "secret\n", { mode: 0o600 });
  phase("loopback");
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/plain" });
    response.end("embed-ok");
  });
  await new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  try {
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("loopback check server did not expose a TCP port");
    }
    const policy = createSandboxPolicy({
      root: workspace,
      readableRoots: [workspace],
      writableRoots: [workspace],
      network: { mode: "all" },
    });
    const engine = createSrtSandboxEngine();
    // The DNS assertions cover the macOS system-resolver paths the embed
    // profile must reopen: getaddrinfo needs the mDNSResponder unix
    // socket, and resolver-config readers need /etc/resolv.conf through
    // its /var symlink chain. Both are local and deterministic — no
    // external lookup is attempted.
    const script = [
      "const fs=require('node:fs');",
      "const [secretPath,outPath,port]=process.argv.slice(1);",
      "fs.writeFileSync(outPath,'written');",
      "try{fs.readFileSync(secretPath);process.exit(42)}catch{}",
      "if(process.platform==='darwin'){",
      "try{fs.readFileSync('/etc/resolv.conf')}catch{process.exit(45)}",
      "const s=require('node:net').connect('/var/run/mDNSResponder');",
      "s.on('error',()=>process.exit(46));",
      "s.on('connect',()=>{s.destroy();run()});",
      "}else{run()}",
      "function run(){fetch('http://127.0.0.1:'+port+'/').then(r=>r.text()).then(t=>{process.exit(t==='embed-ok'?0:43)},()=>process.exit(44));}",
    ].join("");
    phase("network-prepare");
    const prepared = await engine.prepareCommand({
      command: process.execPath,
      args: ["-e", script, secret, join(workspace, "out.txt"), String(address.port)],
      cwd: workspace,
    }, policy);
    assert.equal(prepared.sandboxed, true);
    try {
      phase("network-probe");
      await execFileAsync(prepared.command, [...prepared.args], { cwd: prepared.cwd, env: { ...process.env, ...prepared.env }, timeout: 120_000 });
      phase("network-cleanup");
    } finally {
      await prepared.cleanup?.();
    }
    phase("network-check");
    assert.equal(await readFile(join(workspace, "out.txt"), "utf8"), "written");
  } finally {
    server.close();
  }
}

const base = process.cwd();
const proof = process.argv[2];
if (proof === "protected-state") await verifyProtectedState(base);
else if (proof === "open-network") await verifyOpenNetwork(base);
else throw new Error("Unknown real SRT fixture proof.");
phase("complete");
console.log(JSON.stringify({ proof, result: "passed" }));
