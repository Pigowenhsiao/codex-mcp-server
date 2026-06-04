// Smoke test for codex-mcp-server v0.2 (background jobs).
// Verifies: 8 tools registered, background job lifecycle (start/poll/kill).

const { spawn } = require("node:child_process");

const child = spawn("node", ["index.js"], {
  shell: true,
  stdio: ["pipe", "pipe", "pipe"],
});

let stdout = "";
let stderr = "";
child.stdout.on("data", (c) => (stdout += c.toString()));
child.stderr.on("data", (c) => (stderr += c.toString()));

let msgId = 1;
function send(method, params) {
  const msg = { jsonrpc: "2.0", id: msgId++, method, params: params || {} };
  child.stdin.write(JSON.stringify(msg) + "\n");
}
function callTool(name, args) {
  send("tools/call", { name, arguments: args || {} });
}

function findResponse(id) {
  // Pull out the JSON line(s) for a specific id from accumulated stdout
  const lines = stdout.split("\n").filter(Boolean);
  for (const line of lines) {
    try {
      const obj = JSON.parse(line);
      if (obj.id === id) return obj;
    } catch { /* skip non-JSON */ }
  }
  return null;
}

const timeline = [];

send("initialize", {
  protocolVersion: "2024-11-05",
  capabilities: {},
  clientInfo: { name: "smoke-test-v2", version: "0.0.1" },
});
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

// Step 1: tools/list at t=200ms
setTimeout(() => {
  send("tools/list");
  timeline.push({ t: Date.now(), step: "tools/list sent" });
}, 200);

// Step 2: codex_skill_list at t=500ms (sync, no spawning)
setTimeout(() => {
  callTool("codex_skill_list", { skills_dir: "C:/Users/hsi67063/.codex/skills" });
  timeline.push({ t: Date.now(), step: "codex_skill_list sent" });
}, 500);

// Step 3: codex_exec (background) at t=800ms — start a real Codex job
setTimeout(() => {
  callTool("codex_exec", { prompt: "echo 'hello from background codex'" });
  timeline.push({ t: Date.now(), step: "codex_exec sent (background)" });
}, 800);

// Step 4: codex_list_jobs at t=1200ms
setTimeout(() => {
  callTool("codex_list_jobs");
  timeline.push({ t: Date.now(), step: "codex_list_jobs sent" });
}, 1200);

// Step 5: codex_poll at t=1600ms — should be running
setTimeout(() => {
  // Need job_id from codex_exec response (id=4, since msgId starts at 1)
  const lines = stdout.split("\n").filter(Boolean);
  let jobId = null;
  for (const line of lines) {
    try {
      const obj = JSON.parse(line);
      if (obj.id === 4 && obj.result?.content?.[0]?.text) {
        const m = obj.result.content[0].text.match(/job_id:\s*(\S+)/);
        if (m) jobId = m[1];
      }
    } catch { /* skip */ }
  }
  if (jobId) {
    callTool("codex_poll", { job_id: jobId, include_output: true });
    timeline.push({ t: Date.now(), step: `codex_poll sent (job_id=${jobId})` });
    globalThis.__lastJobId = jobId;
  } else {
    timeline.push({ t: Date.now(), step: "codex_poll SKIPPED (no job_id found)" });
  }
}, 1800);

// Step 6: codex_kill at t=2400ms
setTimeout(() => {
  if (globalThis.__lastJobId) {
    callTool("codex_kill", { job_id: globalThis.__lastJobId });
    timeline.push({ t: Date.now(), step: `codex_kill sent (job_id=${globalThis.__lastJobId})` });
  }
}, 2400);

// Step 7: codex_poll at t=3000ms — should now be killed
setTimeout(() => {
  if (globalThis.__lastJobId) {
    callTool("codex_poll", { job_id: globalThis.__lastJobId, include_output: false });
    timeline.push({ t: Date.now(), step: `codex_poll sent (post-kill)` });
  }
}, 3000);

// Print everything and exit
setTimeout(() => {
  child.kill("SIGTERM");
  console.log("=== TIMELINE ===");
  for (const t of timeline) console.log(`  +${t.t - timeline[0].t}ms  ${t.step}`);

  console.log("\n=== TOOLS REGISTERED ===");
  const toolsResp = findResponse(2);
  if (toolsResp) {
    const tools = toolsResp.result.tools;
    console.log(`Total: ${tools.length} tools`);
    for (const t of tools) console.log(`  - ${t.name}: ${t.description.slice(0, 80)}…`);
  } else {
    console.log("(no tools/list response found)");
  }

  console.log("\n=== ALL RESPONSES (id, summary) ===");
  const lines = stdout.split("\n").filter(Boolean);
  for (const line of lines) {
    try {
      const obj = JSON.parse(line);
      if (obj.id) {
        const summary =
          obj.result?.content?.[0]?.text?.split("\n").slice(0, 3).join(" | ").slice(0, 150) ||
          JSON.stringify(obj.result).slice(0, 150);
        console.log(`  [id=${obj.id}] ${summary}`);
      } else if (obj.method === "notifications/progress") {
        console.log(`  [NOTIF] progress: job=${obj.params?.progressToken} elapsed=${Math.floor((obj.params?.progress || 0)/1000)}s msg="${obj.params?.message?.slice(0, 100)}…"`);
      }
    } catch { /* skip */ }
  }

  console.log("\n=== STDERR (server logs) ===");
  console.log(stderr || "(empty)");

  process.exit(0);
}, 5000);
