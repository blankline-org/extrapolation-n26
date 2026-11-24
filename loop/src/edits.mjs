// Search/replace edits against a working program.
//
// Why this exists: every turn used to rewrite the whole program from nothing.
// The failure modes that produces are not subtle and we measured all of them —
// a 22,104 character program truncated mid-function at the token ceiling, a
// round returning `Invalid left-hand side in assignment`, another returning
// `not an array`. None of those are search failures. They are the cost of
// regenerating working scaffolding in order to change twenty lines of it.
//
// AlphaEvolve does not have this failure mode: code is marked with evolvable
// regions and the model emits diffs, so the parts that already work are never
// re-derived. This is that idea, in the smallest form that fits here.
//
// The format is the widely used SEARCH/REPLACE block, which models emit
// reliably without special training:
//
//   <<<<<<< SEARCH
//   const T = 240000;
//   =======
//   const T = 510000;
//   >>>>>>> REPLACE
//
// Matching is exact and literal. A fuzzy match that silently picks the wrong
// site would corrupt a working program in a way the score cannot diagnose,
// which is far worse than a rejected edit: a rejected edit is reported back and
// retried, a mis-applied one is scored and archived as a real result.

const BLOCK =
  /<{5,}\s*SEARCH\s*\n([\s\S]*?)\n?={5,}\s*\n([\s\S]*?)\n?>{5,}\s*REPLACE/g;

/**
 * Pull every SEARCH/REPLACE block out of a model response.
 * Returns [] when the response contains none, which is the signal to fall back
 * to whole-program extraction.
 */
export function extractEdits(text) {
  if (!text) return [];
  const edits = [];
  BLOCK.lastIndex = 0;
  let m;
  while ((m = BLOCK.exec(text)) !== null) {
    edits.push({ search: m[1], replace: m[2] });
  }
  return edits;
}

/**
 * Apply edits to `source` in order.
 *
 * Returns { code, applied, failed }. `failed` carries the edits whose search
 * text was not found, or was found more than once — both are reported back to
 * the model rather than guessed at, because an ambiguous match is exactly the
 * case where picking one silently produces a plausible-looking wrong program.
 */
export function applyEdits(source, edits) {
  let code = source;
  const applied = [];
  const failed = [];

  for (const edit of edits) {
    const search = edit.search;

    // An empty search means "prepend", which is the one case where matching
    // does not apply. Rare, but models do use it to add a helper.
    if (!search.trim()) {
      code = `${edit.replace}\n${code}`;
      applied.push(edit);
      continue;
    }

    const first = code.indexOf(search);
    if (first === -1) {
      // Retry ignoring indentation differences only — leading whitespace is the
      // one thing models reproduce unreliably, and normalising it cannot select
      // a different site the way a general fuzzy match could.
      const loose = findByTrimmedLines(code, search);
      if (loose === null) {
        failed.push({ ...edit, reason: "search text not found" });
        continue;
      }
      code = code.slice(0, loose.start) + edit.replace + code.slice(loose.end);
      applied.push(edit);
      continue;
    }

    if (code.indexOf(search, first + 1) !== -1) {
      failed.push({ ...edit, reason: "search text appears more than once — include more context to make it unique" });
      continue;
    }

    code = code.slice(0, first) + edit.replace + code.slice(first + search.length);
    applied.push(edit);
  }

  return { code, applied, failed };
}

// Locate a block by comparing lines with their indentation stripped. Returns
// character offsets into `source`, or null. Deliberately requires the whole
// block to match line for line: partial matching is how the wrong site gets
// chosen.
function findByTrimmedLines(source, search) {
  const srcLines = source.split("\n");
  const wanted = search.split("\n").map((l) => l.trim());
  if (!wanted.length) return null;

  for (let i = 0; i + wanted.length <= srcLines.length; i++) {
    let hit = true;
    for (let j = 0; j < wanted.length; j++) {
      if (srcLines[i + j].trim() !== wanted[j]) { hit = false; break; }
    }
    if (!hit) continue;

    let start = 0;
    for (let k = 0; k < i; k++) start += srcLines[k].length + 1;
    let end = start;
    for (let k = 0; k < wanted.length; k++) end += srcLines[i + k].length + 1;
    return { start, end: end - 1 };
  }
  return null;
}

/**
 * Human-readable report for the model when edits do not apply, so the next turn
 * can correct itself instead of guessing why nothing changed.
 */
export function describeFailures(failed) {
  if (!failed.length) return "";
  return failed
    .map((f, i) => {
      const head = f.search.split("\n").slice(0, 3).join("\n");
      return `EDIT ${i + 1} REJECTED (${f.reason}):\n${head}${f.search.split("\n").length > 3 ? "\n  ..." : ""}`;
    })
    .join("\n\n");
}
