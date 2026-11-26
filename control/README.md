# The cold control

The test named in the write-up's §1 and §9.3: **does plain search, with no AI, no notebook and no incumbent, find
the same structure when it gets the same budget the loop had?** The loop made 91 attempts of up to 600 s each, so
this runs 91 tries of 600 s each.

## Result (run 21 Nov 2026, 24 CPU threads)

| | tries |
| --- | --- |
| Reached AlphaEvolve (2.63586276) | **0 / 91** |
| Reached the loop's own best (2.635907) | 0 / 91 |
| Same degree sequence as ours (`22222333334444444444555556`) | 0 / 91 |
| **Same structure as ours (isomorphic contact graph)** | **0 / 91** |
| Landed in the record family's degree sequence | 0 / 91 |
| Landed on AlphaEvolve's degree sequence | 3 / 91 |
| Distinct structures found | 60 |

Best score 2.635828761, median 2.635638868. Every try is in [`run-2026-11-21/results.txt`](run-2026-11-21/results.txt),
and every packing is in [`run-2026-11-21/packings/`](run-2026-11-21/packings/).

**What this does and doesn't show.** It tests one search method (this one) at one budget. Plain search at the
loop's budget never found the structure, and found 60 others. It does not show that no search method could find
it. A wider version (other methods, more restarts, `--workers` matched to physical cores) is still open, and
anyone can run it.

## What's in here

| File | What it does |
| --- | --- |
| `structural-search-cold.mjs` | [`../pack26-discovery/structural-search.mjs`](../pack26-discovery/structural-search.mjs) with everything from the memory loop removed: no `incumbent.json`, no family that perturbs the loop's answer, and the elite set starts empty. Five changes in all; `diff` the two files to see them |
| `lp-radii.mjs` | Unchanged copy of [`../scripts/lp-radii.mjs`](../scripts/lp-radii.mjs) |
| `gen3b-best.json` | Our final packing, the structure being tested for (same as [`../pack26-discovery/gen3b-best.json`](../pack26-discovery/gen3b-best.json)) |
| `run.py` | Runs N tries in parallel: `--tries 91 --seconds 600` by default, `--workers` defaults to the CPU thread count |
| `analyse.py` | Builds the contact graph of every result and compares it with ours (networkx isomorphism, walls kept distinct), then writes `results.txt` |
| `n26_cold_control.ipynb` | The same run as a Google Colab notebook |
| `n26-cold-control.zip` | The files above, zipped for the notebook's upload cell |
| `run-2026-11-21/` | Our run: `results.txt` (the summary) and `packings/` (all 91). A fresh run writes to `out/` and `results.txt` instead, so it never mixes with ours |

## Run it

**Locally** (needs Node 18+, Python 3 and `networkx`):

```sh
cd control
python run.py --tries 91 --seconds 600
python analyse.py
```

Time is about 91 ÷ CPU threads × 10 minutes. Use `--quick` for a single 10-minute wave as a smoke test.

**In Google Colab:** open `n26_cold_control.ipynb`, switch to a TPU runtime (only its many host CPUs are used),
run the cells in order, and upload `n26-cold-control.zip` when cell 2 asks.

If your run finds our structure, open an issue with the seed. That would weaken the claim, and we want to know.
