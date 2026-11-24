// MAP-Elites: a population organised by BEHAVIOUR, not just by score.
//
// A flat top-N list collapses. Every parent is drawn from the same handful of
// near-identical high scorers, so the search stops exploring and starts
// polishing — measured here as evaluations 1, 3 and 4 all returning exactly
// 2.616693189, the seed value, unchanged.
//
// MAP-Elites fixes that by carving the space into cells along behavioural
// dimensions and keeping the best program IN EACH CELL. A short greedy program
// and a long annealing one occupy different cells, so both survive even though
// one scores higher. That preserves the raw material for recombination.
//
// Dimensions follow OpenEvolve's defaults (feature_dimensions:
// ["complexity", "diversity"], feature_bins: 10):
//
//   complexity — code length. Separates terse constructions from elaborate
//                optimisers, which are genuinely different strategies here.
//   diversity  — mean character-level distance to a reference sample of the
//                archive. Separates "unlike anything else we have" from
//                "another variation on the leader".

const BINS = 10;
const DIVERSITY_REFERENCE_SIZE = 20;

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);

// Fallback signature when no tagger is supplied, so the grid still works
// standalone. Crude on purpose: real runs pass the archive's technique tagger.
function defaultTagger(code) {
  return String(code || "").length > 4000 ? "large" : "small";
}

/** Cheap character-frequency distance in [0,1]. Full edit distance is too slow to run per insert. */
function distance(a = "", b = "") {
  if (!a || !b) return 1;
  const freq = (s) => {
    const f = new Map();
    for (const ch of s) f.set(ch, (f.get(ch) || 0) + 1);
    return f;
  };
  const fa = freq(a);
  const fb = freq(b);
  const keys = new Set([...fa.keys(), ...fb.keys()]);
  let diff = 0;
  let total = 0;
  for (const k of keys) {
    const x = fa.get(k) || 0;
    const y = fb.get(k) || 0;
    diff += Math.abs(x - y);
    total += Math.max(x, y);
  }
  return total ? diff / total : 1;
}

export class MapElites {
  /**
   * @param {number} bins per-dimension bin count
   * @param {number} capacity hard cap on stored programs, so memory cannot grow without bound
   */
  /**
   * @param {(code: string) => string} tagger maps a program to its behaviour
   *   signature. Injected rather than imported so the grid stays testable and
   *   problem-agnostic; evolve.mjs passes the archive's technique tagger.
   */
  constructor({ bins = BINS, capacity = 200, tagger = defaultTagger } = {}) {
    this.bins = bins;
    this.capacity = capacity;
    this.tagger = tagger;
    /** @type {Map<string, object>} cell key -> elite program */
    this.cells = new Map();
    // Observed complexity range, so bins adapt instead of assuming a scale.
    // OpenEvolve normalises with adaptive statistics for the same reason.
    this.minLen = Infinity;
    this.maxLen = 0;
  }

  get size() {
    return this.cells.size;
  }

  get members() {
    return [...this.cells.values()].sort((a, b) => b.score - a.score);
  }

  get best() {
    return this.members[0] || null;
  }

  get bestScore() {
    return this.best?.score ?? 0;
  }

  /** Reference programs used to judge how unlike the archive a candidate is. */
  #reference() {
    const all = [...this.cells.values()];
    if (all.length <= DIVERSITY_REFERENCE_SIZE) return all;
    const step = all.length / DIVERSITY_REFERENCE_SIZE;
    return Array.from({ length: DIVERSITY_REFERENCE_SIZE }, (_, i) => all[Math.floor(i * step)]);
  }

  #features(member) {
    const len = (member.code || "").length;
    this.minLen = Math.min(this.minLen, len);
    this.maxLen = Math.max(this.maxLen, len);

    // Complexity on an ABSOLUTE log scale, not min-max over what we have seen.
    //
    // The old normalisation measured each member against a range that member
    // had just redefined, so any new longest program scored exactly 1.0 and any
    // new shortest exactly 0.0. Since programs grow over a run, that pinned the
    // dimension to the top bin: replaying this project's own archive put 44 of
    // 50 programs into complexity bins 7-9. It recorded "am I the longest so
    // far", which is not a behaviour.
    //
    // A fixed frame makes the value mean the same thing on insert 1 and insert
    // 200. Log because the interesting difference between 800 and 3,000
    // characters is far larger than between 18,000 and 20,000.
    const complexity = clamp01(Math.log(Math.max(len, 1) / 500) / Math.log(50));

    // Behaviour is the TECHNIQUE SIGNATURE, not character statistics.
    //
    // Character-frequency distance between two JavaScript programs sits in a
    // narrow band because all JavaScript uses the same characters in similar
    // proportions: six of the ten diversity bins were unreachable in practice.
    // The technique tags already computed for the archive separate the same 50
    // programs into 30 distinct signatures, and they mean something a reader
    // can act on — annealing-plus-repair really is a different approach from
    // relaxation-plus-greedy.
    const signature = this.tagger(member.code || "");

    return { complexity, signature };
  }

  #cellKey({ complexity, signature }) {
    // Coarse complexity bins deliberately: the signature carries the
    // discriminating power, and finer length bins would split one approach
    // across several cells and dilute selection pressure.
    const b = Math.max(0, Math.min(4, Math.floor(complexity * 5)));
    return `${signature}#${b}`;
  }

  /**
   * Insert a program. Returns what happened, so the caller can report whether
   * the search is still finding new behaviour or has saturated the grid.
   */
  insert(member) {
    // Exact duplicates first, before features are computed.
    //
    // The diversity dimension is measured against the archive, so it DRIFTS as
    // the archive grows: re-inserting identical code produced a different
    // diversity value and landed in a second cell. Two cells holding the same
    // program is the opposite of what the grid is for.
    const fingerprint = String(member.code || "").replace(/\s+/g, " ").trim();
    if (fingerprint) {
      for (const [key, sitting] of this.cells) {
        if (String(sitting.code || "").replace(/\s+/g, " ").trim() !== fingerprint) continue;
        if (member.score > sitting.score) {
          this.cells.set(key, { ...member, features: sitting.features, cell: key });
          return { outcome: "replaced-elite", cell: key, features: sitting.features, previous: sitting.score };
        }
        return { outcome: "rejected-duplicate", cell: key, features: sitting.features, incumbent: sitting.score };
      }
    }

    const features = this.#features(member);
    const key = this.#cellKey(features);
    const sitting = this.cells.get(key);

    if (!sitting) {
      this.cells.set(key, { ...member, features, cell: key });
      this.#evict();
      return { outcome: "new-cell", cell: key, features };
    }
    if (member.score > sitting.score) {
      this.cells.set(key, { ...member, features, cell: key });
      return { outcome: "replaced-elite", cell: key, features, previous: sitting.score };
    }
    // Deliberately kept out. A worse program in an occupied cell adds nothing:
    // that behaviour is already represented by something better.
    return { outcome: "rejected", cell: key, features, incumbent: sitting.score };
  }

  /** Drop the weakest cells if the grid outgrows its cap. */
  #evict() {
    if (this.cells.size <= this.capacity) return;
    const sorted = [...this.cells.entries()].sort((a, b) => a[1].score - b[1].score);
    const drop = this.cells.size - this.capacity;
    for (let i = 0; i < drop; i++) this.cells.delete(sorted[i][0]);
  }

  /**
   * Sample a parent. Mirrors OpenEvolve's mixture
   * (exploitation 0.7 / exploration 0.2 / elite 0.1): mostly a strong program,
   * sometimes an unusual one, occasionally the outright best.
   */
  sample() {
    const all = this.members;
    if (!all.length) return null;
    const r = Math.random();
    if (r < 0.1) return all[0];
    if (r < 0.3) {
      // Exploration: draw from the most behaviourally unusual cells, which is
      // the whole reason the grid exists.
      // "Unusual" now means a rare technique signature rather than a high
      // character-distance score: pick from the approaches least represented in
      // the grid, which is what actually moves the search off one hill.
      const rarity = new Map();
      for (const m of all) {
        const s = m.features?.signature ?? "?";
        rarity.set(s, (rarity.get(s) || 0) + 1);
      }
      const odd = all
        .slice()
        .sort((a, b) => (rarity.get(a.features?.signature ?? "?") ?? 9) - (rarity.get(b.features?.signature ?? "?") ?? 9));
      return odd[Math.floor(Math.random() * Math.min(5, odd.length))];
    }
    // Exploitation, rank-weighted so one lineage cannot monopolise the search.
    const weights = all.map((_, i) => 1 / (i + 1));
    const total = weights.reduce((a, b) => a + b, 0);
    let pick = Math.random() * total;
    for (let i = 0; i < all.length; i++) {
      pick -= weights[i];
      if (pick <= 0) return all[i];
    }
    return all[0];
  }

  /** Top performers plus deliberately different ones, for the prompt. */
  inspirations(topN = 3, diverseN = 2) {
    const all = this.members;
    const top = all.slice(0, topN);
    const rest = all.slice(topN);
    // Show the model approaches UNLIKE the leaders, so the prompt carries real
    // alternatives to combine rather than three variations on one idea.
    const leadSigs = new Set(top.map((m) => m.features?.signature));
    const diverse = rest.filter((m) => !leadSigs.has(m.features?.signature)).slice(0, diverseN);
    return { top, diverse };
  }

  /** One line describing grid occupancy, for the run log. */
  summary() {
    const occupied = this.cells.size;
    const totalCells = this.bins * this.bins;
    const scores = this.members.map((m) => m.score);
    return (
      `${occupied}/${totalCells} cells occupied` +
      (scores.length ? `, scores ${scores[scores.length - 1].toFixed(4)}–${scores[0].toFixed(4)}` : "")
    );
  }
}
