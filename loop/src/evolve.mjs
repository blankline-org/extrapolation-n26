// The evolutionary loop: reasoning + memory + search + a verifier.
//
// runner.mjs asks "can memory teach a convention?" and answers it with a
// pass/fail stream. This asks a different question:
//
//     can the same frozen model, searching under an exact verifier and
//     remembering which tactics moved the number, find something nobody has
//     found before?
//
// The difference from runner.mjs is not the model, it is the shape of the loop:
// a population instead of one shot, a continuous score instead of a verdict,
// and thousands of evaluations against one fixed objective instead of one
// attempt per task.
//
// Memory here does NOT store solutions. It stores tactics: "when the score
// plateaus, do X". Solutions do not transfer between problems; procedure does.
// That distinction is the entire thesis (documents/13-THE-FORMULA).
//
//   node src/evolve.mjs --problem=circle-packing-26 --evals=200 --workers=4

import { writeFileSync, mkdirSync, appendFileSync, existsSync, readFileSync, renameSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG, preflight } from "./config.mjs";
import { getProblem } from "./problems.mjs";
import { complete, extractCode, chatWithTools, markThinking } from "./provider.mjs";
import { extractEdits, applyEdits, describeFailures } from "./edits.mjs";
import { score as scoreCandidate } from "./scorer.mjs";
import { LessonStore } from "./lesson-store.mjs";
import { Archive, codeTags, archiveBlock, assignments, assignmentBlock } from "./archive.mjs";
import { MapElites } from "./map-elites.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const resultsDir = join(here, "..", "results");

// Last occurrence wins, so a preset can be overridden on the command line.
// `npm run evolve:1` expands to `... --evals=20 --evals=1`; taking the first
// match silently ran 20 evaluations when 1 was asked for.
const arg = (name, fallback) => {
  const hits = process.argv.filter((a) => a.startsWith(`--${name}=`));
  return hits.length ? hits[hits.length - 1].slice(name.length + 3) : fallback;
};
const num = (name, fallback) => Number(arg(name, fallback));

const OPTS = {
  problemId: arg("problem", "circle-packing-26"),
  evals: num("evals", 200),
  // Serial by default, and it should stay that way.
  //
  // Concurrent workers all read the archive as it was when they launched, so a
  // batch of N is N blind guesses that learn nothing from each other. Measured
  // with 6 workers: all six finished within 55 seconds, every one having seen
  // an empty log, and five of them still wrote "the log shows previous
  // attempts failed due to..." citing failures that never happened. Parallelism
  // does not merely dilute the learning signal, it manufactures a fake one.
  workers: num("workers", 1),
  // Keep the best POP programs. Small enough that a parent is usually good,
  // large enough that the search does not collapse onto one lineage.
  pop: num("pop", 12),
  // Fraction of proposals that ignore the population and start fresh. Without
  // this the search converges early and every candidate is a tweak of one idea.
  exploreRate: Number(arg("explore", "0.2")),
  k: num("k", 4),
  // Scratchpad rounds: after a candidate runs, hand its own execution result
  // back and let it fix the program before the attempt is closed.
  //
  // Without this the model never executes what it writes, and it shows. Eval 1
  // of the serial run shipped an inverted conditional (`if (ok) revert` —
  // undoing the radius growth precisely when growth succeeded), two circles at
  // the identical centre, and a circle the model itself commented as
  // "placeholder, need 26". Every one of those dies on the first execution.
  // They cost a full 24-second evaluation instead.
  refine: num("refine", 2),
  // Resume a thought that ran out of wall-clock, in a fresh request.
  //
  // A single HTTP request is cut at 900s and no client setting raises it:
  // measured 899.2s and 898.5s by an endpoint that streams nothing but
  // keepalives, on two hosts, with no model involved. Railway states the same
  // number and calls it a platform maximum. So the request is simply the wrong
  // unit for a model that thinks for forty minutes.
  //
  // The limit is per request, not per thought. dropstone-heavy produced 71,636
  // characters of reasoning and was severed mid-equation, having just derived
  // why the current program plateaus. Handing that reasoning back in a NEW
  // request lets it carry on from where it stopped instead of starting over,
  // which makes the effective thinking budget continuations x 900s.
  //
  // Bounded because each continuation resends the transcript: the context, and
  // therefore the input cost, grows every time.
  continues: num("continue", 3),
  // Serial attempts before the worker pool opens, so the parallel candidates
  // have a non-empty log to read. Skipped entirely when the archive is
  // inherited from a previous run — there is already evidence to work from.
  warmup: num("warmup", 3),
  // Agents per generation. 1 keeps the strict serial behaviour; >1 runs that
  // many concurrently with distinct assignments and syncs the log between
  // generations.
  agents: num("agents", 1),
  // Model-driven tool loop, opt-in and currently NOT recommended.
  //
  // The design is sound and was verified in isolation (scripts/probe-toolloop),
  // but this route drops tool-enabled streams: three consecutive attempts all
  // failed with `terminated` at ~135s, while non-tool calls on the same prompt
  // complete reliably at 137-300s. The likely cause is the idle gap between
  // streaming prose and emitting the tool call.
  //
  // The scratchpad path achieves the same thing — the model sees its execution
  // result and revises — over plain completions that work. Prefer it until the
  // transport is fixed.
  tools: process.argv.includes("--tools"),
  // Stretch target. Defaults to the published record; raise it to stop the
  // search satisficing once it is close to a number it has been told is the
  // bar. Purely a goal — it never changes how anything is scored, and the real
  // records are still shown so the model knows what has actually been achieved.
  target: Number(arg("target", "0")) || null,
  // Isolation suffix for every artefact this run writes.
  //
  // Two runs on the same problem both hold the archive in memory and rewrite
  // the whole file on each record, so the last writer wins and the other run's
  // work vanishes — that is how a restored 2.6167 was silently erased twice.
  // With a suffix, a second run reads the same starting knowledge but writes to
  // its own archive, seed, trace and tactic store, and cannot clobber anything.
  suffix: arg("suffix", "")
};

/** Artefact path, isolated when --suffix is set. */
const artefact = (base, ext) => (OPTS.suffix ? `${base}.${OPTS.suffix}${ext}` : `${base}${ext}`);

const log = (...a) => console.log(...a);
const fmt = (x) => (typeof x === "number" ? x.toFixed(9) : String(x));

// Live trace. The console shows the score stream; this file shows the actual
// work — what the model was asked, what it thought, what it wrote, and what the
// verifier made of it. Truncated per field so one runaway candidate cannot bury
// the run, and appended so `tail -f` works while the search is going.
const TRACE = join(resultsDir, artefact("evolve-live", ".log"));

// The model's actual thinking, verbatim, in its own file.
//
// The main trace reports reasoning as a character count, which answers "is it
// alive?" but not "what is it working on?". Streaming the text itself to a
// separate file keeps the trace readable while making the reasoning tailable in
// another window. Suffixed like every other artefact so concurrent runs cannot
// interleave into one unreadable file.
const REASONING = join(resultsDir, artefact("reasoning-live", ".log"));
const clip = (s, n) => {
  const t = String(s ?? "").trim();
  return t.length > n ? t.slice(0, n) + `\n… [+${t.length - n} chars]` : t;
};
function trace(block) {
  try {
    appendFileSync(TRACE, block + "\n", "utf8");
  } catch {
    /* tracing must never take the run down */
  }
}
/** The prose the model wrote before its code block — its stated reasoning. */
function extractAnalysis(text) {
  const t = String(text || "");
  const fence = t.indexOf("```");
  const head = (fence === -1 ? t : t.slice(0, fence)).trim();
  return head.replace(/^ANALYSIS:?\s*/i, "").trim();
}

function traceEval({ n, kind, parentScore, tactics, usage, reasoning, analysis, code, verdict, best, providerError }) {
  const head =
    `\n${"─".repeat(72)}\n` +
    `EVAL ${n}  ${kind}` +
    (parentScore != null ? `  parent=${fmt(parentScore)}` : "") +
    `  best=${fmt(best)}  ${new Date().toISOString()}\n` +
    (usage
      ? `tokens  in=${usage.input ?? usage.prompt_tokens ?? "?"} out=${usage.output ?? usage.completion_tokens ?? "?"}` +
        `${usage.reasoning ? ` reasoning=${usage.reasoning}` : ""}\n`
      : "");
  const tac = tactics.length
    ? `\nTACTICS RECALLED (${tactics.length})\n` + tactics.map((t, i) => `  ${i + 1}. ${t.strategy}`).join("\n") + "\n"
    : `\nTACTICS RECALLED: none (store is cold)\n`;
  // Two sources of thinking: the provider's reasoning channel (only present
  // with --reasoning) and the visible ANALYSIS the model writes before its code
  // block. The visible one is the useful one — it is what the model actually
  // committed to, and it is what a human reading this log needs to see.
  const think =
    (analysis ? `\nANALYSIS\n${clip(analysis, 1500)}\n` : "") +
    (reasoning ? `\nREASONING (hidden channel)\n${clip(reasoning, 800)}\n` : "");
  const wrote = `\nCODE\n${clip(code, 2500)}\n`;
  const got = verdict.valid
    ? `\nVERDICT  valid  score=${fmt(verdict.score)}  (${verdict.runMs ?? "?"}ms)\n`
    : `\nVERDICT  INVALID  ${verdict.reason}\n`;
  // A provider-level failure (timeout, auto-rejected tool call, auth) looks
  // identical to a bad candidate downstream — both arrive as empty code. Keep
  // them distinguishable or a broken pipe reads as a model that cannot solve.
  const failed = providerError ? `\nPROVIDER ERROR  ${clip(providerError, 400)}\n` : "";
  trace(head + failed + tac + think + wrote + got);
}

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

// The no-tools line is load-bearing, not boilerplate. `dropstone run` drives the
// full agent: without it the model reaches for bash to inspect the directory,
// the harness auto-rejects the permission request, and the call returns empty
// after ~90s of burnt budget. Every eval must be a single text turn.
const SYS = (problem) =>
  "You are an optimisation researcher writing JavaScript to push a numerical record.\n\n" +
  // Exactly one tool is permitted, and saying so precisely matters: a blanket
  // "do not use any tools" here left the model refusing to call run_candidate
  // at all, and the attempt closed with nothing ever executed.
  // Describe the tool ONLY when one is actually attached. With --tools off (the
  // default, because this route drops tool-enabled streams) the model was still
  // being instructed to call test_my_code() — a tool that was never provided.
  (OPTS.tools
    ? "You have ONE tool: test_my_code(). Write your program as a normal ```js block in your " +
      "message, then CALL test_my_code() to run it. Do NOT put the code in the tool arguments — " +
      "the tool reads the block you just wrote. It returns the score, any constraint violation, " +
      "and diagnostics about what your code actually produced.\n" +
      "ALWAYS test before you finish. You may revise and call it again as often as you need: " +
      "write a new ```js block, call test_my_code() again, read the result, repeat.\n" +
      "You have no other tools: no shell, no file access, no network. Everything else you need is " +
      "below.\n\n"
    : "You have no tools: no shell, no file access, no network. Everything you need is below.\n" +
      "Your program WILL be executed against the real verifier and the result — its score, any " +
      "constraint violation, and diagnostics about what your code actually produced — will be " +
      "sent back to you so you can revise it. So write your best attempt now; you will get to " +
      "see how it did and fix it.\n\n") +
  // NOTE: the ternary above closes here. What follows is unconditional.
  //
  // Reading is free; a wasted evaluation is not.
  //
  // The prompt below carries every attempt made on this problem, the reasoning
  // behind the best ones and the failures, other programs in the population,
  // and tactics carried over from other problems. None of that helps if the
  // model skims it and writes what it was going to write anyway.
  "READ EVERYTHING BELOW BEFORE YOU WRITE ANYTHING. Take as long as you need — reading costs " +
  "nothing, a wasted attempt costs minutes.\n" +
  "It contains the complete record of this problem: every attempt, what was tried, what failed " +
  "and why, and the reasoning behind both the successes and the failures. It also carries " +
  "tactics learned while solving OTHER problems.\n" +
  "Before committing, check your intended approach AGAINST that record. If the log already " +
  "shows your idea was tried and failed, you have just saved an evaluation — pick something " +
  "else. If it shows your idea worked but was not pushed to its limit, push it.\n\n" +
  // Reason in the OPEN, not in a hidden channel. Asking for code-only and then
  // asking the model to think through an experiment log is a contradiction: it
  // pushed all the analysis into the provider's reasoning channel, which on
  // this route never terminates — measured at 27,459 characters of reasoning
  // and zero code after 15 minutes. Visible analysis returns, is bounded by
  // max_tokens, and can be read in the trace.
  "You are both the strategist and the implementer: decide what to do from the evidence, " +
  "then write the program that does it. Think hard — you have a large budget and there is " +
  "no reward for being brief.\n\n" +
  "Structure every reply as exactly two parts.\n\n" +
  "  ANALYSIS, in this order — write this, then CALL run_candidate to test what you wrote:\n" +
  "    DIAGNOSIS: where the remaining gap actually is, physically.\n" +
  "    TECHNIQUE: the one technique you are committing to, and why the log supports it.\n" +
  "    PLAN: how you will initialise, how you will update, how you will keep the answer valid.\n" +
  "    AVOID: the specific failure in the log you are engineering around.\n" +
  "    SELF-CHECK: after writing the code below, re-read it line by line and answer, in " +
  "writing: Is this actually right? Trace one iteration of your main loop by hand — does the " +
  "value you are trying to maximise actually increase? Does every branch do what its condition " +
  "says? Have you left any placeholder, duplicate, or unreplaced constant? Where will this " +
  "break first? If you find a defect, FIX IT BEFORE YOU REPLY — do not describe a defect and " +
  "submit it anyway.\n" +
  // NOT "and nothing after it". That phrasing forbade the tool call itself —
  // measured, two turns in a row wrote a complete program and never called
  // test_my_code, because a tool call is something after the block.
  "  Then a single fenced ```js block exporting a default function.\n" +
  "  Then CALL test_my_code() to run it. Do not end your turn without calling it.\n\n" +
  "The program must implement the plan you just committed to. If your code drifts from your " +
  "own analysis, the analysis was wasted and the log will record another undiagnosed result.\n\n" +
  // Every one of these was an observed failure, not a hypothetical.
  "Learned failure modes on this harness — check your code against all four before replying:\n" +
  "  - An inverted condition: an action undone exactly when it should have been kept.\n" +
  "  - A placeholder or duplicate value left in the final answer.\n" +
  "  - A loop whose body cannot change the quantity it is supposed to improve.\n" +
  "  - A repair step so aggressive it collapses a good answer (shrinking every element " +
  "against already-shrunk neighbours cascades to the floor).\n\n" +
  `PROBLEM\n${problem.brief}\n\n` +
  "The function signature is `export default function solve(params) { ... }` and it returns the answer directly. " +
  "It is run in a plain Node process with no dependencies available.";

// Where this attempt sits in the budget, and what it is allowed to do about it.
//
// Without this every attempt behaves identically: the first and the last both
// hedge, when the first should be exploring cheaply and the last should be
// squeezing the incumbent. Telling it the scratchpad exists matters too — a
// model that knows its program will be run and handed back reasons differently
// from one that believes it gets a single shot.
function budgetBlock(index, total, refine) {
  const remaining = total - index - 1;
  const phase =
    index === 0
      ? "This is the FIRST attempt. Establish a solid baseline you can build on rather than gambling."
      : remaining === 0
        ? "This is the LAST attempt. Do not experiment — take the best known configuration and squeeze it."
        : index / total < 0.4
          ? "Early in the budget. Exploring a genuinely different technique is worth more than a small refinement."
          : "Late in the budget. Prefer refining what already works over starting a new direction.";
  return (
    `\n\nBUDGET: attempt ${index + 1} of ${total}. ${remaining} remaining after this one.\n${phase}` +
    (refine > 0
      ? `\n\nYOU HAVE A SCRATCHPAD. Your program will be executed against the real verifier and the ` +
        `result — the score, or the exact failure — handed back to you. You get up to ${refine} ` +
        `revision${refine === 1 ? "" : "s"} before this attempt is closed. So it is safe to attempt ` +
        `something ambitious: a first draft that fails costs you a revision, not the attempt. ` +
        `Use the SELF-CHECK first anyway — a defect you catch by reading costs nothing at all.`
      : "")
  );
}

// Provided knowledge about this specific problem — a separate channel from the
// tactic store on purpose.
//
// Tactics are EARNED: distilled from our own runs, shared across problems, and
// the thing the transfer experiment measures. Skills are GIVEN: published facts
// about how others solved this exact problem. Mixing them would make the
// transfer result meaningless, because a gain could come from knowledge we
// injected rather than procedure the loop learned. The distiller is told to
// ignore anything traceable to this block.
function skillsBlock(problem) {
  const skills = problem.skills || [];
  if (!skills.length) return "";
  const L = [
    `\n\nWHAT IS ALREADY KNOWN ABOUT THIS PROBLEM (reference material, given to you — not discovered here):`
  ];
  for (const s of skills) {
    L.push(`\n  [${s.source}]`);
    L.push(`  ${s.lesson}`);
  }
  L.push(
    `\nThis is published knowledge about how others reached the frontier. Use it — but note that ` +
      `following it exactly only reproduces what has already been done. The record was last beaten ` +
      `by someone who found a structurally DIFFERENT arrangement, not by tuning the known one.`
  );
  return L.join("\n");
}

function tacticsBlock(tactics) {
  if (!tactics.length) return "";
  return (
    "\n\nTACTICS that moved the number on earlier runs of this and related problems. " +
    "Treat them as hints from experience, not instructions — ignore any that do not fit:\n" +
    tactics.map((t, i) => `${i + 1}. ${t.situation ? `[${t.situation}] ` : ""}${t.strategy}`).join("\n")
  );
}

// One agent, full context. It sees the whole experiment log and writes the
// program itself: a coder handed only a directive is implementing blind, cannot
// tell whether the plan actually fits the evidence, and has no basis for the
// judgement calls that come up while writing the optimiser.
function proposeUser(problem, best, tactics, archive, index, total, refine, assignment, bestSolution) {
  // A propose was told the best SCORE and never given the configuration that
  // achieved it, so it had to rediscover a comparable layout from nothing while
  // being measured against one. The model diagnosed this itself, mid-run:
  //
  //   "the best-so-far configurations found by earlier attempts aren't directly
  //    available to me... So I need to find good packings myself."
  //
  // seedBlock existed and was wired only into mutate, even though its own
  // comment calls it "what makes the search ratchet".
  //
  // And then taken away again, deliberately.
  //
  // Offering it "optionally" did not work. The largest jump this project has
  // produced (+0.008075) came from a propose that had NO coordinates and
  // therefore invented an arrangement of its own. Handed the incumbent and told
  // to beat it, the safe move is to polish it — and that is exactly what
  // happened: a round returned the seed unchanged, +1.7e-10, below the
  // verifier's resolution. "You may ignore this" is weak instruction against a
  // known-good answer sitting in the prompt.
  //
  // So the seed stays on MUTATE, whose job is to improve a configuration, and
  // stays off PROPOSE, whose job is to be unanchored. The two branches exist to
  // do different things and should not be given the same inputs. The model's
  // complaint that it "had to find good packings itself" was accurate — that is
  // the assignment.
  const seed = "";

  return (
    `Write an attempt.\n\n` +
    `Best known value for this problem: ${fmt(problem.best)} (${Object.entries(problem.records).map(([k, v]) => `${k} ${fmt(v)}`).join(", ")}).\n` +
    (best ? `Best score reached so far: ${fmt(best)}.\n` : "") +
    `Aim to beat it. A strong optimiser inside the function matters far more than a clever initial layout.` +
    seed +
    archiveBlock(archive, { target: problem.best }) +
    budgetBlock(index, total, refine) +
    assignmentBlock(assignment) +
    skillsBlock(problem) +
    tacticsBlock(tactics)
  );
}

// The seed block is what makes the search ratchet. Handing over the parent's
// CODE alone does not preserve its result, because the program re-runs its own
// optimiser from fresh random state every time — measured, a 2.5556 parent
// produced children at 0.92 / 1.14 / 2.17 on reseeding luck alone. Handing over
// the best SOLUTION lets a candidate start where the last one finished, so the
// worst case is "no worse" instead of "anywhere".
function seedBlock(problem, solution) {
  if (!solution) return "";

  // Hand over the seed ALREADY ANALYSED, not as 26 raw triples.
  //
  // The harness computes exactly this for every candidate run and then threw it
  // away for the seed, so the model re-derived it by eye on every attempt —
  // visible in the logs as "the largest circles are ~0.133, small ones ~0.059 at
  // the edges". That is work it should not have to repeat, and doing it by
  // inspection is where it gets the picture wrong.
  let analysis = "";
  try {
    const v = problem.verify(solution);
    const d = v?.diagnostics;
    if (d) {
      const n = problem.params?.n ?? solution.length;
      const loose = d.looseCircles;
      analysis =
        `\n\nWHAT THIS PACKING LOOKS LIKE (computed, not eyeballed):\n` +
        `  radii range ${d.radiusMin.toFixed(6)} to ${d.radiusMax.toFixed(6)}, mean ${d.radiusMean.toFixed(6)}\n` +
        `  ${d.distinctRadii} distinct radius values across ${n} circles\n` +
        `  ${d.touchingWall} circles touch a wall\n` +
        `  ${loose} of ${n} circles touch NOTHING — they have slack and could grow\n` +
        (d.minPairGap != null ? `  tightest gap between any two circles: ${d.minPairGap.toExponential(2)}\n` : "") +
        (loose > 0
          ? `\nThose ${loose} loose circles are the concrete opportunity: each one has room around it. ` +
            `Growing them costs nothing unless it forces a neighbour to shrink by more.`
          : `\nEvery circle is touching something, so no radius can grow without moving centres first. ` +
            `Gains here require rearrangement, not expansion.`);
    }
  } catch {
    /* a seed we cannot analyse is still worth handing over raw */
  }

  return (
    `\n\nBEST CONFIGURATION FOUND SO FAR — start from this and refine it. ` +
    `Hard-code it as your initial state; do not begin from random positions:\n` +
    "```json\n" +
    JSON.stringify(solution.map((row) => (Array.isArray(row) ? row.map((v) => Number(v.toFixed(12))) : row))) +
    "\n```" +
    analysis
  );
}

// The scratchpad turn: the model's own program has been run, and this is what
// happened. This is the only point in the loop where it sees execution reality
// rather than its own expectations about the code it wrote.
// What the code actually produced, in the model's own terms. A verdict says
// something broke; this says what the program built, which is what debugging
// needs. "23 of 26 circles touch nothing" is a diagnosis; "circles 5 and 21
// overlap" is only a symptom.
function diagnosticsBlock(d, n) {
  if (!d) return ""
  const L = ["\nWHAT YOUR CODE ACTUALLY PRODUCED:"]
  L.push(`  radii: min ${d.radiusMin.toFixed(6)}, max ${d.radiusMax.toFixed(6)}, mean ${d.radiusMean.toFixed(6)}`)
  L.push(
    `  ${d.distinctRadii} distinct radius values out of ${n}` +
      (d.distinctRadii <= 2 ? "  <- nearly all identical: your optimiser is not varying them" : "")
  )
  L.push(`  ${d.touchingWall} circles touch a wall`)
  L.push(
    `  ${d.looseCircles} of ${n} circles touch NOTHING (free space around them)` +
      (d.looseCircles > n / 4 ? "  <- this is where your score is going; those circles can all grow" : "")
  )
  if (d.minPairGap != null)
    L.push(
      `  tightest gap between any two circles: ${d.minPairGap.toExponential(2)}` +
        (d.minPairGap > 1e-3 ? "  <- nothing is packed tight; the layout never converged" : "")
    )
  return L.join("\n") + "\n"
}

// The inner search, made visible.
//
// A final score cannot distinguish an optimiser that climbed for 300 seconds
// from one that peaked in 4 and idled for 296 — and those need opposite fixes
// (more time vs a schedule that does not collapse). This turns the candidate's
// own trace into that diagnosis.
function traceBlock(trace, budgetSec) {
  if (!Array.isArray(trace) || trace.length < 2) {
    return (
      `\n\nYOUR SEARCH TRAJECTORY: not reported. Return ` +
      `{ solution, trace: [[seconds, bestSoFar], ...] } next time — without it neither of us can ` +
      `tell whether your optimiser used its time budget or finished in the first few seconds.\n`
    );
  }
  const pts = trace
    .filter((p) => Array.isArray(p) && p.length >= 2 && Number.isFinite(p[0]) && Number.isFinite(p[1]))
    .sort((a, b) => a[0] - b[0]);
  if (pts.length < 2) return "";

  const first = pts[0];
  const last = pts[pts.length - 1];
  const bestAt = pts.reduce((acc, p) => (p[1] > acc[1] ? p : acc), pts[0]);
  const idleAfter = last[0] - bestAt[0];
  const usedFraction = bestAt[0] / Math.max(1, budgetSec);

  const L = [`\n\nYOUR SEARCH TRAJECTORY (${pts.length} checkpoints over ${last[0].toFixed(1)}s):`];
  // Show a readable sample rather than every checkpoint.
  const step = Math.max(1, Math.floor(pts.length / 8));
  for (let i = 0; i < pts.length; i += step) {
    L.push(`  ${pts[i][0].toFixed(1).padStart(7)}s   ${pts[i][1].toFixed(9)}`);
  }
  if (pts[pts.length - 1] !== pts[pts.length - 1 - ((pts.length - 1) % step)])
    L.push(`  ${last[0].toFixed(1).padStart(7)}s   ${last[1].toFixed(9)}`);

  L.push(`\n  best reached at ${bestAt[0].toFixed(1)}s of a ${budgetSec}s budget`);
  if (idleAfter > budgetSec * 0.5)
    L.push(
      `  ** ${idleAfter.toFixed(0)}s — ${((100 * idleAfter) / Math.max(1, last[0])).toFixed(0)}% of your run — produced NO improvement. ` +
        `Your schedule collapses early. Restart more aggressively, or widen the perturbations once it stalls. **`
    );
  else if (usedFraction > 0.9)
    L.push(`  ** still improving when time ran out — this schedule is worth more budget, not a rewrite. **`);
  if (last[1] - first[1] < 1e-6)
    L.push(`  ** the trace is flat: your optimiser never improved on its own starting point. **`);
  return L.join("\n") + "\n";
}

// How much of the previous round's thinking to hand back.
//
// A turn produced 94,435 characters of reasoning and it was all discarded the
// moment the turn ended, so each refine round re-derived from nothing — the
// model would rediscover the same facts about the objective instead of acting
// on the score it had just been given. The tail is the useful part: that is
// where it reached conclusions and committed to a plan, while the opening is
// mostly restating the problem.
//
// Bounded because the whole thing is roughly 24k tokens, which would crowd out
// the budget it needs to actually write the program.
const RECALL_CHARS = 12000;

function refineUser(problem, code, verdict, best, priorReasoning) {
  const outcome = verdict.valid
    ? `It RAN and scored ${fmt(verdict.score)} (best so far ${fmt(best)}, target ${fmt(problem.best)}).` +
      diagnosticsBlock(verdict.diagnostics, problem.params?.n ?? 0) +
      traceBlock(verdict.trace, Math.round((problem.runTimeoutMs || 300000) / 1000))
    : `It FAILED: ${verdict.reason}` +
      (verdict.hint ? `\n\nDIAGNOSIS: ${verdict.hint}` : "") +
      (verdict.sumIfValid
        ? `\nFor reference, the sum of radii WOULD have been ${fmt(verdict.sumIfValid)} had it been valid` +
          `${verdict.sumIfValid > best ? " — better than the current best, so this layout is worth repairing rather than replacing." : "."}`
        : "") +
      traceBlock(verdict.trace, Math.round((problem.runTimeoutMs || 300000) / 1000));
  const recall = priorReasoning
    ? `Your own reasoning that led to it, from where you settled on the approach:\n\n` +
      `"""\n${priorReasoning.slice(-RECALL_CHARS)}\n"""\n\n` +
      `You now know what that reasoning actually produced. Check it against the result: ` +
      `which of the assumptions you made above held, and which one is responsible for the ` +
      `score you got? Do not re-derive what you already worked out — build on it.\n\n`
    : "";

  return (
    `You wrote this program:\n\n\`\`\`js\n${code}\n\`\`\`\n\n` +
    `${recall}` +
    `${outcome}\n\n` +
    `Now fix it. Re-read your own code line by line against what actually happened, ` +
    `and look specifically for:\n` +
    `  - conditions that are inverted (an action undone exactly when it should be kept)\n` +
    `  - placeholder or duplicate values you left in and meant to replace\n` +
    `  - loops whose body cannot change the result they are supposed to improve\n` +
    `  - constraint checks that run before the values they are meant to constrain\n\n` +
    `Reply with a short ANALYSIS naming the specific defect you found, then ONE OR MORE ` +
    `SEARCH/REPLACE edits against the program above. Do NOT rewrite the whole program.\n\n` +
    `<<<<<<< SEARCH\n(exact lines to find, copied verbatim from the program)\n=======\n` +
    `(what they become)\n>>>>>>> REPLACE\n\n` +
    `The SEARCH text must match the program exactly and appear only once — include a few ` +
    `surrounding lines if a snippet would otherwise be ambiguous. Small, targeted edits are ` +
    `expected; a rewrite risks losing the parts that already work. If the change is genuinely ` +
    `structural and cannot be expressed as edits, reply with a complete \`\`\`js block instead.`
  );
}

// Other programs from the population, so the model has something to combine
// rather than only something to tweak. This is OpenEvolve's inspiration set:
// the top performers plus deliberately different ones.
function inspirationBlock(pop, parent) {
  const { top, diverse } = pop.inspirations();
  const shown = [...top, ...diverse].filter((m) => m !== parent && m.code);
  if (!shown.length) return "";
  const L = [`\n\nOTHER PROGRAMS IN THE POPULATION — steal from these, combine them, or beat them:`];
  for (const m of shown.slice(0, 4)) {
    L.push(`\n--- scores ${fmt(m.score)} ---`);
    // Bounded: five full programs would crowd out the log and the analysis.
    L.push("```js\n" + String(m.code).slice(0, 1800) + (m.code.length > 1800 ? "\n… [truncated]" : "") + "\n```");
  }
  L.push(
    `\nThese are different lineages, not variants of your parent. If one of them does something ` +
      `your parent does not, that difference is the cheapest place to look for a gain.`
  );
  return L.join("\n");
}

function mutateUser(problem, parent, best, tactics, bestSolution, archive, index, total, refine, assignment, pop) {
  return (
    `Here is a program that scores ${fmt(parent.score)} on this problem.\n` +
    `Best so far: ${fmt(best)}. Best known anywhere: ${fmt(problem.best)}.\n\n` +
    "```js\n" + parent.code + "\n```\n\n" +
    `Produce a BETTER program. You may restructure it completely. Do not merely reformat it, ` +
    `and do not lower the objective to make the constraints easier — an invalid answer scores zero.` +
    archiveBlock(archive, { target: problem.best }) +
    budgetBlock(index, total, refine) +
    assignmentBlock(assignment) +
    inspirationBlock(pop, parent) +
    seedBlock(problem, bestSolution) +
    skillsBlock(problem) +
    tacticsBlock(tactics)
  );
}

const DISTILL_SYS =
  "Do NOT use any tools. Answer in ONE turn.\n" +
  // The firewall between given knowledge and earned procedure.
  //
  // The solver is shown published facts about how others solved this specific
  // problem (skillsBlock). Those are handed over, not discovered. If they leak
  // into the cross-problem tactic store, the transfer experiment stops
  // measuring what the loop learned and starts measuring what we injected —
  // and there would be no way to tell afterwards which it was.
  "CRITICAL: the solver was given published reference material about this problem — how other " +
  "systems reached the frontier (constrained optimisation, SLSQP, golden-angle spirals, ring " +
  "rotations, novelty rejection). That material was PROVIDED, not discovered. You must NOT turn " +
  "any of it into a tactic. If the improvement is explained by something the solver was simply " +
  "told, reply with an empty array [].\n" +
  "Only extract a tactic when the improvement came from something the solver worked out for " +
  "itself during THIS search.\n" +
  "You are extracting a reusable OPTIMISATION TACTIC from an experiment that just improved a numerical record. " +
  "The tactic must be about HOW TO SEARCH — initialisation, perturbation, restarts, escaping plateaus, " +
  "handling constraints — and must be useful on a DIFFERENT optimisation problem. " +
  "Never mention this specific problem's numbers, dimensions, or geometry. " +
  'Reply with ONLY a JSON array of exactly 1 item: [{"situation": "...", "strategy": "...", "why": "..."}]. ' +
  "situation = when this applies. strategy = what to do, imperative, one sentence.";

// Ask the model to finish a thought that was cut off by the transport.
//
// Deliberately does not apologise or explain the infrastructure: what it needs
// is its own train of thought back and an instruction to land the plane. The
// explicit "do not start over" matters — given a truncated transcript the
// natural move is to re-derive from the top, which would spend the next window
// the same way and reach the same wall.
function continueUser(problem, reasoningSoFar, attempt, total) {
  return (
    `Your previous response was cut off by a ${900}s transport limit while you were still thinking. ` +
    `Nothing was lost: your reasoning up to the cut is reproduced above.\n\n` +
    `This is continuation ${attempt} of at most ${total}. Do NOT start over and do NOT re-derive what ` +
    `you already worked out — pick up exactly where the text stops and carry on.\n\n` +
    `You have a fresh window, but it has the same limit, so prioritise: finish the reasoning you need ` +
    `and then WRITE THE PROGRAM. A complete program that scores is worth more than a perfect analysis ` +
    `that never gets written.\n\n` +
    `Reply with the finished JavaScript program for ${problem.label}.`
  );
}

function distillUser(problem, before, after, code) {
  return (
    `The score improved from ${fmt(before)} to ${fmt(after)}.\n\n` +
    `The improved program:\n\`\`\`js\n${code.slice(0, 6000)}\n\`\`\`\n\n` +
    `What general search tactic explains the improvement?`
  );
}

function extractJsonArray(text) {
  const m = (text || "").match(/\[[\s\S]*\]/);
  if (!m) return [];
  try {
    const arr = JSON.parse(m[0]);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// The execution tool
//
// One tool, deliberately. Not a shell: the model cannot read files, reach the
// network, or see the verifier — it can only hand a candidate function to the
// same sandbox the harness uses and be told what happened. That is a terminal
// in the sense that matters (run my code, show me the result) without being one
// in the sense that is dangerous.
//
// It replaces the fixed two-round scratchpad because the harness was deciding
// when the model was finished debugging, which it cannot know. Now the model
// tests until it is satisfied, within a budget.
// ---------------------------------------------------------------------------

// The tool takes NO code. Deliberately.
//
// Passing the program as a tool argument means emitting it as a JSON-escaped
// string — every newline as \n, every quote as \" — which roughly doubles the
// token count and is pathologically slow on this route. Measured: a tiny prompt
// with a tool answered in 10.9s, the full prompt with no tools produced code in
// 137s, and the full prompt with a code-carrying tool never finished a single
// turn in 14.6 minutes.
//
// So the model writes its program the fast way, as a normal fenced block in its
// message, and this tool just says "run what I just wrote". The harness lifts
// the code out of the message content.
const RUN_TOOL = {
  type: "function",
  function: {
    name: "test_my_code",
    description:
      "Execute the JavaScript code block you just wrote in this message against the real " +
      "verifier, and return its score, any constraint violation, and diagnostics about what " +
      "the code actually produced. Write your ```js block first, then call this. You may " +
      "revise and call it again as many times as you need.",
    parameters: {
      type: "object",
      properties: {
        note: {
          type: "string",
          description: "One line: what you changed and what you expect this run to show."
        }
      },
      required: []
    }
  }
};

/** Render a verdict as the tool result the model reads. */
function toolResult(problem, verdict) {
  if (!verdict.valid) return `INVALID — ${verdict.reason}\nScore: 0. Fix this before submitting.`;
  return (
    `VALID — score ${fmt(verdict.score)}  (best known anywhere: ${fmt(problem.best)}, ` +
    `gap ${fmt(problem.best - verdict.score)})\n` +
    `Ran in ${verdict.runMs ?? "?"}ms.` +
    diagnosticsBlock(verdict.diagnostics, problem.params?.n ?? 0)
  );
}

// ---------------------------------------------------------------------------
// Population
// ---------------------------------------------------------------------------

class Population {
  constructor(limit) {
    this.limit = limit;
    this.members = [];
  }
  get best() {
    return this.members[0] || null;
  }
  get bestScore() {
    return this.members[0]?.score ?? 0;
  }
  insert(m) {
    this.members.push(m);
    this.members.sort((a, b) => b.score - a.score);
    if (this.members.length > this.limit) this.members.length = this.limit;
  }
  /**
   * Programs to show alongside the parent: the top performers plus deliberately
   * DIFFERENT ones, following OpenEvolve's num_top_programs=3 /
   * num_diverse_programs=2.
   *
   * Showing only the parent is why evaluations 1, 3 and 4 all returned the seed
   * value unchanged — with a single program in context there is nothing to
   * cross-pollinate from, so the model tweaks what it was given. Diversity is
   * picked by code length as a cheap proxy for structural difference, which is
   * the same idea as MAP-Elites' "complexity" dimension.
   */
  inspirations(topN = 3, diverseN = 2) {
    const top = this.members.slice(0, topN);
    const rest = this.members.slice(topN);
    if (!rest.length) return { top, diverse: [] };
    const lengthOf = (m) => (m.code || "").length;
    const refLen = top.length ? lengthOf(top[0]) : 0;
    const diverse = rest
      .slice()
      .sort((a, b) => Math.abs(lengthOf(b) - refLen) - Math.abs(lengthOf(a) - refLen))
      .slice(0, diverseN);
    return { top, diverse };
  }

  // Rank-weighted sampling: the best is most likely but never certain, so one
  // lucky lineage cannot monopolise the search.
  sample() {
    if (!this.members.length) return null;
    const weights = this.members.map((_, i) => 1 / (i + 1));
    const total = weights.reduce((a, b) => a + b, 0);
    let r = Math.random() * total;
    for (let i = 0; i < this.members.length; i++) {
      r -= weights[i];
      if (r <= 0) return this.members[i];
    }
    return this.members[0];
  }
}

// ---------------------------------------------------------------------------
// The loop
// ---------------------------------------------------------------------------

async function main() {
  preflight();
  mkdirSync(resultsDir, { recursive: true });

  const problem = getProblem(OPTS.problemId);
  // A stretch goal replaces the number the model aims at, never the records it
  // is shown or the verifier it is scored by.
  if (OPTS.target) problem.best = OPTS.target;
  // Tactics persist to disk and are shared across ALL problems on purpose:
  // they are supposed to be procedure ("when the score plateaus, do X"), not
  // domain knowledge, so a tactic learned on circle packing must be available
  // when LABS starts. That sharing is the cross-problem claim.
  const memory = new LessonStore({
    userId: "evolve",
    scope: "tactics",
    dataDir: join(resultsDir, artefact("tactics-db", ""))
  });
  await memory.init();

  // MAP-Elites grid instead of a flat top-N list. A flat list collapsed onto a
  // single lineage: evaluations 1, 3 and 4 all returned exactly 2.616693189.
  // The grid is keyed by TECHNIQUE, so hand it the same tagger the archive uses.
  // Measured on this project's own archive: the old character-statistics
  // descriptor put 50 programs into 12 cells with 44 of them in complexity bins
  // 7-9, while the technique tags separate the same 50 into 30 signatures.
  const pop = new MapElites({
    bins: 10,
    capacity: Math.max(50, OPTS.pop * 4),
    tagger: (code) => codeTags(code).sort().join("+")
  });
  const archive = new Archive();
  // Carried across runs. The model has no conversation history, so this file is
  // the only thing that stops each run rediscovering the same dead ends.
  const inherited = archive.attach(join(resultsDir, artefact(`archive-${problem.id}`, ".json")));
  const history = [];

  // Provenance for the cross-problem transfer claim.
  //
  // The claim is "the Nth problem costs fewer evaluations than the 1st", and it
  // is only testable if every run records the state it STARTED from. A warm run
  // compared against a cold run of a different configuration proves nothing,
  // and the difference is invisible after the fact unless it is captured here.
  // Seed the population from a restored best, if one exists. The archive can
  // hold a 2.616693189 result while the population starts empty, in which case
  // the seed block has nothing to hand the model and the run rediscovers from
  // scratch — exactly what happened after a reset wiped the store.
  // Read the isolated seed if one exists, otherwise fall back to the shared one.
  // That is what lets an isolated run START from the main run's knowledge while
  // never writing back to it.
  const ownSeed = join(resultsDir, artefact(`best-${problem.id}`, ".json"))
  const seedFile = existsSync(ownSeed) ? ownSeed : join(resultsDir, `best-${problem.id}.json`)
  if (existsSync(seedFile)) {
    try {
      const saved = JSON.parse(readFileSync(seedFile, "utf8"))
      if (saved?.solution && saved?.score > 0) {
        pop.insert({ code: saved.code || "", score: saved.score, solution: saved.solution, gen: -1, parent: null })
        log(`seed      restored ${fmt(saved.score)} from a previous run`)
      }
    } catch {
      /* a corrupt seed must not stop the run */
    }
  }

  const startedCold = { tactics: await memory.size(), archive: inherited, at: new Date().toISOString() };
  let evalsDone = 0;
  let improvements = 0;
  // Per-evaluation record of which approach was tried and what the population
  // did with it. Saved with the run so `npm run hills` can answer, after the
  // fact, whether the search explored or only polished.
  const hills = [];

  log(`\nEvolutionary search — memory ON`);
  log(`problem   ${problem.label}`);
  log(`target    ${fmt(problem.best)}  (${Object.entries(problem.records).map(([k, v]) => `${k}=${fmt(v)}`).join("  ")})`);
  log(
    `budget    ${OPTS.evals} evaluations, ` +
      (OPTS.workers > 1
        ? `${OPTS.workers} in parallel  ** concurrent workers read a stale log; the learning signal is not trustworthy **`
        : `one at a time (each sees every prior result)`)
  );
  // Report what is actually SENT, not what is configured. This line printed
  // "@ medium" unconditionally while the payload omitted the reasoning object
  // entirely — so effort never left the process and the header advertised a
  // setting that was not in force.
  // "reasoning OFF" was a lie and it cost a night of misdiagnosis. The flag only
  // controls whether we ASK for an effort level; it cannot stop a model that
  // thinks natively. Measured: dropstone-heavy with no effort sent still emitted
  // 116,729 chars of reasoning before writing a line of code — more than the
  // 65,054 it managed at max effort before being cut off. Say what we send, and
  // do not claim anything about what the model will do with it.
  log(
    `model     ${CONFIG.models.solver} @ ` +
      (CONFIG.reasoning
        ? `${CONFIG.effort.solver} effort requested`
        : `no effort requested (the model may still reason natively)`)
  );
  log(`trace     ${TRACE}\n`);

  writeFileSync(
    TRACE,
    `# evolve — ${problem.label}\n# target ${fmt(problem.best)}  budget ${OPTS.evals} evals  started ${new Date().toISOString()}\n`,
    "utf8"
  );

  // Let the provider append retry activity to the same trace the runner writes.
  CONFIG.tracePath = TRACE;

  // Archive the previous run's thinking instead of overwriting it.
  //
  // This file was truncated on every launch, so each run destroyed the last
  // one's reasoning — and with runs being stopped and restarted a dozen times
  // in a session, that is most of the record. The reasoning is the only place
  // that explains WHY a program was written the way it was: the LP-duality
  // insight, the penalty-slack diagnosis, and the model spotting that propose
  // was never handed the incumbent's coordinates all lived here and nowhere
  // else. (The server also persists reasoning per job, but only for jobs — the
  // streaming path has no such copy.)
  //
  // Keeping the live path stable matters too: `tail -f` in another window must
  // survive a restart, so the current run always writes to the same name and
  // the OLD file is the one that moves.
  if (existsSync(REASONING)) {
    try {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
      const archived = REASONING.replace(/\.log$/, `.${stamp}.log`);
      renameSync(REASONING, archived);
      log(`archived  previous reasoning -> ${archived.split(/[\\/]/).pop()}`);
    } catch {
      /* never let log housekeeping stop a run */
    }
  }

  writeFileSync(
    REASONING,
    `# live reasoning — ${problem.label}\n` +
      `# ${CONFIG.models.solver}  started ${new Date().toISOString()}\n` +
      `# tail -f this file to watch the model think\n`,
    "utf8"
  );
  CONFIG.reasoningPath = REASONING;
  log(`thinking  ${REASONING}`);

  const startedAt = Date.now();

  // Save a better result the instant it is verified, from any round.
  //
  // This used to run once per EVALUATION, after every refine round had
  // finished. A redeploy killed a job mid-evaluation and 2.635902788 existed
  // only in process memory for twenty minutes — the score was in the log, the
  // coordinates were nowhere, and the programs are stochastic so re-running
  // could not have reproduced them. Now every round that beats the incumbent
  // writes immediately, and the evaluation still keeps the best of its rounds.
  function saveBestIfBetter(v, src, evalIndex, prose) {
    if (!(v?.valid && v.solution && v.score > pop.bestScore)) return false;
    try {
      const record = {
        score: v.score,
        problem: problem.id,
        when: new Date().toISOString(),
        evaluation: evalIndex + 1,
        // Everything needed to reproduce or independently check the claim.
        // A score without coordinates is unverifiable, and the programs are
        // stochastic so the src alone does not reproduce it.
        solution: v.solution,
        src,
        verifiedAt: "1e-9 tolerance, exact arithmetic",
        records: problem.records,
        gapToBest: Math.min(...Object.values(problem.records)) - v.score,
        analysis: extractAnalysis(prose),
        tags: codeTags(src)
      }
      writeFileSync(join(resultsDir, artefact(`best-${problem.id}`, ".json")), JSON.stringify(record, null, 1), "utf8")

      // A human-readable copy, so the headline result is legible without
      // parsing JSON — and so a lost run leaves something obvious behind.
      const lines = [
        `# Best result — ${problem.label}`,
        ``,
        `    score      ${fmt(v.score)}`,
        ...Object.entries(problem.records).map(([k, v]) => `    ${k.padEnd(38)} ${fmt(v)}`),
        ``,
        `Found on evaluation ${evalIndex + 1} at ${record.when}`,
        `Technique: ${record.tags.join(", ")}`,
        `Verified by the harness verifier at 1e-9 tolerance.`,
        ``,
        `## The packing (x, y, r)`,
        "```json",
        JSON.stringify(v.solution),
        "```",
        ``,
        `## Reasoning that produced it`,
        record.analysis || "(none recorded)",
        ``,
        `## Program`,
        "```js",
        src.slice(0, 6000),
        "```"
      ]
      writeFileSync(join(resultsDir, artefact(`BEST-${problem.id}`, ".md")), lines.join("\n"), "utf8")
      trace(`  SAVED new best ${fmt(v.score)} -> best-${problem.id}.json + BEST-${problem.id}.md`)
      log(`      saved new best ${fmt(v.score)}`)
      return true;
    } catch (e) {
      // Loud, not silent: losing the best result is the worst failure here
      // and it has already happened twice.
      log(`      WARNING: failed to save best result — ${e.message}`)
      trace(`  !!! FAILED TO SAVE BEST ${fmt(v.score)}: ${e.message}`)
      return false;
    }
  }

  async function oneEvaluation(index, assignment) {
    // Retrieve tactics. The store keys off a task-shaped object, so hand it the
    // problem brief; what comes back is procedure, not answers.
    let tactics = [];
    try {
      tactics = await memory.select({ prompt: problem.brief, fnName: problem.id }, OPTS.k);
    } catch {
      /* a cold or busy store must never stop the search */
    }

    const parent = Math.random() < OPTS.exploreRate ? null : pop.sample();
    const sys = SYS(problem);
    const user = parent
      ? mutateUser(problem, parent, pop.bestScore, tactics, pop.best?.solution, archive, index, OPTS.evals, OPTS.refine, assignment, pop)
      : proposeUser(problem, pop.bestScore, tactics, archive, index, OPTS.evals, OPTS.refine, assignment, pop.best?.solution);

    // Mark the start, not just the finish. One evaluation takes ~5 minutes and
    // all workers launch together, so a finish-only trace leaves the log dead
    // for the first batch and a run in progress is indistinguishable from a
    // run that never started.
    trace(
      `\n${"·".repeat(72)}\n` +
        `EVAL ${index + 1} started  ${parent ? `MUTATE from ${fmt(parent.score)}` : "PROPOSE"}  ` +
        `tactics=${tactics.length}  log=${archive.total} attempts  ${new Date().toISOString()}`
    );

    // The model drives its own debug loop via run_candidate. It tests, reads
    // what actually happened, fixes, and tests again until it is satisfied or
    // the budget runs out.
    //
    // Whatever it finally says is irrelevant to scoring: we keep the best
    // candidate it ACTUALLY EXECUTED, because every score comes from our
    // verifier. It cannot claim a result it did not achieve.
    const messages = [
      { role: "system", content: sys },
      { role: "user", content: user }
    ];
    let res = { text: "", error: "" };
    let code = "";
    let verdict = { valid: false, score: 0, reason: "no candidate was executed" };
    let refinements = 0;
    // Every execution is already logged inside the loop (tool runs and untested
    // submissions alike). Without this the winning candidate was written twice —
    // once in the loop, once in the closing record — which double-counts every
    // attempt in the technique statistics the next candidate reads.
    let alreadyRecorded = false;
    // Score of the previous scratchpad round. Drives two things: the stall
    // check that stops a round which did not improve, and the parentScore
    // recorded with each attempt so a later reader can tell an improvement from
    // a regression. Was referenced before being declared, which threw
    // "lastRoundScore is not defined" and silently abandoned every evaluation.
    let lastRoundScore = null;
    // Continuations spent resuming a severed thought. Counted separately from
    // rounds: being cut off by the clock is not a scratchpad revision, and
    // charging it as one would silently eat the model's chances to improve.
    let continued = 0;
    // Best this chain has reached, and how many rounds since. Patience is
    // measured against the chain's best rather than the previous round, so a
    // dip followed by a partial recovery does not reset the counter.
    let bestThisChain = null;
    let barren = 0;

    for (let round = 0; round <= OPTS.refine; round++) {
      // Time every model turn. A silent stretch between "EVAL started" and the
      // first result is otherwise indistinguishable from a hang, and the two
      // need very different responses.
      const turnStart = Date.now();
      markThinking(
        `EVAL ${index + 1}  round ${round + 1}/${OPTS.refine + 1}` +
          (continued ? `  [continuation ${continued}/${OPTS.continues}]` : "") +
          `  ${parent ? `mutating ${fmt(parent.score)}` : "proposing"}  ${new Date().toISOString()}`
      );
      // Without --tools this is a plain completion carrying no tool schema, and
      // the loop below falls through its "no tool call" branch: write code,
      // score it, feed the result back as the next user message. Same
      // test-and-revise behaviour, over a transport that does not drop.
      const turn = OPTS.tools
        ? await chatWithTools({ role: "solver", messages, tools: [RUN_TOOL] })
        : await (async () => {
            const r = await chatWithTools({ role: "solver", messages, tools: undefined });
            return { ...r, toolCalls: [] };
          })();
      const turnSecs = ((Date.now() - turnStart) / 1000).toFixed(1);
      res = { text: turn.text, error: turn.error, usage: turn.usage, reasoning: turn.reasoning };
      trace(
        `\n  turn ${round + 1}: ${turnSecs}s  ` +
          `${turn.toolCalls.length} tool call(s)  ` +
          `${(turn.text || "").length} chars of prose` +
          (turn.usage ? `  out=${turn.usage.completion_tokens ?? "?"} tokens` : "") +
          (turn.retries ? `  (recovered after ${turn.retries} retry)` : "") +
          (turn.error ? `  ERROR: ${turn.error}` : "")
      );
      // Salvage before giving up.
      //
      // A timeout used to discard the whole turn: 8,233 characters generated
      // over 15 minutes, thrown away because the stream did not close cleanly.
      // If a complete program made it out before the cut, it is worth exactly
      // as much as one that arrived on time.
      if (turn.error) {
        const salvaged = extractCode(turn.text || "");

        // Resume rather than abandon.
        //
        // A turn killed at the 900s wall with thousands of characters of
        // reasoning and no program is not a failed attempt — it is an
        // unfinished one. Discarding it throws away the most expensive thing
        // the run produces, and the next evaluation starts from nothing.
        // Measured: 71,636 characters lost this way, cut off just after the
        // model derived why the incumbent program plateaus.
        //
        // Hand the thinking back in a fresh request, which gets its own full
        // window, and let it finish. Only when there is no salvageable code —
        // if a complete program made it out, scoring that beats thinking more.
        const cutMidThought = /cut off mid-reasoning|terminated|timeout/.test(turn.error);
        if (!salvaged && cutMidThought && (turn.reasoning?.length ?? 0) > 2000 && continued < OPTS.continues) {
          continued++;
          trace(
            `  turn ${round + 1} was cut at ${turnSecs}s with ${turn.reasoning.length} chars of reasoning ` +
              `and no program — resuming in a fresh window (continuation ${continued}/${OPTS.continues})`
          );
          // Give back the tail: the end is where it was working, and the whole
          // transcript would crowd out the room it needs to finish.
          messages.push({
            role: "assistant",
            content:
              `[my reasoning so far, cut off mid-sentence by a transport limit]\n\n` +
              turn.reasoning.slice(-24000)
          });
          messages.push({
            role: "user",
            content: continueUser(problem, turn.reasoning, continued, OPTS.continues)
          });
          round--; // the wall is not a scratchpad round; do not charge one
          continue;
        }

        if (!salvaged || salvaged === code) break;
        trace(`  turn ${round + 1} errored (${turn.error}) but ${salvaged.length} chars of code survived — scoring it`);
        const v = await scoreCandidate(problem, salvaged);
        refinements++;
        alreadyRecorded = true;
        archive.record({
          valid: !!v.valid,
          score: v.valid ? v.score : 0,
          reason: v.reason || "",
          tags: codeTags(salvaged),
          analysis: extractAnalysis(turn.text),
          code: salvaged.slice(0, 8000),
          round: round + 1,
          phase: "salvaged"
        });
        trace(`  salvaged result: ${v.valid ? `valid ${fmt(v.score)}` : `INVALID ${v.reason}`}`);
        if (v.valid && v.score > verdict.score) {
          code = salvaged;
          verdict = v;
        }
        break;
      }

      // A turn that ran for minutes and returned almost nothing is the upstream
      // stalling, not the model answering badly. Observed: 885 seconds for 15
      // output tokens and 55 characters of prose. Retrying is worth more than
      // scoring the fragment, and it must NOT be recorded as a failed
      // technique — nothing was ever proposed.
      const starved = (turn.text || "").length < 200 && !turn.toolCalls.length;
      if (starved) {
        trace(`  turn ${round + 1} STARVED: ${turnSecs}s for ${(turn.text || "").length} chars — treating as a transport failure, not a candidate`);
        if (round < OPTS.refine) continue;
        break;
      }

      if (!turn.toolCalls.length) {
        // The scratchpad path (and the fallback when a tool-enabled turn
        // declines to call). Score whatever it wrote, then hand the result back
        // as the next user message so the conversation continues — same
        // test-and-revise cycle as the tool loop, driven by the harness.
        // Prefer edits over rewrites.
        //
        // A refine round changes a handful of lines in a program of twenty
        // thousand characters, and regenerating the other nineteen thousand to
        // do it is where the damage came from: a turn truncated mid-function at
        // the token ceiling, another returning `Invalid left-hand side in
        // assignment`, a third `not an array`. Applying the change as a diff
        // leaves the working parts untouched, so a bad edit costs one rejected
        // edit rather than the whole program.
        //
        // Falls back to whole-program extraction when the reply carries no
        // edits, which is both the first round (nothing to edit yet) and the
        // deliberate escape hatch for a genuinely structural rewrite.
        let finalCode;
        let editNote = "";
        const edits = code ? extractEdits(turn.text || "") : [];
        if (edits.length) {
          const { code: patched, applied, failed } = applyEdits(code, edits);
          if (applied.length) {
            finalCode = patched;
            editNote = `  applied ${applied.length}/${edits.length} edit(s)` +
              (failed.length ? `, ${failed.length} rejected` : "");
            trace(`\n  round ${round + 1}: ${editNote.trim()}`);
          } else {
            // Every edit missed. Scoring the untouched parent would record a
            // duplicate result and hide the real problem, so say so and let the
            // next round correct itself against the reasons.
            trace(
              `\n  round ${round + 1}: ALL ${edits.length} EDIT(S) REJECTED — parent left unchanged\n` +
                describeFailures(failed)
            );
            messages.push({ role: "assistant", content: turn.text });
            messages.push({
              role: "user",
              content:
                `None of your edits applied, so the program is unchanged.\n\n${describeFailures(failed)}\n\n` +
                `The SEARCH text must be copied verbatim from the program and must appear exactly once. ` +
                `Re-read the program above and try again.`
            });
            if (round >= OPTS.refine) break;
            continue;
          }
        } else {
          finalCode = extractCode(turn.text || "");
        }

        if (!finalCode || finalCode === code) {
          // Do not exit silently. An evaluation that produces prose and no
          // program looks identical to one that ran fine, and it burned the
          // same four minutes — measured, EVAL 1 wrote 2,485 characters, was
          // recorded nowhere, and the run moved on as though nothing happened.
          trace(
            `\n  round ${round + 1}: NO USABLE CODE` +
              (finalCode ? ` (identical to the previous round)` : ` — no \`\`\`js block in ${(turn.text || "").length} chars`) +
              `\n  --- what it wrote instead ---\n${clip(turn.text || "(empty)", 1200)}\n`
          );
          if (!finalCode && !alreadyRecorded) {
            archive.record({
              valid: false,
              score: 0,
              reason: "produced no code block",
              tags: ["unclassified"],
              analysis: extractAnalysis(turn.text),
              phase: "no-code",
              round: round + 1
            });
            alreadyRecorded = true;
          }
          break;
        }

        const v = await scoreCandidate(problem, finalCode);
        refinements++;
        alreadyRecorded = true;
        // Record the full picture, not just the outcome: the reasoning that
        // produced this revision, the program itself, and what it scored
        // RELATIVE to the attempt it was revising. Without the parent score a
        // later reader cannot tell an improvement from a regression, which is
        // exactly the judgement "why did this change make things worse" needs.
        const parentScore = lastRoundScore ?? (parent ? parent.score : null);
        archive.record({
          valid: !!v.valid,
          score: v.valid ? v.score : 0,
          reason: v.reason || "",
          tags: codeTags(finalCode),
          analysis: extractAnalysis(turn.text),
          code: finalCode.slice(0, 8000),
          round: round + 1,
          parentScore,
          delta: parentScore != null && v.valid ? v.score - parentScore : null,
          regressed: parentScore != null && (!v.valid || v.score < parentScore),
          phase: OPTS.tools ? "untested-submission" : "scratchpad"
        });
        trace(`\n  round ${round + 1} result: ${v.valid ? `valid ${fmt(v.score)}` : `INVALID ${v.reason}`}`);

        // Save from the ROUND, not at the end of the evaluation.
        //
        // A redeploy killed a job mid-evaluation and 2.635902788 lived only in
        // process memory for twenty minutes: the score was in the log, the
        // coordinates were nowhere, and the programs are stochastic so
        // re-running could not have reproduced them. A verified improvement
        // should be on disk before the next round starts. The evaluation still
        // picks the best of its rounds below — this only removes the window
        // where a good result exists nowhere durable.
        saveBestIfBetter(v, finalCode, index, turn.text);

        if (v.valid && v.score > verdict.score) {
          code = finalCode;
          verdict = v;
        }

        // Stop early when another round cannot pay for itself.
        //
        // The old test was `score >= pop.bestScore`, which kept looping when a
        // round landed a hair short: 2.498214404 against a best of
        // 2.498214410 is six billionths below, and that gap bought two more
        // turns that both returned the identical number. Measured on eval 2:
        // rounds 2, 3 and 4 all produced 2.498214404, roughly 18 minutes spent
        // re-deriving an answer already in hand.
        // Beating the incumbent is a reason to keep going, not to stop.
        //
        // The old test stopped as soon as a round reached `pop.bestScore - EPS`,
        // which lumped two opposite outcomes together. Reproducing the
        // incumbent means another round has nothing new to work from and should
        // stop. BEATING it means the model has just been handed a verified
        // score for a program that works, which is the best position it is ever
        // in to push further — and the old rule threw that away. Measured on
        // eval 1 of the jobs run: it improved to 2.627772716 and immediately
        // exited after one round with two refine rounds unspent.
        //
        // `stalled` still catches the case the original guard was written for —
        // a round that fails to improve on the one before it — so nothing loops
        // re-deriving an answer already in hand.
        // Resolution, not a fixed slack.
        //
        // EPS was 1e-6, chosen when improvements arrived in milli-units. Close
        // to the record they arrive in tenths of a micron, and at that scale a
        // 1e-6 window swallows real progress: a round scoring +1.14e-7 over the
        // incumbent was classified "reproduced the incumbent", which ended the
        // evaluation and discarded both remaining refine rounds — the very
        // rounds that had produced +31 microns on the breakthrough evaluation.
        //
        // Tie it to the verifier's own resolution instead. Anything the verifier
        // can distinguish at 1e-9 is a real difference and deserves another
        // round; anything below it is genuinely the same configuration.
        const EPS = 1e-9;
        const reproducedIncumbent =
          v.valid && pop.bestScore > 0 && Math.abs(v.score - pop.bestScore) <= EPS;
        // Patience: one bad round is not an exhausted chain.
        //
        // Stopping on a single non-improving round made deep chains impossible.
        // Asked for 15 rounds, a chain ran two: round 1 gained +2.84 micro-units,
        // round 2 gave back 0.16, and the evaluation ended with thirteen rounds
        // unspent. The programs are stochastic — the same source has scored
        // 2.5819, 2.5944 and 2.5689 — so a single regression carries almost no
        // information about whether the next round would improve.
        //
        // Standard patience instead: give up only after several consecutive
        // rounds fail to beat the best this chain has reached. Compare against
        // the chain's BEST, not the immediately previous round, or a regression
        // followed by a partial recovery reads as progress and the chain runs on
        // forever.
        const PATIENCE = 3;
        if (v.valid && (bestThisChain === null || v.score > bestThisChain + EPS)) {
          bestThisChain = v.score;
          barren = 0;
        } else if (v.valid) {
          barren++;
        }
        lastRoundScore = v.valid ? v.score : lastRoundScore;

        // ── The stopping policy, in one place ───────────────────────────────
        //
        // Three rules used to end a chain, each written for a shallow budget
        // and each discovered separately, mid-run, after it cut a deep chain
        // short. Stated together instead:
        //
        //   rounds exhausted        stop. The only unconditional one.
        //   reproduced the seed     DO NOT STOP. Say so and demand a change.
        //   barren for PATIENCE     stop. Genuinely out of ideas.
        //
        // The middle rule is the one that was backwards. It exists to stop a
        // chain re-deriving an answer already in hand, which was right when an
        // evaluation had three rounds and a wasted one cost a third of the
        // budget. With fifteen rounds it threw away fourteen: a round returned
        // the seed unchanged (+1.7e-10, below verifier resolution), the rule
        // read that as "nothing to refine from" and ended the evaluation.
        //
        // Reproducing the seed does not mean the chain is exhausted. It means
        // the model took the safe option, and the useful response is to name it
        // and require something different — not to give up while fourteen
        // rounds sit unused.
        const roundsExhausted = round >= OPTS.refine;
        const stalled = barren >= PATIENCE;

        if (roundsExhausted || stalled) {
          if (stalled) trace(`  stopping: ${barren} consecutive rounds without beating ${fmt(bestThisChain)}`);
          else trace(`  stopping: ${round + 1} rounds used`);
          break;
        }

        messages.push({ role: "assistant", content: turn.text });
        if (reproducedIncumbent) {
          trace(`  round ${round + 1} reproduced the incumbent — asking for a structural change (${OPTS.refine - round} rounds left)`);
          messages.push({
            role: "user",
            content:
              `That is the same packing you were given, to within the verifier's resolution ` +
              `(${fmt(v.score)} against ${fmt(pop.bestScore)}). Returning the seed scores exactly what ` +
              `the seed scores, so it cannot beat it.\n\n` +
              `You have ${OPTS.refine - round} rounds left. Change something structural: a different ` +
              `contact pattern, a different optimiser, a different way out of the local optimum. ` +
              `A worse score from a genuinely different configuration is more useful here than an ` +
              `exact reproduction of this one.` +
              diagnosticsBlock(v.diagnostics, problem.params?.n ?? 0)
          });
        } else {
          if (barren) trace(`  round ${round + 1} did not improve (${barren}/${PATIENCE} before giving up) — continuing`);
          messages.push({
            role: "user",
            content: refineUser(problem, finalCode, v, pop.bestScore, turn.reasoning)
          });
        }
        continue;
      }

      messages.push({
        role: "assistant",
        content: turn.text || null,
        tool_calls: turn.toolCalls.map((c) => ({
          id: c.id,
          type: "function",
          function: { name: c.name, arguments: c.arguments }
        }))
      });

      for (const call of turn.toolCalls) {
        // The code comes from the message the model just wrote, not from the
        // tool arguments — see RUN_TOOL for why.
        const candidate = extractCode(turn.text || "");
        if (!candidate) {
          messages.push({
            role: "tool",
            tool_call_id: call.id,
            content:
              "ERROR: no ```js code block found in your message. Write the complete program in a " +
              "fenced ```js block in the SAME message, then call test_my_code again."
          });
          continue;
        }

        const v = await scoreCandidate(problem, candidate);
        refinements++;

        // Every execution is evidence, including the ones that failed. These
        // are precisely the traps the next attempt needs to see.
        archive.record({
          valid: !!v.valid,
          score: v.valid ? v.score : 0,
          reason: v.reason || "",
          tags: codeTags(candidate),
          analysis: extractAnalysis(turn.text),
          phase: "tool-run"
        });

        trace(
          `\n  run_candidate #${refinements}: ${v.valid ? `valid ${fmt(v.score)}` : `INVALID ${v.reason}`}` +
            (v.valid && v.score > verdict.score ? "  <- new best for this attempt" : "")
        );

        if (v.valid && v.score > verdict.score) {
          code = candidate;
          verdict = v;
        }
        messages.push({ role: "tool", tool_call_id: call.id, content: toolResult(problem, v) });
      }
    }

    // Every attempt goes in the log, scored or not. A failure is evidence too,
    // and the failures are what the next candidate most needs to avoid.
    // A provider failure is not evidence about the search. Recording "the API
    // timed out" as a failed *technique* teaches the next candidate nothing and
    // pollutes the dead-end tally with infrastructure noise.
    if (!res.error && !alreadyRecorded) archive.record({
      valid: !!verdict.valid,
      score: verdict.valid ? verdict.score : 0,
      reason: verdict.reason || res.error || "",
      tags: codeTags(code),
      // The stated plan, kept with the outcome. Storing only "annealing scored
      // 2.589" loses the reasoning that got there, so a later attempt cannot
      // tell a well-argued win from a lucky one, or see which line of thinking
      // led into a failure.
      analysis: extractAnalysis(res.text)
    });

    evalsDone++;
    const prevBest = pop.bestScore;
    const improved = verdict.valid && verdict.score > prevBest;

    traceEval({
      n: evalsDone,
      kind: parent ? "MUTATE" : "PROPOSE",
      parentScore: parent ? parent.score : null,
      tactics,
      usage: res.usage,
      reasoning: res.reasoning,
      analysis: extractAnalysis(res.text),
      code,
      verdict,
      best: Math.max(prevBest, verdict.valid ? verdict.score : 0),
      providerError: res.error
    });

    // Persist a new best the moment it exists, not at the end of the run.
    //
    // The best configuration used to be written only when main() finished, so
    // killing a run destroyed it: a 2.619648898 packing was lost that way and
    // the search fell back to a seed 0.003 worse. The score survived in the
    // archive while the coordinates — the only part that can be re-verified or
    // seeded from — did not.
    saveBestIfBetter(verdict, code, index, res.text);

    if (verdict.valid && verdict.score > 0) {
      // Record hill-hopping, not just the score.
      //
      // "Did the search find a better hill?" cannot be read off the score
      // curve: polishing one approach and discovering a different one both look
      // like small increases. What distinguishes them is whether the LEADING
      // TECHNIQUE SIGNATURE ever changes — a genuinely different approach
      // overtaking the incumbent is the event worth knowing about, and it is
      // the thing the population fix was meant to make possible.
      const leaderBefore = pop.best?.features?.signature ?? null;
      const outcome = pop.insert({
        code,
        score: verdict.score,
        solution: verdict.solution,
        gen: index,
        parent: parent?.gen ?? null
      });
      const leaderAfter = pop.best?.features?.signature ?? null;
      const signature = outcome.features?.signature ?? "?";

      hills.push({
        eval: index + 1,
        score: verdict.score,
        signature,
        outcome: outcome.outcome,
        cells: pop.size,
        leader: leaderAfter,
        hopped: leaderBefore !== null && leaderAfter !== leaderBefore
      });

      trace(
        `  population: ${outcome.outcome} in "${signature}" — ${pop.size} cell(s) occupied` +
          (leaderBefore !== null && leaderAfter !== leaderBefore
            ? `\n  *** HILL HOP: the leader changed from "${leaderBefore}" to "${leaderAfter}" ***`
            : "")
      );
    }

    history.push({
      eval: evalsDone,
      score: verdict.valid ? verdict.score : 0,
      valid: !!verdict.valid,
      best: pop.bestScore,
      reason: verdict.reason || "",
      providerError: res.error || "",
      fromParent: parent ? parent.score : null,
      tacticsUsed: tactics.length,
      tacticIds: tactics.map((t) => t.id).filter(Boolean),
      // Executions this attempt consumed: the first run plus any scratchpad
      // rounds. Evaluations-to-target is the headline metric of the whole
      // experiment, so a candidate that needed three runs must not be recorded
      // as costing one.
      refinements,
      executions: 1 + refinements,
      ms: Date.now() - startedAt
    });

    // Progress and a projected finish. One evaluation runs 5-20 minutes, so a
    // bare "[3/20]" gives no sense of whether this is an hour away or five.
    const elapsedMin = (Date.now() - startedAt) / 60000
    const perEval = elapsedMin / Math.max(1, evalsDone)
    const remainMin = perEval * (OPTS.evals - evalsDone)
    const eta =
      remainMin < 1
        ? "done"
        : remainMin < 90
          ? `~${Math.round(remainMin)}m left`
          : `~${(remainMin / 60).toFixed(1)}h left`
    const pctBar = (() => {
      const filled = Math.round((evalsDone / OPTS.evals) * 20)
      return "[" + "#".repeat(filled) + ".".repeat(20 - filled) + "]"
    })()

    const tag = improved ? "IMPROVED" : verdict.valid ? "  ok    " : "  invalid";
    const gapNow = problem.best - pop.bestScore;
    log(
      `  ${pctBar} ${String(evalsDone).padStart(2)}/${OPTS.evals}  ${tag} ` +
        `score=${verdict.valid ? fmt(verdict.score) : "-".padEnd(11)} ` +
        `best=${fmt(pop.bestScore)}  gap=${gapNow.toFixed(6)}  ` +
        `cells=${pop.size}  tactics=${tactics.length}  ${eta}` +
        (verdict.valid ? "" : `\n${" ".repeat(28)}why: ${(verdict.reason || "").slice(0, 70)}`)
    );

    // Learn only from improvements. Distilling from noise is how a store fills
    // with plausible-sounding tactics that do nothing.
    if (improved) {
      improvements++;
      try {
        const d = await complete({
          role: "distiller",
          sys: DISTILL_SYS,
          user: distillUser(problem, prevBest, verdict.score, code)
        });
        const tacticList = extractJsonArray(d.text || "");
        if (tacticList.length) {
          // No constant tag. LessonStore.add() treats a tag match as a
          // duplicate, so tagging every tactic "search-tactic" collapsed the
          // entire store into one row — it sat at exactly 1 entry across three
          // improvements. Dedup by embedding distance alone, which is what
          // actually distinguishes two tactics.
          await memory.add(tacticList.slice(0, 1).map(({ situation, strategy, why }) => ({ situation, strategy, why })));
          trace(
            `\nLEARNED (${fmt(prevBest)} -> ${fmt(verdict.score)})\n` +
              `  ${tacticList[0].situation || ""}\n  => ${tacticList[0].strategy}\n`
          );
        }
      } catch {
        /* distillation is best-effort; the search continues without it */
      }
    }
  }

  // Generations, not a free-running pool.
  //
  // Agents run concurrently WITHIN a generation and the archive syncs BETWEEN
  // them, so the log every agent reads is complete as of the last sync. The
  // earlier free pool had workers reading a log that was empty when they
  // started and stale for the rest of their run, which is how six agents
  // produced six blind duplicates.
  //
  // Concurrency is safe here only because each agent gets a DIFFERENT
  // assignment (exploit / repair / explore), so two agents cannot converge on
  // the same idea by default.
  const runOne = async (i, assignment) => {
    try {
      await oneEvaluation(i, assignment);
    } catch (e) {
      // Surface harness bugs loudly and into the trace. A one-line console note
      // was far too quiet: an undefined variable abandoned every evaluation for
      // two entire runs while the trace showed only "EVAL n started" followed
      // by the next one — which reads exactly like normal progress.
      const msg = `HARNESS ERROR in eval ${i + 1}: ${e.message}`;
      log(`  ${msg}`);
      trace(`\n  !!! ${msg}\n${clip(e.stack || "", 700)}\n`);
    }
  };

  const agents = Math.max(1, OPTS.agents);
  let done = 0;
  let generation = 0;
  while (done < OPTS.evals) {
    const size = Math.min(agents, OPTS.evals - done);
    const jobs = agents > 1 ? assignments(archive, size, { target: problem.best }) : [null];
    generation++;
    if (agents > 1) {
      log(`\n  --- generation ${generation}: ${size} agents ---`);
      jobs.forEach((j, k) => log(`      agent ${k + 1}: ${j.mode} ${j.technique}`));
      trace(
        `\n${"═".repeat(72)}\nGENERATION ${generation} — ${size} agents, log has ${archive.total} attempts\n` +
          jobs.map((j, k) => `  agent ${k + 1}: ${j.mode} — ${j.technique}`).join("\n")
      );
    }
    await Promise.all(jobs.slice(0, size).map((job, k) => runOne(done + k, job)));
    done += size;
  }

  // -------------------------------------------------------------------------
  // Report
  // -------------------------------------------------------------------------

  const best = pop.best;
  const elapsedMin = ((Date.now() - startedAt) / 60000).toFixed(1);
  const beat = Object.entries(problem.records).filter(([, v]) => (best?.score ?? 0) > v);
  const validCount = history.filter((h) => h.valid).length;
  const tactics = await memory.dump();

  log("\n" + "=".repeat(64));
  log(`best score      ${fmt(best?.score ?? 0)}`);
  log(`best known      ${fmt(problem.best)}`);
  log(`gap             ${fmt((best?.score ?? 0) - problem.best)}`);
  log(`valid           ${validCount}/${evalsDone}`);
  log(`improvements    ${improvements}`);
  log(`tactics learned ${tactics.length}`);
  log(`elapsed         ${elapsedMin} min`);
  log(beat.length ? `\nBEAT: ${beat.map(([k]) => k).join(", ")}` : `\nDid not beat the record.`);
  log("=".repeat(64));

  const stamp = new Date().toISOString().replace(/[:.]/g, "").slice(0, 15);
  const outPath = join(resultsDir, artefact(`evolve-${problem.id}-${stamp}`, ".json"));
  writeFileSync(
    outPath,
    JSON.stringify(
      {
        meta: {
          problem: problem.id,
          label: problem.label,
          records: problem.records,
          opts: OPTS,
          model: CONFIG.models.solver,
          effort: CONFIG.effort.solver,
          when: new Date().toISOString(),
          startedCold,
          cold: startedCold.tactics === 0 && startedCold.archive === 0,
          elapsedMin: Number(elapsedMin)
        },
        result: {
          bestScore: best?.score ?? 0,
          bestKnown: problem.best,
          beatRecords: beat.map(([k]) => k),
          validCount,
          evals: evalsDone,
          improvements
        },
        bestCode: best?.code ?? "",
        // The configuration itself, not just the program that produced it —
        // this is what a later run seeds from, and what an independent checker
        // needs to confirm a claimed score.
        bestSolution: best?.solution ?? null,
        history,
        // Which approach each evaluation tried and what the grid did with it.
        // The score curve cannot distinguish polishing one idea from finding a
        // different one; this can.
        hills,
        tactics
      },
      null,
      2
    ),
    "utf8"
  );
  log(`\nWrote ${outPath}`);
  if (best?.code) {
    const codePath = join(resultsDir, artefact(`evolve-${problem.id}-${stamp}`, ".best.mjs"));
    writeFileSync(codePath, best.code, "utf8");
    log(`Wrote ${codePath}`);
  }

  await memory.close();
}

// Only run when invoked directly. Importing this module used to start a full
// run as a side effect, which quietly wrote 200 mock failures into the
// persistent archive — a poisoned log that would have told every future
// candidate that nothing ever works.
const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (invokedDirectly) {
  // Flush on interruption.
  //
  // The archive already writes on every record and the best result on every
  // improvement, so a kill loses at most the in-flight evaluation. But an
  // interrupted run left no note of WHY it stopped, so a half-finished archive
  // was indistinguishable from a completed one — which is how a killed run got
  // mistaken for a converged search earlier today.
  let interrupted = false;
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(sig, () => {
      if (interrupted) process.exit(130);
      interrupted = true;
      const note = `\n${"!".repeat(72)}\nINTERRUPTED by ${sig} at ${new Date().toISOString()}\n` +
        `The archive and best-result files are already on disk — every attempt is\n` +
        `written as it completes, so nothing before this point is lost.\n${"!".repeat(72)}\n`;
      try {
        appendFileSync(TRACE, note, "utf8");
      } catch {
        /* nothing useful to do if even this fails */
      }
      console.log(note);
      process.exit(130);
    });
  }

  main().catch((e) => {
    console.error("FATAL", e);
    try {
      appendFileSync(TRACE, `\n!!! FATAL: ${e && e.message}\n${(e && e.stack) || ""}\n`, "utf8");
    } catch {
      /* ignore */
    }
    process.exit(1);
  });
}
