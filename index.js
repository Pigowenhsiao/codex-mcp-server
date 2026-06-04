#!/usr/bin/env node
/**
 * codex-mcp-server — v0.2
 *
 * MCP server (stdio) that wraps the OpenAI Codex CLI (codex 0.135.0).
 *
 * v0.2 changes:
 *   - codex_exec and codex_skill_run are now BACKGROUND jobs.
 *     They return a { job_id, status: "started" } immediately and run Codex
 *     as a detached child process. No timeout.
 *   - Three new tools: codex_poll, codex_list_jobs, codex_kill.
 *   - Every 10 minutes per running job, the server sends a
 *     `notifications/progress` message so a passive observer (e.g. pi's UI)
 *     can see partial progress. A final notification fires on completion.
 *   - codex_review / codex_skill_list / codex_status remain synchronous
 *     (they are usually short-running).
 *
 * Transport: stdio (per MCP convention)
 */

const { spawn } = require("node:child_process");
const { readFileSync, readdirSync, existsSync, statSync } = require("node:fs");
const { join } = require("node:path");
const { randomUUID } = require("node:crypto");
const { McpServer } = require("@modelcontextprotocol/sdk/server/mcp.js");
const { StdioServerTransport } = require("@modelcontextprotocol/sdk/server/stdio.js");
const { z } = require("zod");

// ─── Config ──────────────────────────────────────────────────────────────

// TODO: 複製到新電腦後，請更新為正確的 Codex CLI 路徑，例如：
//   C:/Users/YOUR_NAME/.codex/tools/npm-global/codex.cmd
//   C:/Users/YOUR_NAME/AppData/Local/OpenAI/Codex/bin/codex.exe
const CODEX_BIN = "C:/Users/hsi67063/.codex/tools/npm-global/codex.cmd";
const DEFAULT_SKILLS_DIR = "C:/Users/hsi67063/.codex/skills";
// TODO: 複製到新電腦後，若skills目錄不同，請更新上方路徑
const SYNC_TIMEOUT_MS = 5 * 60 * 1000;     // 5 min for sync tools
const MAX_OUTPUT_CHARS = 200_000;           // larger for background jobs
const MAX_CONCURRENT_JOBS = 5;
const PROGRESS_NOTIFY_INTERVAL_MS = 10 * 60 * 1000;  // 10 min
const COMPLETED_JOB_TTL_MS = 60 * 60 * 1000;          // 1 hour
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;            // sweep every 5 min

// ─── Job Store ───────────────────────────────────────────────────────────

class JobStore {
  constructor({ maxConcurrent }) {
    this.jobs = new Map();
    this.maxConcurrent = maxConcurrent;
  }

  create({ toolName, args, promptPreview, codexArgs, cwd, skillName }) {
    // Reject if we're at the concurrency cap (unless it's a completed job cleanup)
    const running = this.countRunning();
    if (running >= this.maxConcurrent) {
      throw new Error(
        `Concurrency limit reached: ${running}/${this.maxConcurrent} jobs running. ` +
        `Use codex_list_jobs to see active jobs, or codex_kill to free a slot.`
      );
    }

    const id = `codex-${randomUUID().slice(0, 8)}`;
    const job = {
      id,
      toolName,
      args,
      promptPreview,
      codexArgs,
      cwd,
      skillName: skillName || null,
      status: "running",          // "running" | "completed" | "failed" | "killed"
      pid: null,
      startedAt: Date.now(),
      finishedAt: null,
      lastNotifiedAt: 0,
      stdout: "",
      stderr: "",
      exitCode: null,
      error: null,
      child: null,
      notifierHandle: null,        // for per-job 10-min timer
    };
    this.jobs.set(id, job);
    return job;
  }

  get(id) {
    return this.jobs.get(id) || null;
  }

  list() {
    return Array.from(this.jobs.values()).sort((a, b) => b.startedAt - a.startedAt);
  }

  countRunning() {
    let n = 0;
    for (const j of this.jobs.values()) if (j.status === "running") n++;
    return n;
  }

  kill(id) {
    const job = this.jobs.get(id);
    if (!job) return { ok: false, reason: "not_found" };
    if (job.status !== "running") return { ok: false, reason: `not_running (status=${job.status})` };
    try {
      // Mark intent immediately so a fast-following codex_poll can report 'killing'
      job.killRequestedAt = Date.now();
      job.status = "killing";
      try { job.child.kill("SIGTERM"); } catch { /* may already be dead */ }
      // Force-kill after grace period
      setTimeout(() => {
        try { job.child.kill("SIGKILL"); } catch { /* may already be dead */ }
      }, 2000);
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: err.message };
    }
  }

  /** Remove completed jobs older than TTL. */
  sweep(ttlMs) {
    const now = Date.now();
    let removed = 0;
    for (const [id, job] of this.jobs) {
      if (job.status !== "running" && job.finishedAt && (now - job.finishedAt) > ttlMs) {
        this.jobs.delete(id);
        removed++;
      }
    }
    return removed;
  }
}

const store = new JobStore({ maxConcurrent: MAX_CONCURRENT_JOBS });

// ─── Codex runner ────────────────────────────────────────────────────────

/**
 * Run codex CLI and accumulate output. For background jobs, this returns
 * immediately and the child keeps running. For sync jobs, this resolves on exit.
 *
 * If `stdinPayload` is given, it's written to the child's stdin and the
 * stdin is then closed. This avoids shell-quoting issues with multi-word
 * prompts. We use `codex exec -` to tell codex to read from stdin.
 */
function spawnCodex(codexArgs, { cwd, stdinPayload } = {}) {
  const child = spawn(CODEX_BIN, codexArgs, {
    shell: true,
    cwd: cwd || process.cwd(),
    env: process.env,
    windowsHide: true,
  });
  if (stdinPayload !== undefined && stdinPayload !== null) {
    try {
      child.stdin.write(stdinPayload);
      child.stdin.end();
    } catch (err) {
      process.stderr.write(`[codex-mcp] stdin write failed: ${err.message}\n`);
    }
  }
  return child;
}

function appendOutput(buf, chunk) {
  if (buf.length < MAX_OUTPUT_CHARS) {
    buf += chunk.toString("utf8");
    if (buf.length > MAX_OUTPUT_CHARS) {
      buf = buf.slice(0, MAX_OUTPUT_CHARS) + "\n\n[...truncated at " + MAX_OUTPUT_CHARS + " chars]";
    }
  }
  return buf;
}

/**
 * Sync runner with a hard timeout. Used by codex_review and codex_status.
 */
function runCodexSync(codexArgs, { cwd, timeoutMs = SYNC_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    const child = spawnCodex(codexArgs, { cwd });
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
      setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* ignore */ } }, 2000);
    }, timeoutMs);

    child.stdout.on("data", (c) => { stdout = appendOutput(stdout, c); });
    child.stderr.on("data", (c) => { stderr = appendOutput(stderr, c); });
    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ stdout, stderr: stderr + `\n[spawn error: ${err.message}]`, exitCode: -1, timedOut, durationMs: Date.now() - startedAt });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: code ?? 0, timedOut, durationMs: Date.now() - startedAt });
    });
  });
}

/**
 * Attach a child to a job: stream output, set up 10-min notifier, mark done on exit.
 */
function attachJobLifecycle(job) {
  const { child } = job;

  child.stdout.on("data", (c) => { job.stdout = appendOutput(job.stdout, c); });
  child.stderr.on("data", (c) => { job.stderr = appendOutput(job.stderr, c); });

  // Per-job periodic notifier (every PROGRESS_NOTIFY_INTERVAL_MS)
  job.notifierHandle = setInterval(() => {
    if (job.status !== "running") {
      clearInterval(job.notifierHandle);
      return;
    }
    sendProgressNotification(job, { final: false });
  }, PROGRESS_NOTIFY_INTERVAL_MS);

  child.on("error", (err) => {
    job.error = err.message;
    // If user requested kill, report 'killed'; otherwise 'failed'
    job.status = job.killRequestedAt ? "killed" : "failed";
    job.finishedAt = Date.now();
    clearInterval(job.notifierHandle);
    sendProgressNotification(job, { final: true });
  });

  child.on("close", (code) => {
    job.exitCode = code ?? 0;
    // If user requested kill, report 'killed'; otherwise infer from exit code
    if (job.killRequestedAt) {
      job.status = "killed";
    } else {
      job.status = code === 0 ? "completed" : "failed";
    }
    job.finishedAt = Date.now();
    clearInterval(job.notifierHandle);
    sendProgressNotification(job, { final: true });
  });
}

// ─── Notifications ───────────────────────────────────────────────────────

function sendProgressNotification(job, { final = false } = {}) {
  // Defensive: server may not be initialised yet during boot
  if (!server || !server.server) return;

  const elapsedMs = (job.finishedAt || Date.now()) - job.startedAt;
  const minutes = Math.floor(elapsedMs / 60000);
  const seconds = Math.floor((elapsedMs % 60000) / 1000);

  let message;
  if (final) {
    message =
      `[codex-mcp] job ${job.id} ${job.status} after ${minutes}m${seconds}s ` +
      `(exit=${job.exitCode}, stdout=${job.stdout.length}c, stderr=${job.stderr.length}c)`;
  } else {
    message =
      `[codex-mcp] job ${job.id} still running (${minutes}m${seconds}s elapsed). ` +
      `stdout=${job.stdout.length}c, stderr=${job.stderr.length}c. ` +
      `Use codex_poll("${job.id}") to read partial output.`;
  }

  try {
    server.server.notification({
      method: "notifications/progress",
      params: {
        progressToken: job.id,
        progress: elapsedMs,
        message,
      },
    });
    job.lastNotifiedAt = Date.now();
  } catch (err) {
    // Don't crash on notification failure
    process.stderr.write(`[codex-mcp] notification error: ${err.message}\n`);
  }
}

// ─── Frontmatter parser ──────────────────────────────────────────────────

function parseFrontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!m) return {};
  const block = m[1];
  const out = {};
  const nameMatch = block.match(/^name:\s*(.+?)\s*$/m);
  if (nameMatch) out.name = nameMatch[1].replace(/^["']|["']$/g, "");
  const descMatch = block.match(/^description:\s*(>?-?\s*)?((?:\n\s{2,}.+|\n[^-].+)*)/m);
  if (descMatch) {
    out.description = (descMatch[2] || "").split("\n").map((l) => l.trim()).filter(Boolean).join(" ").replace(/^["']|["']$/g, "");
  }
  const trigMatch = block.match(/triggers:\s*\n((?:\s*-\s*.+\n?)+)/);
  if (trigMatch) {
    out.triggers = trigMatch[1].split("\n").map((l) => l.replace(/^\s*-\s*/, "").trim()).filter(Boolean);
  }
  return out;
}

// ─── MCP Server ──────────────────────────────────────────────────────────

const server = new McpServer({
  name: "codex-mcp-server",
  version: "0.2.0",
});

// 1. codex_exec — BACKGROUND
server.tool(
  "codex_exec",
  "Run Codex non-interactively as a BACKGROUND job. Returns immediately with a job_id; " +
    "the actual Codex process runs detached in the MCP server. Use codex_poll(job_id) to " +
    "check status / read partial output, codex_list_jobs to see all jobs, codex_kill to abort. " +
    "Every 10 minutes the server sends a `notifications/progress` message with elapsed time " +
    "and output sizes; a final notification fires on completion. There is NO timeout.",
  {
    prompt: z.string().min(1).describe("The prompt / instructions for Codex."),
    model: z.string().optional().describe("Override the model (e.g. 'o3', 'gpt-5')."),
    working_dir: z.string().optional().describe("Run codex in this directory (default: server cwd)."),
    sandbox_mode: z.enum(["default", "relaxed", "dangerous-bypass"]).optional().describe(
      "Sandbox relaxation level. 'relaxed' adds disk-full-read-access + shell env inherit. " +
      "'dangerous-bypass' fully bypasses sandbox and approvals (EXTREMELY DANGEROUS). " +
      "Omit or use 'default' to use config.toml settings."
    ),
    config_overrides: z
      .array(z.string())
      .optional()
      .describe("Repeatable `-c key=value` overrides, e.g. ['model=o3', 'sandbox=workspace-write']."),
  },
  async ({ prompt, model, working_dir, sandbox_mode, config_overrides }) => {
    const codexArgs = ["exec"];
    if (model) codexArgs.push("-m", model);
    // Sandbox relaxation flags
    if (sandbox_mode === "relaxed") {
      codexArgs.push("-c", "sandbox_permissions=[\"disk-full-read-access\"]");
      codexArgs.push("-c", "shell_environment_policy.inherit=all");
    } else if (sandbox_mode === "dangerous-bypass") {
      codexArgs.push("--dangerously-bypass-approvals-and-sandbox");
    }
    for (const c of config_overrides || []) codexArgs.push("-c", c);
    codexArgs.push("-");  // '-' = read prompt from stdin (avoids shell quoting issues)

    let job;
    try {
      job = store.create({
        toolName: "codex_exec",
        args: { prompt, model, working_dir, sandbox_mode, config_overrides },
        promptPreview: prompt.slice(0, 200) + (prompt.length > 200 ? "…" : ""),
        codexArgs,
        cwd: working_dir,
      });
    } catch (err) {
      return { content: [{ type: "text", text: err.message }], isError: true };
    }

    const child = spawnCodex(codexArgs, { cwd: working_dir, stdinPayload: prompt });
    job.pid = child.pid;
    job.child = child;
    attachJobLifecycle(job);

    return {
      content: [
        {
          type: "text",
          text:
            `### codex_exec: started in background\n` +
            `job_id:    ${job.id}\n` +
            `pid:       ${job.pid}\n` +
            `cwd:       ${working_dir || process.cwd()}\n` +
            `command:   codex ${codexArgs.join(" ")}  (prompt piped via stdin)\n` +
            `\n` +
            `Use these to track the job:\n` +
            `  codex_poll("${job.id}")        - read status and partial output\n` +
            `  codex_list_jobs()              - see all jobs\n` +
            `  codex_kill("${job.id}")        - abort\n` +
            `\n` +
            `A 'notifications/progress' will be sent every 10 min while running, ` +
            `and a final one on completion.`,
        },
      ],
    };
  }
);

// 2. codex_review — SYNC (usually short)
server.tool(
  "codex_review",
  "Run a Codex code review SYNCHRONOUSLY (with a 5-min timeout). " +
    "By default reviews uncommitted changes unless `base` is given.",
  {
    prompt: z.string().optional().describe("Custom review instructions."),
    uncommitted: z.boolean().optional().describe("Pass --uncommitted to review staged + unstaged + untracked."),
    base: z.string().optional().describe("Review changes against this base branch (e.g. 'main')."),
    working_dir: z.string().optional().describe("Repo root to review (default: server cwd)."),
  },
  async ({ prompt, uncommitted, base, working_dir }) => {
    const args = ["review"];
    if (uncommitted) args.push("--uncommitted");
    if (base) args.push("--base", base);
    if (prompt) args.push("--", prompt);
    const result = await runCodexSync(args, { cwd: working_dir });
    const flags = [uncommitted ? "--uncommitted" : null, base ? `--base ${base}` : null].filter(Boolean).join(" ");
    return {
      content: [
        { type: "text", text: `### codex review ${flags}\nexit: ${result.exitCode} (${result.durationMs} ms)\n\n--- stdout ---\n${result.stdout || "(empty)"}\n\n--- stderr ---\n${result.stderr || "(empty)"}` },
      ],
      isError: result.exitCode !== 0,
    };
  }
);

// 3. codex_skill_list — SYNC (filesystem scan)
server.tool(
  "codex_skill_list",
  "List available Codex skills by scanning a directory for SKILL.md files.",
  {
    skills_dir: z.string().optional().describe("Directory to scan (default: C:/Users/hsi67063/.codex/skills)."),
  },
  async ({ skills_dir }) => {
    const root = skills_dir || DEFAULT_SKILLS_DIR;
    if (!existsSync(root)) return { content: [{ type: "text", text: `Skills directory not found: ${root}` }], isError: true };
    const skills = [];
    function walk(dir) {
      for (const entry of readdirSync(dir)) {
        if (entry === "node_modules" || entry.startsWith(".")) continue;
        const full = join(dir, entry);
        let st; try { st = statSync(full); } catch { continue; }
        if (st.isDirectory()) walk(full);
        else if (entry === "SKILL.md") {
          try {
            const text = readFileSync(full, "utf8");
            const meta = parseFrontmatter(text);
            if (meta.name) skills.push({ name: meta.name, description: meta.description || "", triggers: meta.triggers || [], path: full });
          } catch { /* ignore */ }
        }
      }
    }
    walk(root);
    if (skills.length === 0) return { content: [{ type: "text", text: `No skills with 'name:' frontmatter found under ${root}` }] };
    const lines = [`Found ${skills.length} skill(s) under ${root}:\n`];
    for (const s of skills) {
      lines.push(`## ${s.name}`);
      lines.push(`path: ${s.path}`);
      if (s.description) lines.push(`description: ${s.description}`);
      if (s.triggers.length) lines.push(`triggers: ${s.triggers.join(", ")}`);
      lines.push("");
    }
    return { content: [{ type: "text", text: lines.join("\n") }] };
  }
);

// 4. codex_skill_run — BACKGROUND (composes prompt then runs codex exec)
server.tool(
  "codex_skill_run",
  "Run a Codex skill as a BACKGROUND job. Reads the skill's SKILL.md, prepends its body " +
    "to your user_input, then spawns `codex exec` in the background. Returns a job_id immediately.",
  {
    skill_name: z.string().min(1).describe("The `name:` frontmatter of the skill to run."),
    user_input: z.string().min(1).describe("The actual task / question to send to Codex."),
    model: z.string().optional().describe("Override the model."),
    working_dir: z.string().optional().describe("Working directory for codex exec."),
    sandbox_mode: z.enum(["default", "relaxed", "dangerous-bypass"]).optional().describe(
      "Sandbox relaxation level. 'relaxed' adds disk-full-read-access + shell env inherit. " +
      "'dangerous-bypass' fully bypasses sandbox and approvals."
    ),
    skills_dir: z.string().optional().describe("Directory to search (default: C:/Users/hsi67063/.codex/skills)."),
  },
  async ({ skill_name, user_input, model, working_dir, sandbox_mode, skills_dir }) => {
    const root = skills_dir || DEFAULT_SKILLS_DIR;
    if (!existsSync(root)) return { content: [{ type: "text", text: `Skills directory not found: ${root}` }], isError: true };

    // Find skill
    let skillPath = null, skillBody = null;
    function find(dir) {
      for (const entry of readdirSync(dir)) {
        if (entry === "node_modules" || entry.startsWith(".")) continue;
        const full = join(dir, entry);
        let st; try { st = statSync(full); } catch { continue; }
        if (st.isDirectory()) find(full);
        else if (entry === "SKILL.md") {
          try {
            const text = readFileSync(full, "utf8");
            const meta = parseFrontmatter(text);
            if (meta.name === skill_name) {
              skillPath = full;
              skillBody = text.replace(/^---[\s\S]*?---\r?\n/, "");
              return;
            }
          } catch { /* ignore */ }
        }
      }
    }
    find(root);

    if (!skillPath) {
      return { content: [{ type: "text", text: `Skill '${skill_name}' not found under ${root}. Use codex_skill_list to see available skills.` }], isError: true };
    }

    const composedPrompt = `# Skill: ${skill_name}\n\n${skillBody}\n\n---\n\n# User input\n\n${user_input}`;
    const codexArgs = ["exec"];
    if (model) codexArgs.push("-m", model);
    if (sandbox_mode === "relaxed") {
      codexArgs.push("-c", "sandbox_permissions=[\"disk-full-read-access\"]");
      codexArgs.push("-c", "shell_environment_policy.inherit=all");
    } else if (sandbox_mode === "dangerous-bypass") {
      codexArgs.push("--dangerously-bypass-approvals-and-sandbox");
    }
    codexArgs.push("-");  // read prompt from stdin

    let job;
    try {
      job = store.create({
        toolName: "codex_skill_run",
        args: { skill_name, user_input, model, working_dir, sandbox_mode, skills_dir },
        promptPreview: `[skill:${skill_name}] ${user_input.slice(0, 180)}${user_input.length > 180 ? "…" : ""}`,
        codexArgs,
        cwd: working_dir,
        skillName: skill_name,
      });
    } catch (err) {
      return { content: [{ type: "text", text: err.message }], isError: true };
    }

    const child = spawnCodex(codexArgs, { cwd: working_dir, stdinPayload: composedPrompt });
    job.pid = child.pid;
    job.child = child;
    attachJobLifecycle(job);

    return {
      content: [
        {
          type: "text",
          text:
            `### codex_skill_run: started in background\n` +
            `job_id:    ${job.id}\n` +
            `skill:     ${skill_name} (${skillPath})\n` +
            `pid:       ${job.pid}\n` +
            `cwd:       ${working_dir || process.cwd()}\n` +
            `\n` +
            `Use codex_poll("${job.id}") to check status, or codex_kill to abort.`,
        },
      ],
    };
  }
);

// 5. codex_status — SYNC
server.tool(
  "codex_status",
  "Run `codex doctor` synchronously to diagnose the Codex installation. " +
    "NOTE: `codex doctor` is slow (~2-3 min on this machine) and the 5-min sync timeout applies.",
  {},
  async () => {
    const result = await runCodexSync(["doctor"], { timeoutMs: SYNC_TIMEOUT_MS });
    return {
      content: [{ type: "text", text: `### codex doctor\nexit: ${result.exitCode} (${result.durationMs} ms)\n\n${result.stdout || "(empty)"}\n\n--- stderr ---\n${result.stderr || "(empty)"}` }],
      isError: result.exitCode !== 0,
    };
  }
);

// 6. codex_poll — NEW
server.tool(
  "codex_poll",
  "Check the status of a background Codex job. Returns current status, elapsed time, " +
    "and accumulated stdout/stderr (truncated to MAX_OUTPUT_CHARS = 200,000 chars per stream).",
  {
    job_id: z.string().describe("The job_id returned from codex_exec or codex_skill_run."),
    include_output: z.boolean().optional().describe("If true (default), include full stdout/stderr. " +
      "If false, return only metadata (status, duration, output sizes)."),
    tail_chars: z.number().int().nonnegative().optional().describe("If set, only return the last N chars of stdout/stderr " +
      "(useful for long-running jobs to save context)."),
  },
  async ({ job_id, include_output = true, tail_chars }) => {
    const job = store.get(job_id);
    if (!job) return { content: [{ type: "text", text: `No job with id '${job_id}'. Use codex_list_jobs to see valid ids.` }], isError: true };

    const elapsedMs = (job.finishedAt || Date.now()) - job.startedAt;
    const minutes = Math.floor(elapsedMs / 60000);
    const seconds = Math.floor((elapsedMs % 60000) / 1000);

    const meta = {
      job_id: job.id,
      tool: job.toolName,
      skill: job.skillName,
      status: job.status,
      pid: job.pid,
      cwd: job.cwd,
      started_at: new Date(job.startedAt).toISOString(),
      finished_at: job.finishedAt ? new Date(job.finishedAt).toISOString() : null,
      elapsed: `${minutes}m${seconds}s`,
      exit_code: job.exitCode,
      error: job.error,
      prompt_preview: job.promptPreview,
      stdout_chars: job.stdout.length,
      stderr_chars: job.stderr.length,
    };

    if (!include_output) {
      return { content: [{ type: "text", text: "```json\n" + JSON.stringify(meta, null, 2) + "\n```" }] };
    }

    const stdout = tail_chars ? job.stdout.slice(-tail_chars) : job.stdout;
    const stderr = tail_chars ? job.stderr.slice(-tail_chars) : job.stderr;
    const out =
      `### codex_poll: ${job.id} [${job.status}]\n` +
      "```json\n" + JSON.stringify(meta, null, 2) + "\n```\n" +
      `\n--- stdout (${job.stdout.length} chars${tail_chars ? `, showing last ${tail_chars}` : ""}) ---\n` +
      (stdout || "(empty)") +
      `\n\n--- stderr (${job.stderr.length} chars${tail_chars ? `, showing last ${tail_chars}` : ""}) ---\n` +
      (stderr || "(empty)");

    return { content: [{ type: "text", text: out }] };
  }
);

// 7. codex_list_jobs — NEW
server.tool(
  "codex_list_jobs",
  "List all Codex jobs (running, completed, failed, killed) currently tracked by this server. " +
    "Completed jobs are kept for 1 hour after completion, then swept.",
  {
    status_filter: z.enum(["running", "completed", "failed", "killed", "all"]).optional()
      .describe("Only show jobs with this status (default: 'all')."),
  },
  async ({ status_filter = "all" }) => {
    let jobs = store.list();
    if (status_filter !== "all") jobs = jobs.filter((j) => j.status === status_filter);
    if (jobs.length === 0) return { content: [{ type: "text", text: `No jobs (filter: ${status_filter}).` }] };

    const running = store.countRunning();
    const lines = [
      `### Codex jobs (${jobs.length} total, ${running} running, max ${MAX_CONCURRENT_JOBS})`,
      ``,
      `| job_id | tool | skill | status | elapsed | stdout | stderr |`,
      `|---|---|---|---|---:|---:|---:|`,
    ];
    for (const j of jobs) {
      const elapsedMs = (j.finishedAt || Date.now()) - j.startedAt;
      const em = `${Math.floor(elapsedMs / 60000)}m${Math.floor((elapsedMs % 60000) / 1000)}s`;
      lines.push(
        `| ${j.id} | ${j.toolName} | ${j.skillName || "—"} | ${j.status} | ${em} | ${j.stdout.length}c | ${j.stderr.length}c |`
      );
    }
    return { content: [{ type: "text", text: lines.join("\n") }] };
  }
);

// 8. codex_kill — NEW
server.tool(
  "codex_kill",
  "Abort a running Codex job. Sends SIGTERM, then SIGKILL after 2 seconds if still alive.",
  {
    job_id: z.string().describe("The job_id returned from codex_exec or codex_skill_run."),
  },
  async ({ job_id }) => {
    const result = store.kill(job_id);
    if (!result.ok) {
      return { content: [{ type: "text", text: `Kill failed for ${job_id}: ${result.reason}` }], isError: true };
    }
    return { content: [{ type: "text", text: `Sent SIGTERM to job ${job_id} (SIGKILL after 2s grace). Use codex_poll to confirm.` }] };
  }
);

// ─── Periodic cleanup of completed jobs ──────────────────────────────────

const cleanupTimer = setInterval(() => {
  const removed = store.sweep(COMPLETED_JOB_TTL_MS);
  if (removed > 0) process.stderr.write(`[codex-mcp] swept ${removed} expired job(s) from store\n`);
}, CLEANUP_INTERVAL_MS);

// ─── Boot ────────────────────────────────────────────────────────────────

const transport = new StdioServerTransport();
server.connect(transport).catch((err) => {
  process.stderr.write(`[codex-mcp-server] fatal: ${err.stack || err.message}\n`);
  process.exit(1);
});

// Clean shutdown: kill all running jobs
function shutdown(reason) {
  process.stderr.write(`[codex-mcp] shutting down (${reason})\n`);
  clearInterval(cleanupTimer);
  for (const j of store.list()) {
    if (j.status === "running" && j.child) {
      try { j.child.kill("SIGTERM"); } catch { /* ignore */ }
    }
  }
  process.exit(0);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
