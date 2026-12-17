"""Offline checks for the December 2026 draft. Run with Python 3 and scipy."""
import json
from pathlib import Path
from statistics import mean

from scipy.stats import wilcoxon

root = Path(__file__).resolve().parents[1]
results = root / "results"
reports = results / "swe-evo/logs/run_evaluation"


def read(path):
    return json.loads(path.read_bytes())


def report(arm, task):
    # Exceptions are documented in the wide summary's "note" field.
    names = [f"evo-{arm}{suffix}" for suffix in ("-fix2", "-fix", "")]
    if task.endswith(("_2023.4.0", "_2023.6.1")) and arm in ("olplus", "olplus-r2"):
        names.insert(0, "evo-olplus-r2" if arm == "olplus" else "evo-olplus-r2b")
    # -fix3 (scripts/swe/regrade.sh) replaces grades whose patch failed to apply; it always wins.
    names.insert(0, f"evo-{arm}-fix3")
    for name in names:
        files = list((reports / name).glob(f"*/{task}/report.json"))
        if files:
            assert len(files) == 1
            return read(files[0])[task]
    raise FileNotFoundError((arm, task))


tasks = read(results / "swe-evo-olplus-wide-summary.json")["tasks"]
assert len(tasks) == 26 and all((x["set"] == "big6") == (i < 6) for i, x in enumerate(tasks))
arms = "full full-r2 olplus olplus-r2 off32 compact32 compact32mem compact64mem compact85mem".split()
usage = {}
print("arm, F2P passes, releases with P2P failures, passes on those releases,"
      " mean strict Fix Rate %, resolved, recorded USD, model calls, missing test breakdowns")
for arm in arms:
    usage[arm] = []
    scores = []
    regressions = []
    fixed = []
    missing = resolved = 0
    for x in tasks:
        task = x["id"]
        run = read(results / f"swe-evo-{arm}/runs/{task}.json")
        usage[arm].append(run["totals"])
        grade = report(arm, task)
        resolved += int(grade["resolved"])
        status = grade.get("tests_status", {})
        missing += int(not status)
        passes = len(status.get("FAIL_TO_PASS", {}).get("success", []))
        assert passes == x[arm]["f2p"], (arm, task, passes)
        scores.append(passes)
        failed = status.get("PASS_TO_PASS", {}).get("failure", [])
        if failed:
            regressions.append(passes)
        fixed.append(0 if failed or not status else passes / x["f2p_total"])
    print(arm, sum(scores), len(regressions), sum(regressions), round(100 * mean(fixed), 2),
          resolved, round(sum(u["cost"] for u in usage[arm]), 8),
          sum(u["modelCalls"] for u in usage[arm]), missing)


def price(u, r, w):
    return (u["input"] + 5 * u["output"] + r * u["cacheRead"] + w * u["cacheWrite"]) / 1e7


print("read, write, N, olplus/full ratios by round, pooled ratio, cheaper count, paired p")
for r, w in [(0.1, 1.25), (0.1, 2), (0.1, 1), (0.5, 1), (1, 1)]:
    for start in (0, 6):
        f1, f2, o1, o2 = [[price(u, r, w) for u in usage[a][start:]] for a in arms[:4]]
        delta = [(c + d - a - b) / 2 for a, b, c, d in zip(f1, f2, o1, o2)]
        p = wilcoxon(delta, correction=True, method="approx").pvalue
        print(r, w, len(delta), round(sum(o1)/sum(f1), 4), round(sum(o2)/sum(f2), 4),
              round(sum(o1+o2)/sum(f1+f2), 4), sum(d < 0 for d in delta), round(p, 6))

for arm in ("off32", "pref-off32"):
    files = list((results / f"lmec-s-{arm}-r1/runs").glob("*.json"))
    matches = sum(read(f)["question"] == read(results / "lmec-m-off32-r1/runs" / f.name)["question"]
                  for f in files)
    print(arm, "identical S and M questions", matches, "of", len(files))
