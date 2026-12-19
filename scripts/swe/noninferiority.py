"""Non-inferiority of olplus against full context on SWE-EVO: how large a loss of accuracy the data still allow.

Per release and round: the share of FAIL_TO_PASS tests passed, and SWE-EVO's Fix Rate (0 if any PASS_TO_PASS
test fails). The per-release difference olplus - full is averaged over the two rounds; the bound is the lower
end of a one-sided 95% interval (seeded percentile bootstrap over releases, 20,000 resamples, and Student t).
Reported for every release graded in all four runs, for those outside the tuning set, and for those where olplus
cut its context at least once in some round (a cut: a call whose billed prompt is under 80% of the previous
call's, as in scripts/paper-sizes.py; needs results/<run>/work/, which is not committed). Releases where a run
lost more than half its target tests to a failed test-file import are left out, as in the paper.
Writes paper/noninferiority.json.
Usage: python scripts/swe/noninferiority.py
"""
import glob, json, math, os, random, re, runpy, statistics as st
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ce = runpy.run_path(str(ROOT / "scripts/swe/collection-errors.py"), run_name="collection_errors_lib")
run_dir = ce["run_dir"]
ARMS = {a: ce["ARMS"][a] for a in ("full", "full-r2", "olplus", "olplus-r2")}
WORK = {"olplus": "swe-evo-olplus", "olplus-r2": "swe-evo-olplus-r2"}
IDS = [json.loads(l)["instance_id"] for l in open(ROOT / "data/swe/sweevo.jsonl", encoding="utf8")]
TUNING = set((ROOT / "data/swe/evo-big6.txt").read_text().split())
COLLECT = re.compile(r"_+ ERROR collecting (\S+) _+")


def grade(arm, iid):
    d = run_dir(ARMS[arm], iid)
    if not d:
        return None
    rep = next(iter(json.loads((d / "report.json").read_text(encoding="utf8")).values()))
    s = rep.get("tests_status", {})
    f2p, p2p = s.get("FAIL_TO_PASS", {}), s.get("PASS_TO_PASS", {})
    ok, bad = f2p.get("success", []), f2p.get("failure", [])
    if not ok and not bad:
        return None
    out = (d / "test_output.txt").read_text(encoding="utf8", errors="replace") if (d / "test_output.txt").exists() else ""
    broken = set(COLLECT.findall(out))
    lost = sum(1 for t in bad if t.split("::")[0] in broken)
    n = len(ok) + len(bad)
    return {"frac": len(ok) / n, "fix": 0.0 if p2p.get("failure") else len(ok) / n, "gated": lost * 2 > n}


def cuts(arm, iid):
    calls = []
    for f in sorted(glob.glob(str(ROOT / "results" / WORK[arm] / "work" / iid / "sessions" / "*.jsonl"))):
        for line in open(f, encoding="utf8"):
            m = json.loads(line).get("message")
            if isinstance(m, dict) and m.get("role") == "assistant" and isinstance(m.get("usage"), dict):
                u = m["usage"]
                t = u.get("input", 0) + u.get("cacheRead", 0) + u.get("cacheWrite", 0)
                if t:
                    calls.append(t)
    return sum(1 for a, b in zip(calls, calls[1:]) if b < 0.8 * a) if calls else None


rows = {}
for iid in IDS:
    g = {a: grade(a, iid) for a in ARMS}
    if any(v is None for v in g.values()) or any(v["gated"] for v in g.values()):
        continue
    rows[iid] = {**{a: {k: g[a][k] for k in ("frac", "fix")} for a in ARMS},
                 "cuts": {a: cuts(a, iid) for a in WORK}, "tuning": iid in TUNING}


def bound(x):
    rng = random.Random(1)
    bs = sorted(st.mean(rng.choice(x) for _ in x) for _ in range(20000))
    se = st.stdev(x) / math.sqrt(len(x))
    tq = {10: 1.833, 13: 1.771, 16: 1.746, 19: 1.729, 20: 1.725, 25: 1.708, 30: 1.697, 35: 1.690, 40: 1.684}
    q = tq[min(tq, key=lambda k: abs(k - (len(x) - 1)))]
    return {"n": len(x), "mean": st.mean(x), "sd": st.stdev(x), "wins": sum(v > 0 for v in x), "losses": sum(v < 0 for v in x),
            "boot95": [bs[500], bs[19499]], "lower_boot": bs[1000], "lower_t": st.mean(x) - q * se}


subsets = {
    "all": list(rows),
    "outside tuning": [i for i in rows if not rows[i]["tuning"]],
    "olplus cut": [i for i in rows if any((rows[i]["cuts"][a] or 0) > 0 for a in WORK)],
    "olplus cut, outside tuning": [i for i in rows if not rows[i]["tuning"] and any((rows[i]["cuts"][a] or 0) > 0 for a in WORK)],
}
res = {}
print("olplus - full, percentage points, both rounds averaged per release")
for name, ids in subsets.items():
    for k in ("frac", "fix"):
        x = [100 * ((rows[i]["olplus"][k] + rows[i]["olplus-r2"][k]) - (rows[i]["full"][k] + rows[i]["full-r2"][k])) / 2 for i in ids]
        if len(x) < 3:
            continue
        b = bound(x)
        res[f"{name}|{k}"] = b
        print(f"{name:27} {k:4} n={b['n']:2} mean {b['mean']:+6.2f} sd {b['sd']:5.2f} W/L {b['wins']}/{b['losses']} "
              f"95% [{b['boot95'][0]:+6.2f}, {b['boot95'][1]:+6.2f}]  loss ruled out beyond: {-b['lower_boot']:.1f} (boot), {-b['lower_t']:.1f} (t)")
missing = [i for i in IDS if i not in rows]
print("left out:", len(missing))
(ROOT / "paper/noninferiority.json").write_text(json.dumps({"releases": rows, "results": res, "left_out": missing}, indent=1))
