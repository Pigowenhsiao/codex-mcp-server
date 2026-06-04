// v2 smoke test: linear flow with proper awaits between calls.
const { spawn } = require("node:child_process");
const readline = require("node:readline");

const child = spawn("node", ["index.js"], { shell: true, stdio: ["pipe", "pipe", "pipe"] });

let msgId = 1;
const pending = new Map(); // id -> resolver

const rl = readline.createInterface({ input: child.stdout });
rl.on("line", (line) => {
  if (!line) return;
  let obj;
  try { obj = JSON.parse(line); } catch { return; }
  if (obj.id && pending.has(obj.id)) {
    const { resolve, kind } = pending.get(obj.id);
    pending.delete(obj.id);
    if (kind === "notification" && obj.method) {
      // for progress notifications, route back
    }
    resolve(obj);
  } else if (obj.method === "notifications/progress") {
    console.log(`>>> NOTIF progress: job=${obj.params?.progressToken} elapsed=${Math.floor((obj.params?.progress || 0) / 1000)}s msg="${obj.params?.message}"`);
  }
});

child.stderr.on("data", (c) => process.stderr.write(`[child stderr] ${c}`));

function call(method, params) {
  const id = msgId++;
  return new Promise((resolve) => {
    pending.set(id, { resolve, kind: "response" });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params: params || {} }) + "\n");
  });
}

function callTool(name, args) {
  return call("tools/call", { name, arguments: args || {} });
}

async function main() {
  console.log("=== 1. initialize ===");
  const init = await call("initialize", {
    protocolVersion: "2024-11-05",
    capabilities: {},
    clientInfo: { name: "v2-test", version: "0.0.1" },
  });
  console.log(`  server: ${init.result.serverInfo.name} v${init.result.serverInfo.version}`);
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

  console.log("\n=== 2. tools/list ===");
  const toolsResp = await call("tools/list");
  console.log(`  ${toolsResp.result.tools.length} tools registered:`);
  for (const t of toolsResp.result.tools) console.log(`    - ${t.name}`);

  console.log("\n=== 3. codex_exec (background) ===");
  const execResp = await callTool("codex_exec", { prompt: "say hi and exit" });
  const text = execResp.result.content[0].text;
  console.log(text);
  const jobIdMatch = text.match(/job_id:\s*(\S+)/);
  if (!jobIdMatch) { console.log("FATAL: no job_id"); process.exit(1); }
  const jobId = jobIdMatch[1];
  console.log(`  >>> captured job_id: ${jobId}`);

  // wait a moment for the background process to start
  await new Promise((r) => setTimeout(r, 1000));

  console.log(`\n=== 4. codex_poll "${jobId}" ===`);
  const pollResp = await callTool("codex_poll", { job_id: jobId, include_output: false });
  const pollText = pollResp.result.content[0].text;
  console.log(pollText);

  console.log(`\n=== 5. codex_list_jobs ===`);
  const listResp = await callTool("codex_list_jobs");
  console.log(listResp.result.content[0].text);

  console.log(`\n=== 6. codex_kill "${jobId}" ===`);
  const killResp = await callTool("codex_kill", { job_id: jobId });
  console.log(killResp.result.content[0].text);

  // wait for kill to take effect (Windows can be slow to terminate cmd.exe spawned processes)
  await new Promise((r) => setTimeout(r, 3500));

  console.log(`\n=== 7. codex_poll "${jobId}" (post-kill) ===`);
  const poll2Resp = await callTool("codex_poll", { job_id: jobId, include_output: false });
  console.log(poll2Resp.result.content[0].text);

  console.log(`\n=== 8. codex_poll with tail_chars=500 (long-output probe) ===`);
  const poll3Resp = await callTool("codex_poll", { job_id: jobId, include_output: true, tail_chars: 500 });
  const t3 = poll3Resp.result.content[0].text;
  console.log(t3.length > 800 ? t3.slice(0, 800) + "\n[...truncated display...]" : t3);

  console.log(`\n=== 9. codex_poll invalid id (error path) ===`);
  const errResp = await callTool("codex_poll", { job_id: "codex-DOES-NOT-EXIST" });
  console.log(`  isError: ${errResp.result.isError}`);
  console.log(`  text: ${errResp.result.content[0].text}`);

  console.log("\n=== ALL TESTS COMPLETE ===");
  child.kill("SIGTERM");
  setTimeout(() => process.exit(0), 500);
}

main().catch((err) => {
  console.error("TEST FAILED:", err);
  child.kill("SIGTERM");
  process.exit(1);
});
