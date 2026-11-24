// Provider: turns a task (+ retrieved lessons) into candidate code, and turns a
// failure into distilled lessons. Three interchangeable backends behind one API:
//   cli  -> the authenticated `dropstone run` (default for real runs, no key)
//   api  -> hosted OpenAI-compatible HTTP endpoint (needs DROPSTONE_API_KEY)
//   mock -> offline simulation used as a control for the harness itself

import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { appendFileSync } from "node:fs";
import { CONFIG } from "./config.mjs";
import { CONVENTIONS } from "./tasks.mjs";

// Retry activity must reach the TRACE, not just stdout.
//
// A turn only writes its trace line when it completes, so a turn stuck in a
// ten-minute retry loop left the trace file showing "EVAL 1 started" and
// nothing else — indistinguishable from a hang, while stdout showed steady
// progress. Whoever is watching the trace should see the same story.
function note(msg) {
  console.log(`      ${msg}`);
  if (!CONFIG.tracePath) return;
  try {
    appendFileSync(CONFIG.tracePath, `  ${msg}\n`, "utf8");
  } catch {
    /* never let logging take a run down */
  }
}

// Verbatim reasoning, streamed to its own file so it can be tailed live.
//
// Buffered rather than written per delta: a turn arrives as thousands of ~300
// byte SSE frames (10.4 MB across one 729s turn), and a synchronous write per
// frame would put disk I/O in the hot path of the stream parser. Flushing on
// size or on a short interval keeps the file within a second of live while
// costing a few dozen writes instead of tens of thousands.
let thoughtBuffer = "";
let thoughtTimer = null;

function flushThoughts() {
  if (!thoughtBuffer || !CONFIG.reasoningPath) return;
  const pending = thoughtBuffer;
  thoughtBuffer = "";
  try {
    appendFileSync(CONFIG.reasoningPath, pending, "utf8");
  } catch {
    /* logging must never take a run down */
  }
}

function think(text) {
  if (!CONFIG.reasoningPath || !text) return;
  thoughtBuffer += text;
  if (thoughtBuffer.length > 4096) return flushThoughts();
  if (thoughtTimer) return;
  thoughtTimer = setTimeout(() => {
    thoughtTimer = null;
    flushThoughts();
  }, 1000);
  thoughtTimer.unref?.();
}

// Turn boundaries, so the file reads as a sequence of thoughts rather than one
// undifferentiated wall of text.
export function markThinking(header) {
  if (!CONFIG.reasoningPath) return;
  flushThoughts();
  try {
    appendFileSync(CONFIG.reasoningPath, `\n\n${"=".repeat(72)}\n${header}\n${"=".repeat(72)}\n`, "utf8");
  } catch {
    /* ignore */
  }
}

// ---------------------------------------------------------------------------
// Prompt construction
// ---------------------------------------------------------------------------

function solveMessages(task, lessons) {
  let sys =
    "You are an automated coding agent solving one tiny self-contained JavaScript kata for a specific repository. " +
    "Do NOT use any tools. Reply with NOTHING but a single fenced ```js code block containing a function exported as the default export, " +
    "e.g. `export default function name(args) { ... }`. No prose, no explanation.";
  if (lessons && lessons.length) {
    sys +=
      "\n\nThis repository enforces the following conventions, learned from earlier tasks. Follow ALL of them exactly:\n" +
      lessons.map((l, i) => `${i + 1}. ${l.strategy}`).join("\n");
  }
  const user =
    `Implement \`${task.fnName}\`.\n${task.prompt}\n` +
    `Example call (inputs only): ${task.exampleCall}\n` +
    `Export the function as the default export.`;
  return { sys, user };
}

function distillMessages(task, code, failures) {
  const sys =
    "You are reviewing why an automated solution just failed a repository's hidden tests. " +
    "The failures reveal GENERAL conventions this repository enforces on every task (for example how successful results are wrapped, " +
    "how positions/indices are numbered, or how invalid input must be signalled). " +
    "Infer the general, reusable conventions to follow on ALL future tasks here. Do NOT describe problem-specific logic. " +
    'Reply with ONLY a JSON array, 1 to 3 items, each: {"situation": "...", "strategy": "...", "why": "..."}.';
  const user =
    `Task: ${task.prompt}\n\nYour solution:\n${code}\n\nFailures (expected vs got):\n` +
    failures
      .slice(0, 6)
      .map((f) => {
        if (f.expectedThrow !== undefined)
          return `- ${task.fnName}(${(f.args || []).map((a) => JSON.stringify(a)).join(", ")}): expected it to THROW Error("${f.expectedThrow}"), but it returned ${JSON.stringify(f.got)}`;
        return `- ${task.fnName}(${(f.args || []).map((a) => JSON.stringify(a)).join(", ")}): expected ${JSON.stringify(f.expect)}, got ${JSON.stringify(f.got ?? f.error)}`;
      })
      .join("\n");
  return { sys, user };
}

// ---------------------------------------------------------------------------
// Parsing helpers
// ---------------------------------------------------------------------------

export function extractCode(text) {
  const fenced = text.match(/```(?:[a-zA-Z0-9]+)?\s*([\s\S]*?)```/);
  if (fenced) return fenced[1].trim();
  // Truncated response: the opening fence arrived but the stream was cut before
  // the closing one. Returning the raw text would hand the runner a literal
  // "```js" line, which fails as a syntax error and reads like a bad candidate
  // rather than a clipped one.
  const open = text.match(/```(?:[a-zA-Z0-9]+)?\s*\n([\s\S]*)$/);
  if (open) return open[1].trim();

  // No fence at all. Only treat the bare text as code if it actually looks like
  // a module — otherwise a stalled turn returning 55 characters of prose gets
  // scored as a program, fails with "Unexpected identifier 'current'", and is
  // logged as a failed TECHNIQUE. That is noise masquerading as evidence: no
  // candidate was ever written.
  const bare = text.trim();
  return /\bexport\s+default\b|\bfunction\s+\w*\s*\(/.test(bare) ? bare : "";
}

function extractJsonArray(text) {
  const m = text.match(/\[[\s\S]*\]/);
  if (!m) return [];
  try {
    const arr = JSON.parse(m[0]);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// CLI backend: drive the already-authenticated dropstone.exe
// ---------------------------------------------------------------------------

function ensureRunspace() {
  if (!existsSync(CONFIG.neutralDir)) mkdirSync(CONFIG.neutralDir, { recursive: true });
}

function parseCliEvents(stdout) {
  // newline-delimited JSON events; the answer is the concatenation of `text`
  // parts (keyed by part id so a re-emitted part does not double-count).
  // Reasoning and token usage are pulled out alongside so a run can be watched
  // and costed without re-parsing the stream elsewhere.
  const parts = new Map();
  const order = [];
  let reasoning = "";
  let usage = null;
  for (const line of stdout.split("\n")) {
    const s = line.trim();
    if (!s || s[0] !== "{") continue;
    try {
      const ev = JSON.parse(s);
      if (ev.type === "text" && ev.part && typeof ev.part.text === "string") {
        if (!parts.has(ev.part.id)) order.push(ev.part.id);
        parts.set(ev.part.id, ev.part.text);
      } else if (ev.type === "reasoning" && ev.part && typeof ev.part.text === "string") {
        reasoning += ev.part.text;
      }
      // The usage payload has moved between CLI versions, so take it from
      // wherever it turns up rather than pinning one path.
      const u = ev.tokens || ev.usage || ev.part?.tokens || ev.part?.usage || ev.info?.tokens;
      if (u && typeof u === "object") usage = u;
    } catch {
      /* ignore keepalives / non-JSON */
    }
  }
  return { text: order.map((id) => parts.get(id)).join(""), reasoning, usage };
}

function cliComplete(model, effort, prompt) {
  ensureRunspace();
  return new Promise((resolve) => {
    const args = ["run", "--format", "json", "-m", `dropstone/${model}`];
    if (effort) args.push("--variant", effort);
    args.push(prompt);
    const child = spawn(CONFIG.dropstoneBin, args, {
      cwd: CONFIG.neutralDir,
      stdio: ["ignore", "pipe", "pipe"]
    });
    let out = "";
    let err = "";
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        try { child.kill(); } catch {}
        resolve({ ...parseCliEvents(out), error: "timeout" });
      }
    }, CONFIG.cliTimeoutMs);
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const parsed = parseCliEvents(out);
      resolve({ ...parsed, error: parsed.text ? "" : "no_output:" + err.slice(0, 200) });
    });
    child.on("error", (e) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ text: "", error: e.message });
    });
  });
}

// ---------------------------------------------------------------------------
// API backend: hosted OpenAI-compatible endpoint
// ---------------------------------------------------------------------------

// Streamed, deliberately. A candidate that reasons for two minutes is normal
// here, and a non-streamed request dies at the Cloudflare edge with a 524 long
// before the model is done (observed at 125s). Streaming keeps bytes flowing so
// the connection survives; it also gives us usage from the final chunk.
async function apiComplete(model, effort, sys, user) {
  const controller = new AbortController();
  const abort = setTimeout(() => controller.abort(), CONFIG.cliTimeoutMs);
  let res;
  try {
    res = await fetch(`${CONFIG.baseUrl}/chat/completions`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        Authorization: `Bearer ${CONFIG.apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model,
        stream: true,
        stream_options: { include_usage: true },
        // Bounded so one verbose candidate cannot eat the whole wall-clock
        // budget. ~2.5k tokens is more than a packing optimiser needs, and a
        // response clipped at the limit still scores rather than timing out.
        // With reasoning on the budget must cover the thinking too, or the
        // model spends the entire allowance before it writes a line of code.
        // Generous on purpose. 1,430 output tokens for analysis AND code was
        // the measured symptom of a model not thinking hard enough: it shipped
        // an inverted conditional and a self-labelled placeholder because it
        // had no room to check its own work. Reasoning in the open costs
        // tokens, and a clipped program scores zero, so the ceiling has to
        // cover a real self-review plus the full program.
        max_tokens: currentCeiling(model),
        messages: [
          { role: "system", content: sys },
          { role: "user", content: user }
        ],
        // Explicit opt-in via --reasoning. Inferring it from effort silently
        // enabled it for the distiller, where it reasoned past every timeout
        // and returned nothing, so the store stayed empty while the run
        // reported "memory ON".
        ...(CONFIG.reasoning ? { reasoning: { enabled: true, effort } } : {}),
        // DeepSeek's native thinking is a separate switch from `reasoning`.
        // chat.dropstone.io notes that `reasoning:{enabled:false}` alone is
        // "only partial" and pairs it with this — which is why disabling
        // reasoning here still left calls running for ~5 minutes: the model was
        // thinking natively where we could neither see it nor bound it.
        ...(CONFIG.nativeThinking === null ? {} : { chat_template_kwargs: { thinking: CONFIG.nativeThinking } })
      })
    });
  } catch (e) {
    clearTimeout(abort);
    return { text: "", reasoning: "", usage: null, error: e.name === "AbortError" ? "timeout" : e.message };
  }

  if (!res.ok) {
    clearTimeout(abort);
    const body = (await res.text()).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
    return { text: "", reasoning: "", usage: null, error: `api ${res.status}: ${body.slice(0, 200)}` };
  }

  let text = "";
  let reasoning = "";
  let usage = null;
  let buffer = "";

  // Live progress into the trace while the stream is open.
  //
  // Reasoning used to be buffered and written only when the turn completed, so
  // a model thinking for 45 minutes looked exactly like a hung process — and
  // that ambiguity is what made dropstone-heavy so hard to diagnose. Reporting
  // every 30 seconds turns "is it working?" into a question the log answers.
  // The heartbeat is a timer, not a per-chunk check: a stream that has gone
  // completely silent delivers no chunks, so chunk-driven reporting would print
  // nothing in exactly the case worth diagnosing. `bytes` distinguishes "the
  // model is thinking" (bytes climbing, content flat) from "the connection is
  // dead" (bytes frozen).
  const streamStart = Date.now();
  let bytes = 0;
  let lastBytes = -1;
  let lastChunkAt = Date.now();

  const report = (label) => {
    const secs = ((Date.now() - streamStart) / 1000).toFixed(0);
    const idle = ((Date.now() - lastChunkAt) / 1000).toFixed(0);
    const state =
      bytes === lastBytes
        ? `SILENT for ${idle}s — no bytes arriving`
        : text.length
          ? "writing the program"
          : "thinking";
    lastBytes = bytes;
    note(
      `[stream ${secs}s] ${label} — ${state}: ` +
        `${reasoning.length} chars reasoning, ${text.length} chars content, ${bytes} bytes total`
    );
  };

  const heartbeat = setInterval(() => report("progress"), 30000);
  heartbeat.unref?.();

  try {
    for await (const chunk of res.body) {
      bytes += chunk.length;
      lastChunkAt = Date.now();
      buffer += Buffer.from(chunk).toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const s = line.trim();
        if (!s.startsWith("data:")) continue;
        const payload = s.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        try {
          const j = JSON.parse(payload);
          const d = j?.choices?.[0]?.delta;
          if (typeof d?.content === "string") text += d.content;
          if (typeof d?.reasoning === "string") reasoning += d.reasoning;
          if (typeof d?.reasoning_content === "string") reasoning += d.reasoning_content;
          if (j?.usage) usage = j.usage;
        } catch {
          /* partial or non-JSON keepalive */
        }
      }
    }
  } catch (e) {
    clearInterval(heartbeat);
    report("STREAM BROKE");
    clearTimeout(abort);
    // Whatever arrived before the stream broke is still worth scoring.
    return { text, reasoning, usage, error: text ? "" : e.name === "AbortError" ? "timeout" : e.message };
  }
  clearInterval(heartbeat);
  report("done");
  clearTimeout(abort);
  return { text, reasoning, usage, error: text ? "" : "empty_stream" };
}

// ---------------------------------------------------------------------------
// Mock backend: a simulated learner. Its ONLY advantage in the treatment
// condition is the lessons the harness feeds it, so it is a faithful positive
// control (treatment should climb) and negative control (no memory -> flat).
// ---------------------------------------------------------------------------

function mockSolve(task, lessons) {
  const learned = new Set((lessons || []).map((l) => l.tag).filter(Boolean));
  const applies = task.conventions.every((c) => learned.has(c));
  const fn = applies ? task.solution : task.coldSolution;
  return `export default ${fn.toString()}`;
}

function mockDistill(task) {
  return task.conventions.map((c) => ({
    tag: c,
    situation: `Any function in this repo (observed via ${task.fnName})`,
    strategy: CONVENTIONS[c],
    why: "Inferred from failing hidden tests."
  }));
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Streamed chat with tool calling. Returns the assistant turn as
 * { text, toolCalls, usage, error } so the caller can run the tools and
 * continue the conversation.
 *
 * Streamed rather than a plain request for the same reason as everything else
 * here: a non-streamed call that takes over 100 seconds is killed at the
 * Cloudflare edge with a 524, and writing a program takes longer than that.
 * The cost is that tool-call arguments arrive as fragments and have to be
 * reassembled by index.
 */
// Transient stream failures are normal on a multi-minute streamed response and
// must not cost an evaluation. Observed: `terminated` (undici's socket-closed
// error) 130s into a turn that was still writing prose — nothing to do with the
// model or the tools, and a run of several hours will hit it repeatedly.
const TRANSIENT = /terminated|ECONNRESET|socket hang up|other side closed|EPIPE|fetch failed/i;

// A 402 here does NOT mean "out of money". The upstream prices the WORST CASE
// (max_tokens x that model's rate) and refuses if remaining credit cannot cover
// it, so the largest requestable max_tokens shrinks as credit is spent.
// Measured in one session: dropstone-heavy accepted 64,000 early on, then
// 12,000 was the ceiling an hour later, while dropstone-fast still accepted
// 32,000. Hard-coding any number breaks the moment the ceiling moves.
const CREDIT_LIMITED = /\b402\b/;

// Floor below which a run should FAIL rather than continue degraded.
//
// Backing off is right for a model with headroom to spare — dropstone-fast asks
// for 32,000 and needs ~2,500, so halving costs it nothing. It is wrong for a
// model that needs the budget: dropstone-heavy used 32,547 and 22,469 output
// tokens on the turns that produced its best result, so running it at 8,000
// starves the reasoning and yields attempts that look valid and are not worth
// keeping. A degraded result that enters the archive is worse than no result,
// because every later candidate reads that archive.
const MIN_TOKENS = Number(
  (process.argv.find((a) => a.startsWith("--min-tokens=")) || "").slice(13) || process.env.LAB_MIN_TOKENS || 4000
);

/**
 * Largest max_tokens the upstream will currently accept, found by halving.
 * Cached per model so the cost is paid once, not on every call.
 */
const tokenCeiling = new Map();

// ---------------------------------------------------------------------------
// The wall-clock ceiling.
//
// A single request is severed at ~900s no matter what the client asks for:
// measured 900.5s with no client timeout at all, and 900.4s on
// server.dropstone.io, which is not Cloudflare-fronted. Both hosts, same
// number, so it is not something this side can raise.
//
// What CAN be controlled is how much work one request is asked to do. A budget
// the model cannot spend inside the window guarantees the connection dies
// mid-thought and the whole turn is lost — at 58 tok/s measured, 64,000 tokens
// needs ~1,100s and never lands, while 32,000 needs ~550s and does.
//
// This is exactly what dropstone-cli already does. It pins every request to
// OUTPUT_TOKEN_MAX = 32_000 (provider/transform.ts) and reaches long horizons
// through many short turns rather than one long one. The lab was asking a
// single request to do what the CLI deliberately splits up.
//
// So: derive the ceiling from measured throughput instead of guessing. Start at
// the CLI's 32k, then adapt to whatever this model actually sustains.
const WALL_CLOCK_MS = 900_000;
const SAFETY = 0.7; // leave room to finish writing, not just thinking
const observedRate = new Map(); // model -> tokens/sec

export function recordThroughput(model, tokens, elapsedMs) {
  if (!tokens || elapsedMs < 5000) return;
  const rate = tokens / (elapsedMs / 1000);
  // Smooth so one slow turn does not collapse the budget for the next.
  const prev = observedRate.get(model);
  observedRate.set(model, prev ? prev * 0.6 + rate * 0.4 : rate);
}

function fitsInWindow(model) {
  // Jobs have no window to fit. The 900s limit belongs to an inbound HTTP
  // request, and a job is run by the server with no client on the wire, so
  // capping its budget to what fits in 900s throttles it for a constraint that
  // does not apply — and does so catastrophically, because the cap feeds on
  // itself. Measured: turn 1 spent 61,298 tokens over 2442s, a rate of 25.1
  // tok/s, which set the next ceiling to 25.1 x 900 x 0.7 = 15,813. Turn 2 was
  // then truncated at exactly 15,809 tokens, mid-function, and the model
  // correctly reported its own reply had been cut off. The shorter turn lowered
  // the measured rate again, shrinking the next budget further.
  if (CONFIG.jobs) return CONFIG.maxTokens;

  const rate = observedRate.get(model);
  if (!rate) return CONFIG.maxTokens;
  return Math.max(MIN_TOKENS, Math.floor(rate * (WALL_CLOCK_MS / 1000) * SAFETY));
}

function currentCeiling(model) {
  return Math.min(CONFIG.maxTokens, fitsInWindow(model), tokenCeiling.get(model) ?? Infinity);
}

function lowerCeiling(model) {
  const next = Math.max(MIN_TOKENS, Math.floor(currentCeiling(model) / 2));
  tokenCeiling.set(model, next);
  return next;
}

/**
 * Run a turn as a server-side job instead of a streaming request.
 *
 * The 900s ceiling belongs to the inbound connection, not to the model: an
 * endpoint streaming nothing but keepalives died at 899.2s, and a probe with no
 * client timeout at all still died at 900.5s. Outbound calls made BY the server
 * are not capped, so handing the work over and polling removes the ceiling
 * entirely — which is the difference between dropstone-heavy finishing a turn
 * and being severed mid-derivation, since it needs ~42k output tokens at
 * 18-58 tok/s.
 *
 * Polling also gives something streaming never did: the reasoning is readable
 * while the job runs, because the server persists it as it arrives. We mirror
 * each new slice into the same live reasoning file the streaming path writes,
 * so `tail -f` behaves identically whichever transport is in use.
 */
async function chatViaJob({ role = "solver", messages }) {
  const model = CONFIG.models[role] || CONFIG.models.solver;
  const effort = CONFIG.effort[role] || CONFIG.effort.solver;
  const started = Date.now();
  const el = () => ((Date.now() - started) / 1000).toFixed(0);

  let submit;
  try {
    submit = await fetch(`${CONFIG.baseUrl}/jobs`, {
      method: "POST",
      headers: { Authorization: `Bearer ${CONFIG.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        messages,
        max_tokens: currentCeiling(model),
        ...(CONFIG.reasoning ? { reasoning: { enabled: true, effort } } : {})
      })
    });
  } catch (e) {
    return { text: "", reasoning: "", toolCalls: [], error: `job submit failed: ${e.message}` };
  }

  if (!submit.ok) {
    const body = (await submit.text()).replace(/\s+/g, " ").slice(0, 200);
    return { text: "", reasoning: "", toolCalls: [], error: `api ${submit.status}: ${body}` };
  }

  const { id } = await submit.json();
  note(`job ${String(id).slice(0, 8)} accepted — polling every ${CONFIG.jobPollMs / 1000}s, no 900s ceiling`);
  markThinking(`job ${String(id).slice(0, 8)}  ${model}  ${new Date().toISOString()}`);

  let mirrored = 0;

  // Stall detection.
  //
  // A job whose process dies stays `running` in the database forever: the
  // SIGTERM handler that would mark it interrupted needs an async write, and
  // Railway sends SIGTERM with zero seconds of grace by default, so the write
  // never lands. Measured: a redeploy mid-run left job 9ee9c4a5 reporting
  // `running` with both counters frozen, and the lab polled it for twenty
  // minutes without noticing anything was wrong.
  //
  // Neither counter moving for this long means the job is not being worked on,
  // whatever the status column claims.
  const STALL_MS = 6 * 60 * 1000;
  let lastProgressAt = Date.now();
  let lastTotal = -1;

  for (;;) {
    await new Promise((r) => setTimeout(r, CONFIG.jobPollMs));

    let job;
    try {
      const res = await fetch(`${CONFIG.baseUrl}/jobs/${id}`, {
        headers: { Authorization: `Bearer ${CONFIG.apiKey}` }
      });
      if (!res.ok) {
        note(`job ${String(id).slice(0, 8)} poll returned ${res.status} — retrying`);
        continue;
      }
      job = await res.json();
    } catch (e) {
      // A failed poll says nothing about the job, which is running on the
      // server. Keep waiting rather than abandoning work already paid for.
      note(`job ${String(id).slice(0, 8)} poll error (${e.message}) — retrying`);
      continue;
    }

    const reasoning = job.reasoning || "";
    if (reasoning.length > mirrored) {
      think(reasoning.slice(mirrored));
      mirrored = reasoning.length;
    }

    if (job.status === "running") {
      // Trust the counters, not the status column. A job whose process was
      // killed keeps reporting `running` because marking it interrupted needs
      // an async write that SIGKILL does not wait for.
      const total = reasoning.length + (job.content || "").length;
      if (total > lastTotal) {
        lastTotal = total;
        lastProgressAt = Date.now();
      } else if (Date.now() - lastProgressAt > STALL_MS) {
        note(
          `job ${String(id).slice(0, 8)} STALLED — no progress for ` +
            `${Math.round((Date.now() - lastProgressAt) / 60000)} min while still reporting "running". ` +
            `Its worker is gone (most often a server redeploy: Railway sends SIGTERM with 0s grace). ` +
            `Abandoning rather than polling a dead job.`
        );
        return {
          text: job.content || "",
          reasoning,
          toolCalls: [],
          usage: {},
          error: "job stalled — worker died, most likely a redeploy mid-run"
        };
      }

      note(
        `[job ${String(id).slice(0, 8)} ${el()}s] ${reasoning.length} chars reasoning, ` +
          `${(job.content || "").length} chars answer` +
          (Number(el()) > 900 ? "  (past 900s — impossible on the streaming path)" : "")
      );
      continue;
    }

    const usage = job.usage || {};
    recordThroughput(model, usage.completion_tokens, Date.now() - started);
    note(
      `job ${String(id).slice(0, 8)} ${job.status} after ${el()}s — ` +
        `${reasoning.length} chars reasoning, ${(job.content || "").length} chars answer`
    );

    return {
      text: job.content || "",
      reasoning,
      toolCalls: [],
      usage: { prompt_tokens: usage.prompt_tokens, completion_tokens: usage.completion_tokens },
      error: job.status === "done" ? "" : job.error || job.status
    };
  }
}

export async function chatWithTools({ role = "solver", messages, tools, attempt = 0 }) {
  // Jobs carry no tool schema: the server runs a plain completion. The evolve
  // loop's default path is already tool-free, so this only excludes --tools.
  if (CONFIG.jobs && CONFIG.backend === "api" && !tools) {
    return chatViaJob({ role, messages });
  }
  const r = await chatWithToolsOnce({ role, messages, tools });
  // Retry only when nothing usable came back. A stream that dropped after
  // producing a tool call still carries the work; discarding it would be worse
  // than the failure.
  // A 402 is transient more often than terminal.
  //
  // The upstream checks whether remaining credit covers max_tokens x rate at
  // the moment of the request, so the answer changes as balance is topped up or
  // as other traffic clears. Retrying the SAME budget with a wait is therefore
  // the right first move; halving is a last resort, and only down to a floor
  // below which the model cannot do useful work anyway.
  if (r.error && CREDIT_LIMITED.test(r.error) && attempt < 10) {
    const model = CONFIG.models[role] || CONFIG.models.solver;
    const ceiling = currentCeiling(model);
    // Wait longer each time: 15s, 30s, 45s ... capped at 2 minutes.
    const waitMs = Math.min(120000, 15000 * (attempt + 1));
    note(`upstream refused ${ceiling} max_tokens (402) — attempt ${attempt + 1}/10, waiting ${Math.round(waitMs / 1000)}s`);
    await new Promise((r2) => setTimeout(r2, waitMs));
    // Only start halving once several same-budget retries have failed, and never
    // below the floor: a starved heavy run is worse than no run.
    if (attempt >= 5 && Math.floor(ceiling / 2) >= MIN_TOKENS) {
      const lowered = lowerCeiling(model);
      console.log(`      still refused after ${attempt + 1} tries; lowering to ${lowered}`);
    }
    return chatWithTools({ role, messages, tools, attempt: attempt + 1 });
  }
  if (r.error && CREDIT_LIMITED.test(r.error)) {
    note(`GAVE UP after 10 retries at ${currentCeiling(CONFIG.models[role] || CONFIG.models.solver)} max_tokens.\n` +
        `      This is the upstream refusing to reserve the budget, not your Dropstone balance.`
    );
  }
  // A stream that died after delivering thousands of reasoning tokens is not a
  // flaky connection — it is a turn that ran out of wall-clock while the model
  // was still thinking. Retrying it identically just spends the same budget to
  // reach the same ceiling. Measured: dropstone-heavy at max effort streams
  // ~15.6 tokens/s, so a killed turn retried twice cost 2701s and produced
  // nothing three times over. Report the wall instead of running into it again.
  const wasWorking = (r.reasoning?.length ?? 0) > 2000;
  if (r.error && TRANSIENT.test(r.error) && !r.toolCalls.length && wasWorking) {
    note(
      `stream died after ${r.reasoning.length} chars of reasoning and no output — ` +
        `the model was still thinking when the connection ended. Not retrying.\n` +
        `      There is a hard ~900s cap upstream that no client setting can raise: ` +
        `measured at 900.5s with no client timeout at all, and at 900.4s on ` +
        `server.dropstone.io which is not Cloudflare-fronted. The only lever on ` +
        `this side is to make the turn shorter — lower --max-tokens, or use a ` +
        `model that stops thinking sooner.`
    );
    return { ...r, error: `${r.error} (cut off mid-reasoning)` };
  }
  if (r.error && TRANSIENT.test(r.error) && !r.toolCalls.length && attempt < 2) {
    return chatWithTools({ role, messages, tools, attempt: attempt + 1 });
  }
  return attempt > 0 ? { ...r, retries: attempt } : r;
}

async function chatWithToolsOnce({ role = "solver", messages, tools }) {
  if (CONFIG.backend !== "api") return { text: "", toolCalls: [], error: "tool calling requires --provider=api" };

  const model = CONFIG.models[role] || CONFIG.models.solver;
  const effort = CONFIG.effort[role] || CONFIG.effort.solver;
  const controller = new AbortController();
  const abort = setTimeout(() => controller.abort(), CONFIG.cliTimeoutMs);

  let res;
  try {
    res = await fetch(`${CONFIG.baseUrl}/chat/completions`, {
      method: "POST",
      signal: controller.signal,
      headers: { Authorization: `Bearer ${CONFIG.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        model,
        stream: true,
        stream_options: { include_usage: true },
        max_tokens: currentCeiling(model),
        messages,
        tools,
        tool_choice: "auto",
        ...(CONFIG.reasoning ? { reasoning: { enabled: true, effort } } : {}),
        ...(CONFIG.nativeThinking === null ? {} : { chat_template_kwargs: { thinking: CONFIG.nativeThinking } })
      })
    });
  } catch (e) {
    clearTimeout(abort);
    return { text: "", toolCalls: [], error: e.name === "AbortError" ? "timeout" : e.message };
  }

  if (!res.ok) {
    clearTimeout(abort);
    const body = (await res.text()).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
    return { text: "", toolCalls: [], error: `api ${res.status}: ${body.slice(0, 200)}` };
  }

  let text = "";
  let reasoning = "";
  let usage = null;
  // Keyed by index: a single tool call's arguments arrive across many deltas.
  const calls = new Map();
  let buffer = "";

  // Heartbeat — see apiComplete for why this is a timer rather than a per-chunk
  // check. This is the path the evolutionary loop takes, so it is the one that
  // has to answer "is dropstone-heavy thinking, or is the connection dead?"
  const streamStart = Date.now();
  let bytes = 0;
  let lastBytes = -1;
  let lastChunkAt = Date.now();

  const report = (label) => {
    const secs = ((Date.now() - streamStart) / 1000).toFixed(0);
    const idle = ((Date.now() - lastChunkAt) / 1000).toFixed(0);
    const state =
      bytes === lastBytes
        ? `SILENT for ${idle}s — no bytes arriving`
        : text.length
          ? "writing the program"
          : "thinking";
    lastBytes = bytes;
    note(
      `[stream ${secs}s] ${label} — ${state}: ` +
        `${reasoning.length} chars reasoning, ${text.length} chars content, ${bytes} bytes total`
    );
  };

  const heartbeat = setInterval(() => report("progress"), 30000);
  heartbeat.unref?.();

  try {
    for await (const chunk of res.body) {
      bytes += chunk.length;
      lastChunkAt = Date.now();
      buffer += Buffer.from(chunk).toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        const s = line.trim();
        if (!s.startsWith("data:")) continue;
        const payload = s.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        try {
          const j = JSON.parse(payload);
          const d = j?.choices?.[0]?.delta;
          if (typeof d?.content === "string") text += d.content;
          if (typeof d?.reasoning === "string") {
            reasoning += d.reasoning;
            think(d.reasoning);
          }
          if (typeof d?.reasoning_content === "string") {
            reasoning += d.reasoning_content;
            think(d.reasoning_content);
          }
          for (const tc of d?.tool_calls ?? []) {
            const i = tc.index ?? 0;
            if (!calls.has(i)) calls.set(i, { id: "", name: "", arguments: "" });
            const cur = calls.get(i);
            if (tc.id) cur.id = tc.id;
            if (tc.function?.name) cur.name = tc.function.name;
            if (tc.function?.arguments) cur.arguments += tc.function.arguments;
          }
          if (j?.usage) usage = j.usage;
        } catch {
          /* partial or keepalive */
        }
      }
    }
  } catch (e) {
    clearInterval(heartbeat);
    flushThoughts();
    report("STREAM BROKE");
    clearTimeout(abort);
    // Learn from the failure, not just the success.
    //
    // Recording throughput only on completed turns samples exactly the fast
    // ones and never the slow ones, so the ceiling is fitted to the best case
    // and keeps re-authorising budgets that cannot land. That mistake set 32,000
    // tokens from a 58 tok/s turn, then a 20 tok/s turn died at 71,636 chars —
    // well under the cap, killed by the clock instead. A dead stream carries no
    // usage block, so estimate from characters; ~4 chars/token is close enough
    // to keep the next budget honest.
    recordThroughput(model, (reasoning.length + text.length) / 4, Date.now() - streamStart);
    return { text, reasoning, toolCalls: [...calls.values()], usage, error: e.name === "AbortError" ? "timeout" : e.message };
  }
  clearInterval(heartbeat);
  flushThoughts();
  report("done");
  clearTimeout(abort);
  // Feed the completed turn back into the budget. A turn that finished tells us
  // the rate this model actually sustains, which is what decides how much the
  // next request can safely ask for inside the 900s window.
  recordThroughput(model, usage?.completion_tokens, Date.now() - streamStart);
  return { text, reasoning, toolCalls: [...calls.values()], usage, error: "" };
}

/**
 * Raw completion, for callers that build their own prompts (the evolutionary
 * loop in evolve.mjs). `role` picks which configured model/effort to use.
 * Returns { text, error } and never throws.
 */
export async function complete({ role = "solver", sys, user }) {
  if (CONFIG.backend === "mock") return { text: "", error: "mock backend has no raw completion" };
  const m = CONFIG.models[role] || CONFIG.models.solver;
  const e = CONFIG.effort[role] || CONFIG.effort.solver;
  return CONFIG.backend === "api"
    ? apiComplete(m, e, sys, user)
    : cliComplete(m, e, `${sys}\n\n${user}`);
}

export async function solve(task, lessons) {
  if (CONFIG.backend === "mock") return mockSolve(task, lessons);
  const { sys, user } = solveMessages(task, lessons);
  const m = CONFIG.models.solver;
  const e = CONFIG.effort.solver;
  const r =
    CONFIG.backend === "api"
      ? await apiComplete(m, e, sys, user)
      : await cliComplete(m, e, `${sys}\n\n${user}`);
  return extractCode(r.text || "");
}

export async function distill(task, code, failures) {
  if (CONFIG.backend === "mock") return mockDistill(task);
  const { sys, user } = distillMessages(task, code, failures);
  const m = CONFIG.models.distiller;
  const e = CONFIG.effort.distiller;
  const r =
    CONFIG.backend === "api"
      ? await apiComplete(m, e, sys, user)
      : await cliComplete(m, e, `${sys}\n\n${user}`);
  return extractJsonArray(r.text || "");
}
