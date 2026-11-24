# The loop

The external memory loop that produced the packing in this repository. A frozen Dropstone model writes programs, an exact verifier scores what they return, and a notebook of distilled lessons carries what worked and what failed into the next attempt. The model's weights never change. Only the notebook grows.

This is the research harness as it ran, released so the result can be reproduced and the method reused on other problems. It runs on your own machine with your own Dropstone API key (or your logged-in Dropstone CLI). It is not a Dropstone product feature.

```text
attempt N ──▶ retrieve lessons ──▶ model writes a program ──▶ run it (10 min max) ──▶ verify, score
                    ▲                                                                     │
                    └──────────── notebook ◀── distil what worked and what failed ◀───────┘
```

## Files

| Path | What it does |
| --- | --- |
| `src/evolve.mjs` | The loop: pick a parent, ask for a program, score it, keep the best, distil lessons, repeat |
| `src/problems.mjs` | The problems. Each has a `brief` the model reads and a `verify()` it never sees. Same file as `../src/problems.mjs` |
| `src/scorer.mjs`, `src/score-run.mjs` | Run a candidate in a separate Node process with a time limit, then verify and score its output |
| `src/lesson-store.mjs` | The notebook: distilled lessons and their retrieval. `--store=pgvector` keeps them in an embedded Postgres (PGlite); `--store=lexical` keeps them in memory |
| `src/archive.mjs` | Every attempt: its code, analysis, score, failure reason and timestamp |
| `src/map-elites.mjs`, `src/edits.mjs` | The search over programs: a map of distinct elites, and edits to their code |
| `src/provider.mjs`, `src/config.mjs` | The Dropstone calls (hosted API, CLI, or an offline mock) and every setting |
| `src/tasks.mjs` | Prompt pieces shared with the memory-gated coding experiment (write-up §9.1) |
| `scripts/verify-scorer.mjs` | Sanity checks for the verifier and the sandbox |
| `scripts/analyse-run.mjs` | A summary of a finished run |

## Run it

Requires Node 20.6 or later.

```sh
cd loop
npm install
cp .env.example .env   # then add your DROPSTONE_API_KEY
npm run mock           # offline smoke test: no key, no model calls
npm run evolve         # n = 26 circle packing on Dropstone Fast, 20 attempts
```

Presets:

| Command | Model |
| --- | --- |
| `npm run evolve` | Dropstone Fast (solver and distiller) |
| `npm run evolve:pro` | Dropstone Pro |
| `npm run evolve:heavy` | Dropstone Heavy, the tier the published run used (needs a Pro plan or above) |
| `npm run evolve:cli` | Your logged-in Dropstone CLI instead of an API key (set `DROPSTONE_BIN` on macOS and Linux) |

Useful flags, added after `--`, for example `npm run evolve -- --evals=50 --effort=max`:

- `--problem=` one of `circle-packing-26`, `circle-packing-32`, `labs-20`, `labs-24`
- `--evals=` the number of attempts
- `--effort=` the solver's reasoning effort: `low`, `medium`, `high` or `max`
- `--suffix=` a tag added to the run's output files

Each circle-packing candidate may run for up to 10 minutes, so a 20-attempt run takes hours, not minutes. Your runs write to `loop/results/`, which is git-ignored. The published run is in `../results/`.

`npm run check` checks the verifier and the sandbox. It takes a little over 10 minutes, because one test waits out the time limit. `npm run report results/<run>.json` summarises a run.

## Use it on your own problem

Add an entry to `PROBLEMS` in `src/problems.mjs`, then run `npm run evolve -- --problem=<your-id>`. An entry needs:

- `id` and `label`
- `brief`: a short description of the problem for the model, including the exact output format
- `verify(result)`: returns `{ valid, score }`. Make it exact and strict, give zero to anything invalid, and keep it out of the model's view (it is never put in a prompt).
- `direction: "max"` (the loop maximises), `runTimeoutMs`, and `records` / `best` (known results to measure against)

`circlePacking()` and `labs()` in the same file are complete examples. If you cannot write a verifier for your problem, the loop has nothing to climb, and this method will not help.

## What to expect

- This is one problem and one published run. Runs are stochastic: a rerun will not necessarily find the same structure, or beat the same scores.
- The published configuration also needed two model-free stages after the loop (`../scripts/`). See Provenance in the main README.
- Cost depends on the tier, the number of attempts, and how much each attempt writes.

## Safety

The loop runs programs written by a model. They run in a separate Node process with a time limit and a memory cap, but **not** in a hardened sandbox: they can read and write files as your user. Run it in a container or a VM if the machine holds anything sensitive.

## License

MIT, as the rest of this repository.
