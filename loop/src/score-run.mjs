// Executes ONE candidate program for a scored problem and prints a single JSON
// result. Runs as a separate child process with a hard timeout, because these
// candidates are optimisers written by a model: infinite loops and runaway
// allocation are normal failure modes, not edge cases.
//
// The verifier is imported HERE, from problems.mjs, rather than being handed to
// the candidate. The candidate returns data and never sees the checker, so it
// cannot report its own score.

import { pathToFileURL } from "node:url";
import { getProblem } from "./problems.mjs";

function out(o) {
  process.stdout.write(JSON.stringify(o));
}

async function main() {
  const [, , solutionPath, problemId] = process.argv;

  let problem;
  try {
    problem = getProblem(problemId);
  } catch (e) {
    out({ valid: false, score: 0, reason: "bad_problem:" + e.message });
    return;
  }

  let mod;
  try {
    mod = await import(pathToFileURL(solutionPath).href);
  } catch (e) {
    out({ valid: false, score: 0, reason: "import:" + String(e.message).slice(0, 300) });
    return;
  }

  const fn = mod.default ?? mod.solve ?? mod.pack;
  if (typeof fn !== "function") {
    out({ valid: false, score: 0, reason: "no_exported_function" });
    return;
  }

  const started = Date.now();
  let result;
  try {
    result = await fn(problem.params);
  } catch (e) {
    out({ valid: false, score: 0, reason: "threw:" + String(e && e.message).slice(0, 300) });
    return;
  }
  const runMs = Date.now() - started;

  try {
    const v = problem.verify(result);
    out({ ...v, runMs });
  } catch (e) {
    out({ valid: false, score: 0, reason: "verify_crash:" + String(e && e.message).slice(0, 300), runMs });
  }
}

main();
