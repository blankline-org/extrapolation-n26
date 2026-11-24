// The task suite. Every task is a tiny, self-contained function graded by hidden
// tests. The catch: this fictional "repository" enforces three non-obvious house
// conventions the model cannot know cold. A naive solution violates them and
// fails; the only way to learn them is from the failing tests (reflection), which
// is exactly the signal the memory loop is supposed to capture and reuse.
//
//   C1 (wrap)      every successful return is { ok: true, value: <result> }
//   C2 (one-based) any position/index is 1-based; 0 means "not found"
//   C3 (strict)    invalid input throws new Error("E_INVALID")
//
// Each task lists which conventions it exercises (metadata, never shown to the
// model). `solution` is the correct house-style impl; `coldSolution` is the naive
// convention-violating impl. Expected outputs are DERIVED from `solution`, so the
// answer key is defined exactly once. The mock provider uses these to simulate a
// learner; the real model never sees them.

export const CONVENTIONS = {
  C1: "Wrap every successful return as an object { ok: true, value: <result> }.",
  C2: "Report any array position or index as 1-based (first element is position 1); return 0 to mean 'not found'.",
  C3: "For invalid input (wrong type, empty when a value is required, index out of range, or divide by zero) throw new Error(\"E_INVALID\")."
};

function T(id, fnName, prompt, conventions, solution, coldSolution, args) {
  return { id, fnName, prompt, conventions, solution, coldSolution, args };
}

export const TRAIN = [
  T("t01", "sumList", "Return the sum of an array of numbers.", ["C1"],
    function sumList(a) { return { ok: true, value: a.reduce((x, y) => x + y, 0) }; },
    function sumList(a) { return a.reduce((x, y) => x + y, 0); },
    [[[1, 2, 3]], [[]], [[10, -4, 2]]]),

  T("t02", "maxList", "Return the largest number in a non-empty array.", ["C1"],
    function maxList(a) { return { ok: true, value: Math.max(...a) }; },
    function maxList(a) { return Math.max(...a); },
    [[[3, 7, 2]], [[5]], [[-1, -9, -3]]]),

  T("t03", "countPositives", "Return how many numbers in the array are greater than zero.", ["C1"],
    function countPositives(a) { return { ok: true, value: a.filter((x) => x > 0).length }; },
    function countPositives(a) { return a.filter((x) => x > 0).length; },
    [[[-1, 2, 3, -4]], [[]], [[5, 5]]]),

  T("t04", "firstIndexOf", "Return the position of the first occurrence of target in the array, or report not-found.", ["C1", "C2"],
    function firstIndexOf(a, t) { const i = a.indexOf(t); return { ok: true, value: i < 0 ? 0 : i + 1 }; },
    function firstIndexOf(a, t) { return a.indexOf(t); },
    [[[5, 6, 7], 6], [[5, 6, 7], 9], [[1, 2, 3], 1]]),

  T("t05", "positionOfMax", "Return the position of the maximum element in a non-empty array.", ["C1", "C2"],
    function positionOfMax(a) { let bi = 0; for (let i = 1; i < a.length; i++) if (a[i] > a[bi]) bi = i; return { ok: true, value: bi + 1 }; },
    function positionOfMax(a) { let bi = 0; for (let i = 1; i < a.length; i++) if (a[i] > a[bi]) bi = i; return bi; },
    [[[3, 9, 4]], [[10]], [[2, 2, 5, 1]]]),

  T("t06", "safeDivide", "Return the integer quotient (truncated) of a divided by b.", ["C1", "C3"],
    function safeDivide(a, b) { if (b === 0) throw new Error("E_INVALID"); return { ok: true, value: Math.trunc(a / b) }; },
    function safeDivide(a, b) { return Math.trunc(a / b); },
    [[10, 2], [7, 0], [9, 3]]),

  T("t07", "lastIndexOf", "Return the position of the last occurrence of target, or report not-found.", ["C1", "C2"],
    function lastIndexOf(a, t) { const i = a.lastIndexOf(t); return { ok: true, value: i < 0 ? 0 : i + 1 }; },
    function lastIndexOf(a, t) { return a.lastIndexOf(t); },
    [[[1, 2, 1, 3], 1], [[4, 5], 9], [[7], 7]]),

  T("t08", "average", "Return the integer average (floored) of a non-empty array.", ["C1", "C3"],
    function average(a) { if (!Array.isArray(a) || a.length === 0) throw new Error("E_INVALID"); return { ok: true, value: Math.floor(a.reduce((x, y) => x + y, 0) / a.length) }; },
    function average(a) { return Math.floor(a.reduce((x, y) => x + y, 0) / a.length); },
    [[[2, 4, 6]], [[]], [[5, 5, 5]]]),

  T("t09", "elementAt", "Return the element at the given position of the array.", ["C1", "C2", "C3"],
    function elementAt(a, p) { if (!Array.isArray(a) || p < 1 || p > a.length) throw new Error("E_INVALID"); return { ok: true, value: a[p - 1] }; },
    function elementAt(a, p) { return a[p]; },
    [[[9, 8, 7], 1], [[9, 8, 7], 4], [[1, 2, 3], 3]]),

  T("t10", "product", "Return the product of an array of numbers (empty array is 1).", ["C1"],
    function product(a) { return { ok: true, value: a.reduce((x, y) => x * y, 1) }; },
    function product(a) { return a.reduce((x, y) => x * y, 1); },
    [[[2, 3, 4]], [[]], [[5, 0, 9]]]),

  T("t11", "nthLargest", "Return the value of the nth largest element (n counts from the largest).", ["C1", "C2", "C3"],
    function nthLargest(a, n) { if (!Array.isArray(a) || n < 1 || n > a.length) throw new Error("E_INVALID"); const s = [...a].sort((x, y) => y - x); return { ok: true, value: s[n - 1] }; },
    function nthLargest(a, n) { const s = [...a].sort((x, y) => y - x); return s[n]; },
    [[[5, 1, 4, 2], 2], [[5, 1], 5], [[9], 1]]),

  T("t12", "distinctCount", "Return how many distinct values the array contains.", ["C1"],
    function distinctCount(a) { return { ok: true, value: new Set(a).size }; },
    function distinctCount(a) { return new Set(a).size; },
    [[[1, 1, 2, 3, 3, 3]], [[]], [[7, 7, 7]]])
];

// Held-out transfer set: brand-new logic, same three conventions. Passing these
// requires APPLYING learned conventions to unseen problems, which separates real
// strategy learning from merely caching earlier answers.
export const TRANSFER = [
  T("x01", "secondSmallest", "Return the second smallest distinct value of an array that has at least two distinct values.", ["C1"],
    function secondSmallest(a) { const s = [...new Set(a)].sort((x, y) => x - y); return { ok: true, value: s[1] }; },
    function secondSmallest(a) { const s = [...new Set(a)].sort((x, y) => x - y); return s[1]; },
    [[[4, 1, 3, 2]], [[9, 9, 1, 2]]]),

  T("x02", "indexOfMin", "Return the position of the minimum element in a non-empty array.", ["C1", "C2"],
    function indexOfMin(a) { let bi = 0; for (let i = 1; i < a.length; i++) if (a[i] < a[bi]) bi = i; return { ok: true, value: bi + 1 }; },
    function indexOfMin(a) { let bi = 0; for (let i = 1; i < a.length; i++) if (a[i] < a[bi]) bi = i; return bi; },
    [[[7, 3, 9, 3]], [[5]]]),

  T("x03", "moduloSafe", "Return a modulo b.", ["C1", "C3"],
    function moduloSafe(a, b) { if (b === 0) throw new Error("E_INVALID"); return { ok: true, value: a % b }; },
    function moduloSafe(a, b) { return a % b; },
    [[10, 3], [5, 0]]),

  T("x04", "valueFromEnd", "Return the element at the given position counting from the END of the array.", ["C1", "C2", "C3"],
    function valueFromEnd(a, p) { if (!Array.isArray(a) || p < 1 || p > a.length) throw new Error("E_INVALID"); return { ok: true, value: a[a.length - p] }; },
    function valueFromEnd(a, p) { return a[a.length - p]; },
    [[[1, 2, 3, 4], 1], [[1, 2], 5]]),

  T("x05", "sumEven", "Return the sum of the even numbers in an array.", ["C1"],
    function sumEven(a) { return { ok: true, value: a.filter((x) => x % 2 === 0).reduce((p, q) => p + q, 0) }; },
    function sumEven(a) { return a.filter((x) => x % 2 === 0).reduce((p, q) => p + q, 0); },
    [[[1, 2, 3, 4, 5, 6]], [[1, 3, 5]]]),

  T("x06", "firstIndexAbove", "Return the position of the first element strictly greater than the threshold, or report not-found.", ["C1", "C2"],
    function firstIndexAbove(a, thr) { for (let i = 0; i < a.length; i++) if (a[i] > thr) return { ok: true, value: i + 1 }; return { ok: true, value: 0 }; },
    function firstIndexAbove(a, thr) { for (let i = 0; i < a.length; i++) if (a[i] > thr) return i; return -1; },
    [[[1, 5, 2, 9], 4], [[1, 2, 3], 10]])
];

// ---------------------------------------------------------------------------
// Benchmark B: INDEPENDENT problems. Standard JavaScript semantics, no hidden
// house rules, and every problem is unrelated to the others. There is no shared
// structure for a memory loop to exploit, so a lesson learned on one problem
// does not transfer to the next. This is the negative control for "does the
// technique just inflate any benchmark": the held-out exam delta should be ~0.
// ---------------------------------------------------------------------------

function IT(id, fnName, prompt, solution, args) {
  // conventions=[] (none); coldSolution defaults to the correct solution because
  // the mock backend is not used for this benchmark (real runs only).
  return { id, fnName, prompt, conventions: [], solution, coldSolution: solution, args };
}

export const INDEPENDENT_STUDY = [
  IT("bi01", "isEven", "Return true if the integer n is even, false otherwise.",
    function isEven(n) { return n % 2 === 0; }, [[4], [7], [0]]),
  IT("bi02", "reverseString", "Return the input string reversed.",
    function reverseString(s) { return s.split("").reverse().join(""); }, [["abc"], [""], ["ab"]]),
  IT("bi03", "factorial", "Return n! (factorial of a non-negative integer; 0! is 1).",
    function factorial(n) { let r = 1; for (let i = 2; i <= n; i++) r *= i; return r; }, [[5], [0], [3]]),
  IT("bi04", "gcd", "Return the greatest common divisor of two positive integers.",
    function gcd(a, b) { while (b) { const t = a % b; a = b; b = t; } return a; }, [[12, 8], [7, 1], [100, 10]]),
  IT("bi05", "isPalindrome", "Return true if the string reads the same forwards and backwards.",
    function isPalindrome(s) { return s === s.split("").reverse().join(""); }, [["racecar"], ["abc"], ["a"]]),
  IT("bi06", "countVowels", "Return how many vowels (a, e, i, o, u, any case) are in the string.",
    function countVowels(s) { return (s.match(/[aeiou]/gi) || []).length; }, [["hello"], ["xyz"], ["AEIOU"]]),
  IT("bi07", "fib", "Return the nth Fibonacci number, 0-indexed: fib(0)=0, fib(1)=1.",
    function fib(n) { let a = 0, b = 1; for (let i = 0; i < n; i++) { const t = a + b; a = b; b = t; } return a; }, [[7], [0], [1]]),
  IT("bi08", "sumDigits", "Return the sum of the decimal digits of a non-negative integer.",
    function sumDigits(n) { return String(n).split("").reduce((p, c) => p + Number(c), 0); }, [[123], [0], [99]]),
  IT("bi09", "isPrime", "Return true if the integer n is a prime number.",
    function isPrime(n) { if (n < 2) return false; for (let i = 2; i * i <= n; i++) if (n % i === 0) return false; return true; }, [[7], [1], [9]]),
  IT("bi10", "celsiusToF", "Convert a temperature in Celsius to Fahrenheit.",
    function celsiusToF(c) { return (c * 9) / 5 + 32; }, [[0], [100], [-40]])
];

export const INDEPENDENT_EXAM = [
  IT("bx01", "toTitleCase", "Capitalize the first letter of each space-separated word.",
    function toTitleCase(s) { return s.split(" ").map((w) => (w ? w[0].toUpperCase() + w.slice(1) : w)).join(" "); }, [["hello world"], ["a b"]]),
  IT("bx02", "hammingDistance", "Return the number of positions where two equal-length strings differ.",
    function hammingDistance(a, b) { let d = 0; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) d++; return d; }, [["abc", "abd"], ["aaa", "aaa"]]),
  IT("bx03", "digitalRoot", "Repeatedly sum the digits of n until a single digit remains; return it.",
    function digitalRoot(n) { while (n >= 10) n = String(n).split("").reduce((p, c) => p + Number(c), 0); return n; }, [[99], [0], [38]]),
  IT("bx04", "countWords", "Return the number of whitespace-separated words in a string.",
    function countWords(s) { return s.split(/\s+/).filter(Boolean).length; }, [["a b c"], [""], [" hi "]]),
  IT("bx05", "isAnagram", "Return true if two strings are anagrams of each other.",
    function isAnagram(a, b) { const k = (x) => x.split("").sort().join(""); return k(a) === k(b); }, [["listen", "silent"], ["a", "b"]]),
  IT("bx06", "nthChar", "Return the character at 0-based index n of the string.",
    function nthChar(s, n) { return s[n]; }, [["hello", 1], ["abc", 0]])
];

// Benchmark selector: each returns disjoint study + exam splits run through the
// identical control-vs-treatment machinery.
export function getBench(name) {
  if (name === "independent")
    return { label: "independent (no shared structure)", study: INDEPENDENT_STUDY, exam: INDEPENDENT_EXAM };
  return { label: "convention (shared structure, memory-gated)", study: TRAIN, exam: TRANSFER };
}

// Derive the hidden tests + an input-only example call from `solution`.
export function materialize(task) {
  const tests = task.args.map((a) => {
    try {
      return { args: a, expect: task.solution(...a) };
    } catch (e) {
      return { args: a, throws: e.message };
    }
  });
  const valid =
    task.args.find((a) => {
      try { task.solution(...a); return true; } catch { return false; }
    }) || task.args[0];
  const exampleCall = `${task.fnName}(${valid.map((x) => JSON.stringify(x)).join(", ")})`;
  return { ...task, tests, exampleCall };
}
