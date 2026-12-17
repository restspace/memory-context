"""SWE-EVO's own metric (Le et al., §3): a release's Fix Rate is 0 if any PASS_TO_PASS test fails, and otherwise
the fraction of its FAIL_TO_PASS tests that pass; a release is resolved if the Fix Rate is 1. Reported as the
mean Fix Rate over releases, alongside the paper's raw count of passing FAIL_TO_PASS tests.
Uses the same grade reports as scripts/swe/collection-errors.py. Writes paper/fix-rate.json.
Usage: python scripts/swe/fix-rate.py
"""
import json, runpy
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
ce = runpy.run_path(str(ROOT / "scripts/swe/collection-errors.py"), run_name="collection_errors_lib")
IDS, ARMS, run_dir = ce["IDS"], ce["ARMS"], ce["run_dir"]
GATED = {i for i, arms in json.loads((ROOT / "paper/collection-errors.json").read_text()).items()
         if any(a["f2p_lost_to_collection"] * 2 > a["total"] for a in arms.values())}

out = {}
for arm, run_ids in ARMS.items():
    rows = {}
    for iid in IDS:
        d = run_dir(run_ids, iid)
        if not d:
            rows[iid] = {"report": False, "f2p": 0, "fix_rate": 0.0, "regressions": None}
            continue
        rep = next(iter(json.loads((d / "report.json").read_text(encoding="utf8")).values()))
        st = rep.get("tests_status", {})
        f2p, p2p = st.get("FAIL_TO_PASS", {}), st.get("PASS_TO_PASS", {})
        ok, n = len(f2p.get("success", [])), len(f2p.get("success", [])) + len(f2p.get("failure", []))
        reg = len(p2p.get("failure", []))
        rows[iid] = {"report": True, "f2p": ok, "regressions": reg, "fix_rate": 0.0 if reg else ok / n}
    def summ(ids):
        r = [rows[i] for i in ids]
        return {"raw": sum(x["f2p"] for x in r), "with_regressions": sum(1 for x in r if x["regressions"]),
                "mean_fix_rate": sum(x["fix_rate"] for x in r) / len(r), "resolved": sum(1 for x in r if x["fix_rate"] == 1)}
    out[arm] = {"all26": summ(IDS), "rest20": summ([i for i in IDS if i not in GATED]), "releases": rows}

(ROOT / "paper/fix-rate.json").write_text(json.dumps(out, indent=1))
print(f"{'arm':14} {'raw':>4} {'regr':>4} {'fix%':>6} {'res':>3} | 20: {'raw':>4} {'regr':>4} {'fix%':>6} {'res':>3}")
for arm, o in out.items():
    a, b = o["all26"], o["rest20"]
    print(f"{arm:14} {a['raw']:4} {a['with_regressions']:4} {100*a['mean_fix_rate']:6.2f} {a['resolved']:3} | "
          f"    {b['raw']:4} {b['with_regressions']:4} {100*b['mean_fix_rate']:6.2f} {b['resolved']:3}")
# Uncertainty of the raw-count difference on the 20 releases: percentile bootstrap over releases (seeded).
import random
rest = [i for i in IDS if i not in GATED]
for a, b in [("olplus", "full"), ("olplus-r2", "full-r2")]:
    diffs = [out[a]["releases"][i]["f2p"] - out[b]["releases"][i]["f2p"] for i in rest]
    rng = random.Random(1)
    bs = sorted(sum(rng.choice(diffs) for _ in diffs) for _ in range(20000))
    print(f"{a} - {b}, 20 releases: {sum(diffs)} tests; 95% bootstrap interval {bs[500]} to {bs[19499]}")
missing = {arm: [i for i, r in o["releases"].items() if not r["report"]] for arm, o in out.items()}
print("no report:", {a: m for a, m in missing.items() if m})
