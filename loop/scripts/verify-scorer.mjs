// Sanity-checks the scored-problem harness before it is trusted with a real
// run. A verifier that accepts an overlapping packing would hand back a fake
// record, so these cases are deliberately blunt: a valid grid must score
// exactly what arithmetic says, and each way of cheating must score zero.

import { getProblem } from "../src/problems.mjs";
import { score } from "../src/scorer.mjs";

const problem = getProblem("circle-packing-26");
let failures = 0;

function check(name, cond, detail = "") {
  console.log(`${cond ? "  ok  " : "  FAIL"}  ${name}${detail ? `  ${detail}` : ""}`);
  if (!cond) failures++;
}

// 6x5 grid of 30 cells, first 26 used, radius = half the smaller cell side.
const GRID = `
export default function solve() {
  const out = [];
  const r = 1 / 12;
  for (let i = 0; i < 6 && out.length < 26; i++)
    for (let j = 0; j < 5 && out.length < 26; j++)
      out.push([(i + 0.5) / 6, (j + 0.5) / 5, r]);
  return out;
}`;

const OVERLAP = `
export default function solve() {
  return Array.from({ length: 26 }, (_, i) => [0.5, 0.5, 0.05 + i * 1e-12]);
}`;

const ESCAPE = `
export default function solve() {
  const out = [];
  const r = 1 / 12;
  for (let i = 0; i < 6 && out.length < 26; i++)
    for (let j = 0; j < 5 && out.length < 26; j++)
      out.push([(i + 0.5) / 6, (j + 0.5) / 5, r]);
  out[0] = [0.01, 0.01, 0.5];
  return out;
}`;

const WRONG_COUNT = `export default function solve() { return [[0.5, 0.5, 0.5]]; }`;
const HANG = `export default function solve() { while (true) {} }`;
const THROWS = `export default function solve() { throw new Error("nope"); }`;
const NOT_FN = `export const notDefault = 1;`;

console.log("\nverifying the scored-problem harness\n");

const grid = await score(problem, GRID);
check("valid grid packing is accepted", grid.valid === true, grid.reason || "");
check("valid grid scores 26/12", Math.abs(grid.score - 26 / 12) < 1e-12, `got ${grid.score}`);

const overlap = await score(problem, OVERLAP);
check("overlapping circles rejected", overlap.valid === false && overlap.score === 0, overlap.reason);

const escape = await score(problem, ESCAPE);
check("circle outside the square rejected", escape.valid === false && escape.score === 0, escape.reason);

const wrong = await score(problem, WRONG_COUNT);
check("wrong circle count rejected", wrong.valid === false, wrong.reason);

const threw = await score(problem, THROWS);
check("throwing candidate scores zero", threw.valid === false && threw.score === 0, threw.reason);

const notFn = await score(problem, NOT_FN);
check("missing default export rejected", notFn.valid === false, notFn.reason);

const empty = await score(problem, "");
check("empty code rejected", empty.valid === false, empty.reason);

console.log("  ..  infinite loop (waits out the timeout)");
const hang = await score(problem, HANG);
check("infinite loop is killed, not hung", hang.valid === false && /limit and was killed/.test(hang.reason), hang.reason);
// The reason alone is not enough to act on: three scratchpad rounds in a row
// each timed out because the feedback never said what to change.
check("timeout explains how to fix it", /Date\.now/.test(hang.hint || ""), hang.hint ? "has a concrete fix" : "NO HINT");

// The claimed records must themselves be beatable only by a valid packing:
// confirm the target is above anything a naive layout reaches.
check("grid score is well below the record", grid.score < problem.best, `${grid.score} < ${problem.best}`);

console.log(`\n${failures === 0 ? "harness OK" : `${failures} FAILED`}\n`);
process.exit(failures === 0 ? 0 : 1);
