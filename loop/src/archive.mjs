// Archive: what has been tried on THIS problem, what scored, what failed and why.
//
// Without it a candidate sees exactly one parent program and its number, and
// cannot tell a dead end from an unexplored direction — so the search
// re-proposes ideas already known to be weak. Measured in the first 60-eval
// run: the naive grid (2.1667) was re-derived from scratch while the population
// already held a 2.55 program, and five candidates timed out the same way.
//
// This is the other half of "memory". LessonStore holds tactics that transfer
// BETWEEN problems; the archive holds evidence about the one in front of it.

import { readFileSync, writeFileSync } from "node:fs";

const fmt = (x) => (typeof x === "number" ? x.toFixed(9) : String(x));
const clip = (s, n) => {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n) + "…" : t;
};

// Cheap structural fingerprint of an approach, so the log can say what an
// attempt actually did without pasting whole programs into the prompt.
const APPROACH_PATTERNS = [
  [/anneal|temperature|boltzmann/i, "simulated-annealing"],
  [/tabu/i, "tabu-search"],
  [/gradient|descent|\bgrad\b/i, "gradient"],
  [/project|slsqp|lagrang|kkt/i, "projection"],
  [/multi-?start|restart/i, "multi-start"],
  [/relax|repuls|physic|force|spring/i, "physical-relaxation"],
  [/hex|lattice|\bgrid\b|triangul/i, "lattice-init"],
  [/perturb|jitter|shake|kick/i, "perturbation"],
  [/binary\s*search|bisect/i, "bisection"],
  [/repair|shrink|clamp|feasib/i, "repair-pass"],
  [/greedy/i, "greedy"]
];

export function codeTags(code) {
  const hits = APPROACH_PATTERNS.filter(([re]) => re.test(code || "")).map(([, name]) => name);
  return hits.length ? hits.slice(0, 4) : ["unclassified"];
}

export const ALL_TECHNIQUES = APPROACH_PATTERNS.map(([, name]) => name);

// Failure reasons carry instance detail ("circles 7 and 21 overlap") that would
// fragment a tally into singletons. Collapse to the kind of failure.
export function failureKind(reason) {
  const r = String(reason || "");
  if (/overlap/.test(r)) return "two items overlapped";
  if (/escapes/.test(r)) return "an item left the allowed region";
  if (/radius <= 0/.test(r)) return "a radius was zero or negative";
  if (/expected .* got/.test(r)) return "returned the wrong number of items";
  if (/timeout/.test(r)) return "ran past the time limit";
  if (/Unexpected end of input|import:/.test(r)) return "program was cut off / would not parse";
  if (/not an array|no_exported_function|empty_code/.test(r)) return "did not return the expected shape";
  if (/threw:/.test(r)) return "threw at runtime: " + r.slice(7, 60);
  return r.slice(0, 60) || "unknown";
}

export class Archive {
  constructor() {
    this.attempts = [];
    this.path = null;
  }
  record(entry) {
    this.attempts.push({ ...entry, ts: Date.now() });
    this.save();
  }
  get total() {
    return this.attempts.length;
  }

  // Persistence. Without it the log dies with the process and every run
  // rediscovers the same dead ends from scratch — which is the exact failure
  // this whole experiment is about. A model with no conversation history
  // remembers only what we hand it, so the file IS the memory.
  attach(path) {
    this.path = path;
    try {
      const prior = JSON.parse(readFileSync(path, "utf8"));
      if (Array.isArray(prior?.attempts)) this.attempts = prior.attempts;
    } catch {
      /* first run for this problem */
    }
    return this.attempts.length;
  }
  save() {
    if (!this.path) return;
    try {
      writeFileSync(this.path, JSON.stringify({ attempts: this.attempts }, null, 1), "utf8");
    } catch {
      /* never take the run down over a log write */
    }
  }
  best(k) {
    return this.attempts.filter((a) => a.valid).sort((a, b) => b.score - a.score).slice(0, k);
  }
  worst(k) {
    return this.attempts.filter((a) => a.valid).sort((a, b) => a.score - b.score).slice(0, k);
  }
  /** Every technique that has appeared at all, so the untried set is derivable. */
  seenTechniques() {
    const seen = new Set();
    for (const a of this.attempts) for (const t of a.tags || []) seen.add(t);
    return seen;
  }
  failures() {
    const counts = new Map();
    for (const a of this.attempts) {
      if (a.valid) continue;
      const kind = failureKind(a.reason);
      const cur = counts.get(kind) || { n: 0, tags: new Map() };
      cur.n++;
      for (const t of a.tags || []) cur.tags.set(t, (cur.tags.get(t) || 0) + 1);
      counts.set(kind, cur);
    }
    return [...counts.entries()].sort((a, b) => b[1].n - a[1].n);
  }
  /** Mean and best score per technique: the actual evidence about which directions pay. */
  approachScores() {
    const byTag = new Map();
    for (const a of this.attempts) {
      for (const t of a.tags || []) {
        const cur = byTag.get(t) || { n: 0, sum: 0, best: 0, failed: 0 };
        cur.n++;
        if (a.valid) {
          cur.sum += a.score;
          cur.best = Math.max(cur.best, a.score);
        } else cur.failed++;
        byTag.set(t, cur);
      }
    }
    return [...byTag.entries()].filter(([, v]) => v.n >= 2).sort((a, b) => b[1].best - a[1].best);
  }
}

/**
 * Hand each agent in a generation a DIFFERENT job.
 *
 * Plain parallelism failed because every worker got an identical prompt and an
 * identically stale log, so they re-derived the same idea — measured, six
 * workers finished within 55 seconds having all seen an empty archive. The fix
 * is not to abandon parallelism but to remove the ambiguity: if agent A is told
 * to push the leading technique and agent B is told to try something never
 * attempted, they cannot collide.
 *
 * Assignments are drawn from the evidence, so a generation always covers:
 * exploit the leader, repair the dominant failure, and explore untried ground.
 */
export function assignments(archive, n, { target } = {}) {
  const out = [];
  const scored = archive.approachScores();
  const alive = scored.filter(([, v]) => v.failed < v.n);
  const untried = ALL_TECHNIQUES.filter((t) => !archive.seenTechniques().has(t));
  const failures = archive.failures();

  // 1. Exploit: push whatever currently leads.
  if (alive.length) {
    out.push({
      mode: "EXPLOIT",
      technique: alive[0][0],
      brief: `Push "${alive[0][0]}" further — it leads at ${fmt(alive[0][1].best)}. Do not switch technique; make this one better.`
    });
  }

  // 2. Repair: kill the failure mode costing the most attempts.
  if (failures.length && failures[0][1].n >= 2) {
    out.push({
      mode: "REPAIR",
      technique: alive[0]?.[0] || "any",
      brief: `The most expensive failure is "${failures[0][0]}" (${failures[0][1].n} attempts lost). Your job is to produce a valid answer that cannot fail that way, even at some cost to the score.`
    });
  }

  // 3+. Explore: untried techniques first, then second-tier ones that have not
  // been pushed. Diversity is the point of running several at once.
  for (const t of untried) {
    if (out.length >= n) break;
    out.push({
      mode: "EXPLORE",
      technique: t,
      brief: `Nobody has tried "${t}" on this problem. Build the attempt around it. A weak score here is still useful — it closes off a branch.`
    });
  }
  for (const [t, v] of alive.slice(1)) {
    if (out.length >= n) break;
    out.push({
      mode: "EXPLORE",
      technique: t,
      brief: `"${t}" reached ${fmt(v.best)} but was not pushed hard. Take it further than the log shows.`
    });
  }

  // Cold start: nothing to assign from, so spread across distinct techniques
  // rather than letting every agent default to the same instinct.
  while (out.length < n) {
    const t = ALL_TECHNIQUES[out.length % ALL_TECHNIQUES.length];
    out.push({
      mode: "EXPLORE",
      technique: t,
      brief: `No evidence exists yet. Build your attempt around "${t}" so this generation covers different ground.`
    });
  }
  return out.slice(0, n);
}

export function assignmentBlock(assignment) {
  if (!assignment) return "";
  return (
    `\n\nYOUR ASSIGNMENT THIS ROUND: ${assignment.mode} — ${assignment.technique}\n` +
    `${assignment.brief}\n` +
    `Other agents are working the same problem right now with DIFFERENT assignments, and every ` +
    `result lands in the shared log. Do not hedge toward what they might be doing — cover your ` +
    `own ground thoroughly. A decisive result on your assignment, even a negative one, is worth ` +
    `more to the group than a cautious duplicate.`
  );
}

export function archiveBlock(archive, { target } = {}) {
  // Say so explicitly when there is nothing to report. Returning "" left the
  // model with no statement about the log at all, and it filled the silence:
  // measured, 5 of 6 attempts launched against an empty archive still wrote
  // "the log shows previous attempts failed due to…" and named failure modes
  // that had never occurred. Fabricated citations are worse than no citations,
  // because they are indistinguishable from real learning.
  if (archive.total < 2) {
    return (
      `\n\nEXPERIMENT LOG: EMPTY. ${archive.total === 0 ? "No attempt has been made yet." : "Only one attempt so far."} ` +
      `You have NO evidence about what works on this problem. ` +
      `Do not claim the log shows anything — say plainly that you are working without prior data, ` +
      `and pick an approach on first principles.`
    );
  }
  const L = [`\n\nEXPERIMENT LOG — ${archive.total} attempts so far on this problem.`];

  const best = archive.best(5);
  if (best.length) {
    L.push(`\nBest scores, and what each program did:`);
    for (const a of best) L.push(`  ${fmt(a.score)}   ${a.tags.join(" + ")}`);
  }

  // The reasoning that produced the leader, not just its label. "annealing
  // scored 2.589" is a fact; the plan that got there is something to build on
  // or argue with, and it is the only way a later candidate can tell a
  // well-reasoned win from a lucky one.
  // Reasoning, not just outcomes.
  //
  // Measured: 21 attempts stored with their reasoning, and exactly ONE was ever
  // rendered. The model could see THAT a technique failed but never what the
  // author was thinking when they tried it — so a line of reasoning that had
  // already been explored looked brand new. Show the thinking behind the top
  // performers and, more importantly, behind the failures.
  const withReasoning = best.filter((a) => a.analysis && a.analysis.length > 20).slice(0, 3);
  if (withReasoning.length) {
    L.push(`\nTHE THINKING BEHIND THE BEST ATTEMPTS — build on these, or find what they missed:`);
    for (const a of withReasoning) {
      L.push(`\n  [${fmt(a.score)} — ${a.tags.join(" + ")}]`);
      L.push(`  "${clip(a.analysis, 420)}"`);
    }
  }

  const failedReasoning = archive.attempts
    .filter((a) => !a.valid && a.analysis && a.analysis.length > 20)
    .slice(-2)
    .reverse();
  if (failedReasoning.length) {
    L.push(`\nTHE THINKING BEHIND RECENT FAILURES — these ideas sounded right and did not work:`);
    for (const a of failedReasoning) {
      L.push(`\n  [FAILED: ${String(a.reason).slice(0, 60)} — ${a.tags.join(" + ")}]`);
      L.push(`  "${clip(a.analysis, 380)}"`);
    }
  }

  const bestSet = new Set(best);
  const worst = archive.worst(3).filter((w) => !bestSet.has(w));
  if (worst.length) {
    L.push(`\nValid but weak — these ran fine and still scored badly:`);
    for (const a of worst) L.push(`  ${fmt(a.score)}   ${a.tags.join(" + ")}`);
  }

  const approaches = archive.approachScores();
  if (approaches.length) {
    L.push(`\nBy technique (tried >=2 times):`);
    for (const [tag, v] of approaches.slice(0, 8)) {
      const mean = v.n - v.failed > 0 ? v.sum / (v.n - v.failed) : 0;
      L.push(`  ${tag.padEnd(20)} best ${fmt(v.best)}  mean ${fmt(mean)}  ${v.failed}/${v.n} invalid`);
    }
  }

  // Failures get the most space on purpose. A technique that has never once
  // produced a valid answer is the single most actionable fact in the log, and
  // aggregate counts alone bury it — "3x two items overlapped" does not tell a
  // candidate that every gradient-based attempt has failed outright.
  const deadEnds = archive.approachScores().filter(([, v]) => v.failed === v.n);
  if (deadEnds.length) {
    L.push(`\nDEAD ENDS — techniques that have NEVER produced a valid answer. Do not use these:`);
    for (const [tag, v] of deadEnds) L.push(`  ${tag.padEnd(20)} ${v.n}/${v.n} attempts invalid`);
  }

  const failures = archive.failures();
  if (failures.length) {
    L.push(`\nHow attempts have FAILED — ${archive.attempts.filter((a) => !a.valid).length} of ${archive.total} attempts:`);
    for (const [kind, v] of failures.slice(0, 6)) {
      const worstTags = [...v.tags.entries()].sort((a, b) => b[1] - a[1]).slice(0, 2).map(([t]) => t);
      L.push(`  ${String(v.n).padStart(2)}x  ${kind}${worstTags.length ? `   (mostly: ${worstTags.join(", ")})` : ""}`);
    }
  }

  // The most recent failures, individually. Aggregates say what keeps going
  // wrong; the specific last few say what the search is doing wrong RIGHT NOW,
  // which is what the next candidate has to avoid.
  const recentFails = archive.attempts.filter((a) => !a.valid).slice(-4).reverse();
  if (recentFails.length) {
    L.push(`\nMost recent failures, exactly as the verifier reported them:`);
    for (const a of recentFails) L.push(`  ${a.tags.join(" + ")}  ->  ${String(a.reason).slice(0, 80)}`);
  }

  // Changes that made things WORSE, with the reasoning behind them.
  //
  // Knowing that annealing peaks at 2.589 does not stop the next attempt making
  // the same losing edit. Measured: of four scratchpad rounds in one attempt,
  // two regressed — one to a timeout, one to a lower score — so roughly half of
  // the model's own "improvements" cost it ground. These are the specific moves
  // to not repeat.
  const regressions = archive.attempts.filter((a) => a.regressed && a.parentScore != null).slice(-3).reverse();
  if (regressions.length) {
    L.push(`\nCHANGES THAT MADE IT WORSE — do not repeat these edits:`);
    for (const a of regressions) {
      const outcome = a.valid ? `dropped to ${fmt(a.score)} from ${fmt(a.parentScore)}` : `broke it entirely (${String(a.reason).slice(0, 50)})`;
      L.push(`  ${a.tags.join(" + ")}: ${outcome}`);
      if (a.analysis) L.push(`     its reasoning was: "${clip(a.analysis, 220)}"`);
    }
  }

  const untried = ALL_TECHNIQUES.filter((t) => !archive.seenTechniques().has(t));
  if (untried.length) {
    L.push(`\nNEVER TRIED on this problem — one of these may be the move nobody has made:`);
    L.push(`  ${untried.join(", ")}`);
  }

  // Explicit self-interrogation. Handing over a log is not the same as reading
  // it: without being told what to ask, the model summarises the log back and
  // then writes whatever it was going to write anyway. These are the questions
  // that turn evidence into a decision.
  const topScore = best[0]?.score ?? 0;
  const gap = target ? target - topScore : null;
  L.push(
    `\nBEFORE WRITING ANY CODE, work through these:\n` +
      (gap !== null
        ? `  1. The gap to close is ${fmt(gap)} (best so far ${fmt(topScore)}, target ${fmt(target)}). ` +
          `Where is that gap physically? Which part of the current best configuration is wasting space?\n`
        : `  1. Where is the current best configuration wasting the objective?\n`) +
      `  2. Which technique in the log has the best ceiling, and has it actually been pushed to that ceiling — ` +
      `or did it merely get tried once and get lucky?\n` +
      `  3. Which failure mode is costing the most attempts, and what is the specific code change that removes it?\n` +
      `  4. What has NOT been tried at all? Name it, and say why it might beat the leader.\n` +
      `  5. Commit: are you pushing the leading technique further, or trying something different? Say which, then do it.\n` +
      `\nBe optimistic and concrete: assume the gap IS closable and your job is to find the specific move that closes it. ` +
      `Do not re-propose an approach the log already shows is weak, and do not settle for matching the current best.`
  );
  return L.join("\n");
}
