import json, math, glob, sys, collections
import networkx as nx

GEN3B   = "22222333334444444444555556"
RECORD  = "22333444444444455556666667"
ALPHAEV = "11112222222222222233333344"
ALPHAEVOLVE_SCORE, LOOP_BEST, GEN3B_SCORE = 2.63586276, 2.635907462261, 2.635917599028

def load(p):
    d = json.load(open(p, encoding="utf-8-sig"))
    return d.get("score"), (d.get("solution") if isinstance(d, dict) else d)

def graph(sol, tol=1e-7):
    G = nx.Graph()
    for i in range(len(sol)): G.add_node(i, kind="c")
    for w in range(4): G.add_node(f"w{w}", kind="w")
    for i, (x, y, r) in enumerate(sol):
        for w, gap in enumerate([r - x, r - y, x + r - 1, y + r - 1]):
            if abs(gap) < tol: G.add_edge(i, f"w{w}")
    for i in range(len(sol)):
        for j in range(i + 1, len(sol)):
            (a, b, c), (p, q, s) = sol[i], sol[j]
            if abs(math.hypot(a - p, b - q) - (c + s)) < tol: G.add_edge(i, j)
    return G

def seq(G):
    return "".join(str(d) for d in sorted(sum(1 for n in G[i] if G.nodes[n]["kind"] == "c") for i in G if G.nodes[i]["kind"] == "c"))

def same(G, H):
    return nx.is_isomorphic(G, H, node_match=lambda a, b: a["kind"] == b["kind"])

def report(out_glob, gen3b_path, print=print):
    G3 = graph(load(gen3b_path)[1])
    assert seq(G3) == GEN3B, seq(G3)
    rows = []
    for p in sorted(glob.glob(out_glob)):
        sc, sol = load(p)
        if not sol or len(sol) != 26: continue
        G = graph(sol); s = seq(G)
        rows.append(dict(file=p, score=sc, seq=s, iso_gen3b=(s == GEN3B and same(G, G3)), edges=G.number_of_edges()))
    n = len(rows)
    print(f"tries analysed: {n}")
    if not n: return rows
    sc = sorted(r["score"] for r in rows)
    print(f"score  best {sc[-1]:.9f}   median {sc[n//2]:.9f}   worst {sc[0]:.9f}")
    print(f"reached AlphaEvolve ({ALPHAEVOLVE_SCORE}):        {sum(r['score'] >= ALPHAEVOLVE_SCORE for r in rows)} / {n}")
    print(f"reached the loop's own best ({LOOP_BEST:.6f}): {sum(r['score'] >= LOOP_BEST for r in rows)} / {n}")
    print(f"reached gen3b's score ({GEN3B_SCORE:.6f}):     {sum(r['score'] >= GEN3B_SCORE for r in rows)} / {n}")
    print(f"same degree list as gen3b:                     {sum(r['seq'] == GEN3B for r in rows)} / {n}")
    print(f"SAME STRUCTURE AS GEN3B (isomorphic graph):    {sum(r['iso_gen3b'] for r in rows)} / {n}")
    print(f"landed in the record family's degree list:     {sum(r['seq'] == RECORD for r in rows)} / {n}")
    print(f"landed on AlphaEvolve's degree list:           {sum(r['seq'] == ALPHAEV for r in rows)} / {n}")
    c = collections.Counter(r["seq"] for r in rows)
    print(f"distinct structures (degree lists): {len(c)}; most common: {c.most_common(3)}")
    return rows


if __name__ == "__main__":
    import io, os, datetime, builtins
    here = os.path.dirname(os.path.abspath(__file__))
    buf = io.StringIO()
    def both(*a, **k):
        builtins.print(*a, **k)
        builtins.print(*a, **k, file=buf)
    both("n = 26 cold control (no AI, no notebook, no incumbent)  " + datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d %H:%M UTC"))
    both(f"CPU threads: {os.cpu_count()}")
    both("")
    rows = report(os.path.join(here, "out", "seed-*.json"), os.path.join(here, "gen3b-best.json"), print=both)
    both("")
    both("per try: file  score  degree-list  edges  same-structure-as-gen3b")
    for r in rows:
        both(f"{os.path.basename(r['file'])}  {r['score']:.12f}  {r['seq']}  {r['edges']}  {'YES' if r['iso_gen3b'] else 'no'}")
    open(os.path.join(here, "results.txt"), "w", encoding="utf-8").write(buf.getvalue())
    builtins.print("\nwrote results.txt")
