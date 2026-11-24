// Central config. Everything is env/flag-overridable so the same harness runs
// against the authenticated Dropstone CLI, the hosted HTTP API, or the offline
// mock, without code changes.

import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

function arg(name, fallback) {
  // Last occurrence wins so an npm preset can be overridden on the command line.
  const hits = process.argv.filter((a) => a.startsWith(`--${name}=`));
  return hits.length ? hits[hits.length - 1].slice(name.length + 3) : fallback;
}

// provider selects the backend:
//   mock -> fully offline (positive/negative control for the harness itself)
//   real -> the authenticated `dropstone run` CLI (no API key needed)  [default real path]
//   api  -> hosted OpenAI-compatible HTTP endpoint (needs DROPSTONE_API_KEY)
const provider = arg("provider", process.env.LAB_PROVIDER || "mock");
const backend = provider === "mock" ? "mock" : provider === "api" ? "api" : "cli";

export const CONFIG = {
  provider,
  backend,

  // --- CLI backend (preferred): the already-logged-in dropstone.exe ---
  dropstoneBin:
    process.env.DROPSTONE_BIN || join(homedir(), ".dropstone", "bin", "dropstone.exe"),
  // Run the agent in a neutral throwaway dir so it does not pick up some repo's
  // AGENTS.md / project context and pollute the experiment.
  neutralDir: join(tmpdir(), "sll-runspace"),
  cliTimeoutMs: Number(process.env.LAB_CLI_TIMEOUT || "180000"),

  // --- API backend (optional) ---
  baseUrl: process.env.DROPSTONE_BASE_URL || "https://api.dropstone.io/api/v1",
  apiKey: process.env.DROPSTONE_API_KEY || "",

  // Role -> model. The branded tiers, mapped to the cascade:
  //   solver    = the student doing the task   (pro)
  //   distiller = the professor writing lessons (heavy)
  models: {
    solver: arg("solver", process.env.LAB_SOLVER || "dropstone-pro"),
    distiller: arg("distiller", process.env.LAB_DISTILLER || "dropstone-heavy")
  },

  // Reasoning effort passed to the CLI via --variant (low|medium|high|max).
  //
  // The distiller is NOT pinned to "high" any more. On the API path, high/max
  // requests extended reasoning, and on an open-ended prompt that reasons past
  // any sane timeout without emitting text — so every distillation silently
  // failed and the store stayed empty while the search reported "memory ON".
  // A run that quietly loses its memory looks exactly like a run whose memory
  // does not help, which is the one confusion this whole experiment must avoid.
  effort: {
    solver: arg("effort", process.env.LAB_EFFORT || "medium"),
    distiller: arg("distiller-effort", process.env.LAB_DISTILLER_EFFORT || "medium")
  },

  // How many lessons to retrieve into context before a task (the "select" step).
  k: Number(arg("k", process.env.LAB_K || "6")),

  // Per-solution execution timeout in the sandbox (guards infinite loops).
  graderTimeoutMs: Number(process.env.LAB_GRADER_TIMEOUT || "5000"),

  // Experiment controls.
  limit: Number(arg("limit", "0")), // cap train tasks (0 = all); for quick smokes
  doTransfer: arg("transfer", "1") !== "0",
  conditions: arg("conditions", "both"), // both | treatment | control
  bench: arg("bench", "convention"), // convention | independent
  store: arg("store", "lexical"), // lexical (in-memory) | pgvector (real Postgres+pgvector)

  // `dropstone run` drives the full agent, so a model that decides to peek at
  // the directory triggers a permission prompt that a non-interactive run
  // auto-rejects — the call then returns empty after burning the full timeout.
  // Opt-in because it lets the agent actually execute commands; only sensible
  // because the CLI backend runs in a throwaway temp dir (neutralDir).
  // The API backend needs none of this: it is a plain completion, no agent.
  skipPermissions: process.argv.includes("--skip-permissions"),

  // Extended reasoning, opt-in. It was previously inferred from effort, which
  // silently switched it on for the distiller and made every distillation time
  // out. Worth having as a real choice: with an experiment log in the prompt
  // there is now something substantive to reason OVER, which was not true when
  // the prompt was just a problem statement.
  reasoning: process.argv.includes("--reasoning"),

  // DeepSeek's native thinking, controlled separately from `reasoning` (see
  // chat.dropstone.io/lib/dropstone-client.ts). null = don't send the field at
  // all and let the upstream default stand; true/false = force it.
  //   --thinking=off  turns native thinking off (faster, no hidden deliberation)
  //   --thinking=on   turns it on explicitly
  // Output token ceiling. Must cover REASONING PLUS the program for models that
  // think at length: dropstone-heavy hit exactly 16000 and emitted zero
  // characters of code, because the whole allowance went on reasoning it never
  // got to use. That was a budget I set too low, not a broken model.
  //
  // But bigger is not safer either. A single request is cut at ~900s upstream,
  // so a budget the model cannot spend inside that window is worse than a small
  // one: at 64000 it reasons for 900s and the turn is lost whole, where at
  // 32000 it stops thinking around 550s and still writes a program. This is the
  // same ceiling dropstone-cli pins every request to (OUTPUT_TOKEN_MAX in
  // provider/transform.ts), and for the same reason — reach long horizons with
  // many short turns, not one long one. provider.mjs narrows this further from
  // measured throughput.
  maxTokens: Number(arg("max-tokens", process.env.LAB_MAX_TOKENS || "32000")),

  // Where the run trace lives, so the provider can append retry activity to the
  // same file the runner writes. Set by evolve.mjs at startup.
  tracePath: null,

  // Where the model's verbatim reasoning is streamed, so it can be tailed in a
  // separate window without drowning the main trace.
  reasoningPath: null,

  // Submit work as a server-side job instead of holding a streaming request.
  //
  // A single HTTP request to the API dies at 900s — measured at 899.2s and
  // 898.5s by an endpoint streaming keepalives with no model involved, on two
  // hosts, one not Cloudflare-fronted. No client setting raises it; a probe
  // with no timeout at all still died at 900.5s.
  //
  // Outbound calls FROM the server are not capped, so POST /jobs hands the work
  // to the server, returns an id immediately, and the generation runs with
  // nobody on the wire. dropstone-heavy reasons at 18-58 tok/s and needs ~42k
  // output tokens for this task, which cannot fit in 900s but is unbounded as a
  // job. We poll for progress, and the reasoning is readable while it runs.
  jobs: process.argv.includes("--jobs"),
  jobPollMs: Number(arg("job-poll", "10000")),

  nativeThinking: (() => {
    const v = arg("thinking", null);
    if (v === null) return null;
    return v === "on" || v === "true" || v === "1";
  })()
};

export function preflight() {
  if (CONFIG.backend === "api" && !CONFIG.apiKey) {
    console.error(
      "\n[config] --provider=api needs DROPSTONE_API_KEY. Use --provider=real to drive the\n" +
        "         already-authenticated dropstone CLI instead (no key required).\n"
    );
    process.exit(2);
  }
}
