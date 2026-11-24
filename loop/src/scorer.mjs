// Spawn wrapper around score-run.mjs. Same shape as grader.mjs, but returns a
// continuous score instead of a verdict — that number is the only thing the
// search climbs.

import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const RUNNER = join(here, "score-run.mjs");

function runChild(args, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--max-old-space-size=2048", RUNNER, ...args], {
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    let done = false;
    const finish = (extra) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ stdout, stderr, ...extra });
    };
    const timer = setTimeout(() => {
      if (done) return;
      try { child.kill("SIGKILL"); } catch {}
      finish({ error: "timeout" });
    }, timeoutMs);
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("close", () => finish({}));
    child.on("error", (e) => finish({ error: e.message }));
  });
}

/** Run one candidate program against a scored problem. Never throws. */
export async function score(problem, code) {
  if (!code || !code.trim()) return { valid: false, score: 0, reason: "empty_code" };

  // Syntax-check before spending 300 seconds finding out it does not parse.
  //
  // A malformed program used to be discovered only by the sandbox, after the
  // process spawn and module load — and the failure came back as
  // "import:Unexpected identifier", which reads like a runtime problem rather
  // than "line 42 is missing a brace". Parsing first is instant and produces a
  // message the model can act on directly.
  try {
    // eslint-disable-next-line no-new-func
    new Function(`return (async () => { ${code.replace(/\bexport\s+default\b/, "return ")} })`);
  } catch (e) {
    return {
      valid: false,
      score: 0,
      reason: `syntax error: ${e.message}`,
      hint:
        `Your program does not parse, so it was never run. Fix the syntax and resubmit — ` +
        `this costs you a round for a defect a careful re-read would have caught. ` +
        `Check brace and parenthesis balance, and that every template literal and string is closed.`
    };
  }

  const dir = mkdtempSync(join(tmpdir(), "sll-score-"));
  const solPath = join(dir, "candidate.mjs");
  writeFileSync(solPath, code, "utf8");

  // Give the child a little slack over the problem's own budget so a candidate
  // that manages its time correctly is not killed for the harness's rounding.
  const res = await runChild([solPath, problem.id], (problem.runTimeoutMs || 30000) + 5000);
  try { rmSync(dir, { recursive: true, force: true }); } catch {}

  if (res.error === "timeout") {
    // A bare "timeout" is not actionable, and it shows: three consecutive
    // scratchpad rounds each timed out because the feedback never said by how
    // much, or what to do about it. Give the limit and the fix.
    const budget = Math.round((problem.runTimeoutMs || 30000) / 1000);
    return {
      valid: false,
      score: 0,
      reason: `ran past the ${budget}s limit and was killed`,
      hint:
        `Your program never returned. It must finish well inside ${budget}s.\n` +
        `Fix it structurally, not by trimming a constant:\n` +
        `  1. Record \`const t0 = Date.now()\` at the top.\n` +
        `  2. Track the best valid configuration found so far in a variable.\n` +
        `  3. Check \`Date.now() - t0 > ${Math.max(5, Math.round(budget * 0.4)) * 1000}\` inside EVERY loop — ` +
        `including inner loops — and return the best-so-far the moment it trips.\n` +
        `A smaller number of iterations that returns beats a thorough search that is killed: ` +
        `a killed run scores ZERO no matter how good its answer was.`
    };
  }

  try {
    const parsed = JSON.parse(res.stdout || "{}");
    if (typeof parsed.score !== "number" || !Number.isFinite(parsed.score))
      return { valid: false, score: 0, reason: parsed.reason || "no_score" };
    return parsed;
  } catch {
    const detail = (res.stderr || res.stdout || "").trim().slice(0, 300);
    return { valid: false, score: 0, reason: "runner_parse:" + (detail || "no output") };
  }
}
