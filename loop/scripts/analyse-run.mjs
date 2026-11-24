// Reads an evolve run's JSON and answers the only questions that matter:
// did the search actually climb, or did one lucky first draw hold the whole
// run? and did recalled tactics correlate with better candidates?
//
// Kept separate from evolve.mjs on purpose. The runner reports a headline; a
// headline is easy to read as progress when the underlying series is flat, and
// this experiment has already produced one number (2.42 -> 2.49) that looked
// like learning and was just a rising maximum over random draws.
//
//   node scripts/analyse-run.mjs                    # newest run
//   node scripts/analyse-run.mjs results/evolve-...json

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const dir = "results";
const explicit = process.argv[2];
const file =
  explicit ||
  join(
    dir,
    readdirSync(dir)
      .filter((f) => f.startsWith("evolve-") && f.endsWith(".json"))
      .sort()
      .pop() || ""
  );

const data = JSON.parse(readFileSync(file, "utf8"));
const { meta, result, history, tactics } = data;

const valid = history.filter((h) => h.valid);
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);

console.log(`\n${file}`);
console.log(`${meta.label}`);
console.log(`${meta.model} @ ${meta.effort}  ${meta.opts.evals} evals, ${meta.opts.workers} workers, ${meta.elapsedMin} min\n`);

console.log(`best              ${result.bestScore.toFixed(9)}`);
console.log(`best known        ${result.bestKnown.toFixed(9)}`);
console.log(`reached           ${((100 * result.bestScore) / result.bestKnown).toFixed(1)}% of the record`);
console.log(`valid             ${valid.length}/${history.length}  (${((100 * valid.length) / history.length).toFixed(0)}%)`);
console.log(`tactics learned   ${tactics.length}`);

// Did it climb? Split the VALID candidates in half and compare. The running
// maximum always rises, so it says nothing; the mean of fresh candidates is
// what moves if the search or the memory is actually helping.
const half = Math.floor(valid.length / 2);
if (half >= 2) {
  const early = valid.slice(0, half).map((h) => h.score);
  const late = valid.slice(half).map((h) => h.score);
  const delta = mean(late) - mean(early);
  console.log(`\nmean candidate quality`);
  console.log(`  first half      ${mean(early).toFixed(6)}  (n=${early.length})`);
  console.log(`  second half     ${mean(late).toFixed(6)}  (n=${late.length})`);
  console.log(`  change          ${delta >= 0 ? "+" : ""}${delta.toFixed(6)}  ${delta > 0.05 ? "<- improving" : delta < -0.05 ? "<- degrading" : "<- flat"}`);
}

// Tactic effect. Not a controlled comparison — tactics accumulate over time, so
// this is confounded with whatever else changes across the run. It is a
// direction to check, not a result to quote.
const withT = valid.filter((h) => h.tacticsUsed > 0).map((h) => h.score);
const noT = valid.filter((h) => h.tacticsUsed === 0).map((h) => h.score);
if (withT.length && noT.length) {
  console.log(`\nwith tactics recalled   mean ${mean(withT).toFixed(6)}  (n=${withT.length})`);
  console.log(`without tactics         mean ${mean(noT).toFixed(6)}  (n=${noT.length})`);
  console.log(`  (confounded with time — tactics only exist later in the run)`);
}

// Where the budget went.
const reasons = {};
for (const h of history) if (!h.valid) reasons[h.reason || "?"] = (reasons[h.reason || "?"] || 0) + 1;
const sorted = Object.entries(reasons).sort((a, b) => b[1] - a[1]);
if (sorted.length) {
  console.log(`\nfailure modes`);
  for (const [r, c] of sorted.slice(0, 8)) console.log(`  ${String(c).padStart(3)}  ${r.slice(0, 70)}`);
}

const provErr = history.filter((h) => h.providerError).length;
if (provErr) console.log(`\n  ${provErr} of ${history.length} evals lost to provider errors, not bad candidates`);

// Did mutation beat its parent? This is the direct test of whether the search
// operator works at all, independent of memory.
const mutations = valid.filter((h) => h.fromParent != null);
if (mutations.length) {
  const better = mutations.filter((h) => h.score > h.fromParent).length;
  console.log(`\nmutations that beat their parent   ${better}/${mutations.length}  (${((100 * better) / mutations.length).toFixed(0)}%)`);
  if (better / mutations.length < 0.2)
    console.log(`  <- the search operator is not working; mutations mostly destroy the parent`);
}

console.log(`\nscore series (valid only)`);
console.log("  " + valid.map((h) => h.score.toFixed(2)).join(" "));

if (tactics.length) {
  console.log(`\ntactics learned`);
  tactics.forEach((t, i) => console.log(`  ${i + 1}. [used ${t.useCount}] ${String(t.strategy).replace(/\s+/g, " ").slice(0, 110)}`));
}
console.log();
