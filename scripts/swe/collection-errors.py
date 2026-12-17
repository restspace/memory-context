"""Collection errors in SWE-EVO grading: for every graded run, which FAIL_TO_PASS tests failed only because
pytest could not import their test file (an ImportError at collection), and which symbol was missing.

One missing name can fail every target test in a file (pydantic 2.7.1: `FtpUrl`, 226 of 234 tests), so this
separates "the release's work was not done" from "one import was missing". Writes paper/collection-errors.json.
Usage: python scripts/swe/collection-errors.py
"""
import collections, json, re, sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
EV = ROOT / "results/swe-evo/logs/run_evaluation"
IDS = (ROOT / "data/swe/evo-all26.txt").read_text().split()
# Arm -> run_ids in priority order (a later regrade of a release replaces the earlier report).
ARMS = {
    "full": ["evo-full", "evo-full-fix", "evo-full-fix2"],
    "full-r2": ["evo-full-r2", "evo-full-r2-fix2"],
    "olplus": ["evo-olplus", "evo-olplus-fix", "evo-olplus-fix2"],
    "olplus-r2": ["evo-olplus-r2", "evo-olplus-r2-fix2"],
    "off32": ["evo-off32", "evo-off32-fix", "evo-off32-fix2"],
    "compact32": ["evo-compact32"],
    "compact32mem": ["evo-compact32mem", "evo-compact32mem-fix2"],
    "compact64mem": ["evo-compact64mem", "evo-compact64mem-fix2"],
    "compact85mem": ["evo-compact85mem"],
}
COLLECT = re.compile(r"_+ ERROR collecting (\S+) _+")
MISSING = re.compile(r"(?:ImportError|ModuleNotFoundError|AttributeError): (.+)")


ARMS = {a: r + [f"evo-{a}-fix3"] for a, r in ARMS.items()}


def run_dir(run_ids, iid):
    found = None
    # olplus dask 2023.4.0/2023.6.1: round 1 was graded under evo-olplus-r2 before that run_id was reused, and
    # round 2 was regraded under evo-olplus-r2b; the evo-olplus reports there are stale (see paper/check-accuracy.py).
    # -fix3 (scripts/swe/regrade.sh) is always last: it regrades runs whose patch did not apply.
    if iid.endswith(("_2023.4.0", "_2023.6.1")) and run_ids[0] in ("evo-olplus", "evo-olplus-r2"):
        run_ids = ["evo-olplus-r2" if run_ids[0] == "evo-olplus" else "evo-olplus-r2b", run_ids[-1]]
    for r in run_ids:
        for d in (EV / r).glob(f"*/{iid}"):
            if (d / "report.json").exists():
                found = d
    return found


if __name__ == "__main__":
    out = {}
    for iid in IDS:
        out[iid] = {}
        for arm, run_ids in ARMS.items():
            d = run_dir(run_ids, iid)
            if not d:
                continue
            rep = next(iter(json.loads((d / "report.json").read_text(encoding="utf8")).values()))
            f2p = rep.get("tests_status", {}).get("FAIL_TO_PASS", {"success": [], "failure": []})
            text = (d / "test_output.txt").read_text(encoding="utf8", errors="replace") if (d / "test_output.txt").exists() else ""
            errs = {}
            lines = text.splitlines()
            for i, line in enumerate(lines):
                m = COLLECT.search(line)
                if not m:
                    continue
                why = ""
                for nxt in lines[i + 1 : i + 60]:
                    mm = MISSING.search(nxt)
                    if mm:
                        why = mm.group(1).strip()[:160]
                    if COLLECT.search(nxt) or nxt.startswith("____") and "ERROR collecting" not in nxt and why:
                        break
                errs[m.group(1)] = why
            failed_by_file = collections.Counter(t.split("::")[0] for t in f2p["failure"])
            lost = {f: n for f, n in failed_by_file.items() if f in errs}
            out[iid][arm] = {
                "passed": len(f2p["success"]),
                "total": len(f2p["success"]) + len(f2p["failure"]),
                "collection_errors": errs,
                "f2p_lost_to_collection": sum(lost.values()),
                "lost_by_file": lost,
            }

    (ROOT / "paper/collection-errors.json").write_text(json.dumps(out, indent=1))
    for iid, arms in out.items():
        worst = max((a["f2p_lost_to_collection"] for a in arms.values()), default=0)
        if not worst:
            continue
        tot = next(iter(arms.values()))["total"]
        print(f"\n{iid} ({tot} F2P)")
        for arm, a in arms.items():
            if a["f2p_lost_to_collection"]:
                why = "; ".join(f"{f}: {w}" for f, w in a["collection_errors"].items() if f in a["lost_by_file"])
                print(f"  {arm:13} passed {a['passed']:4}  lost to collection {a['f2p_lost_to_collection']:4}  {why[:200]}")
            else:
                print(f"  {arm:13} passed {a['passed']:4}")
