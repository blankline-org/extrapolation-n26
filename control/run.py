"""Run the cold control: N tries of structural-search-cold.mjs (no AI, no notebook, no incumbent) in parallel.
   python run.py --tries 91 --seconds 600            (workers default to the number of CPU threads)
   python run.py --quick                             (one wave only: as many tries as CPU threads, ~10 min)"""
import argparse, os, subprocess, sys, time, concurrent.futures as cf
ap = argparse.ArgumentParser()
ap.add_argument("--tries", type=int, default=91)      # how many tries (the loop made 91 attempts)
ap.add_argument("--first", type=int, default=1)       # first seed, so two machines can split the work
ap.add_argument("--seconds", type=int, default=600)   # each attempt's inner budget
ap.add_argument("--workers", type=int, default=os.cpu_count())
ap.add_argument("--quick", action="store_true")
a = ap.parse_args()
if a.quick: a.tries = min(a.tries, a.workers)
here = os.path.dirname(os.path.abspath(__file__))
os.makedirs(os.path.join(here, "out"), exist_ok=True); os.makedirs(os.path.join(here, "logs"), exist_ok=True)
def one(seed):
    out = os.path.join(here, "out", f"seed-{seed:03d}.json")
    if os.path.exists(out): return seed, 0
    with open(os.path.join(here, "logs", f"seed-{seed:03d}.log"), "w") as log:
        r = subprocess.run(["node", "structural-search-cold.mjs", f"--seconds={a.seconds}", f"--seed={seed}", f"--out={out}"],
                           cwd=here, stdout=log, stderr=subprocess.STDOUT)
    return seed, r.returncode
waves = -(-a.tries // a.workers)
print(f"seeds {a.first}-{a.first + a.tries - 1}: {a.tries} tries x {a.seconds}s on {a.workers} workers = {waves} wave(s), about {waves * a.seconds / 60:.0f} min", flush=True)
t0, done, failed = time.time(), 0, []
with cf.ThreadPoolExecutor(max_workers=a.workers) as ex:
    for seed, rc in ex.map(one, range(a.first, a.first + a.tries)):
        done += 1
        if rc: failed.append(seed)
        if done % a.workers == 0 or done == a.tries:
            print(f"{done}/{a.tries} finished, {(time.time() - t0) / 60:.1f} min", flush=True)
print("failed seeds (see logs/):", failed if failed else "none")
