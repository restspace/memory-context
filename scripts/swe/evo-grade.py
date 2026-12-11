"""Grade predictions on SWE-EVO with SWE-EVO's own fork of the SWE-bench harness, on Windows.

Follows SWE-EVO's SWE-bench/evaluate_instance.py: the prediction is the agent's code patch with the task's
test_patch put first, the task image is retagged as the instance and env image (nothing is built), and the
fork's run_instances runs the tests. Like grade.py, files the harness writes get "\n" line endings.

Needs the fork installed (pip install -e <SWE-EVO>/SWE-bench) and, on Windows, a stub `resource` module.

Usage: python scripts/swe/evo-grade.py --dataset data/swe/sweevo.jsonl --predictions P.jsonl --run_id ID
         [--ids a,b] [--max_workers 1]        (--predictions gold grades the reference patches)
"""

import argparse
import json
import pathlib

_write_text = pathlib.Path.write_text


def _write_text_lf(self, data, encoding=None, errors=None, newline=None):
    return _write_text(self, data, encoding=encoding, errors=errors, newline="\n" if newline is None else newline)


pathlib.Path.write_text = _write_text_lf

import docker  # noqa: E402
from swebench.harness.constants import KEY_INSTANCE_ID, KEY_MODEL, KEY_PREDICTION, MAP_REPO_VERSION_TO_SPECS, RUN_EVALUATION_LOG_DIR  # noqa: E402
from swebench.harness.log_parsers import MAP_REPO_TO_PARSER  # noqa: E402
from swebench.harness.run_evaluation import run_instances  # noqa: E402
from swebench.harness.test_spec.test_spec import get_test_specs_from_dataset  # noqa: E402


def merge_patches(code_patch: str, test_patch: str) -> str:
    def clean(x):
        if not x:
            return ""
        x = x.replace("\r\n", "\n").replace("\r", "\n")
        return x if x.endswith("\n") else x + "\n"

    parts = [p for p in (clean(test_patch), clean(code_patch)) if p]
    return ("\n".join(p.rstrip("\n") for p in parts) + "\n") if parts else ""


ap = argparse.ArgumentParser()
ap.add_argument("--dataset", required=True)
ap.add_argument("--predictions", required=True)
ap.add_argument("--run_id", required=True)
ap.add_argument("--ids", default="")
ap.add_argument("--max_workers", type=int, default=1)
ap.add_argument("--timeout", type=int, default=1800)
args = ap.parse_args()

rows = [json.loads(l) for l in open(args.dataset, encoding="utf-8") if l.strip()]
if args.predictions == "gold":
    preds = {r["instance_id"]: {"model_patch": r["patch"], "model_name_or_path": "gold"} for r in rows}
else:
    preds = {}
    for l in open(args.predictions, encoding="utf-8"):
        if l.strip():
            p = json.loads(l)
            preds[p["instance_id"]] = p
wanted = set(filter(None, args.ids.split(","))) or set(preds)

instances, predictions = [], {}
for d in rows:
    iid = d["instance_id"]
    if iid not in wanted or iid not in preds:
        continue
    current = d.get("end_version") or d.get("version")
    specs = MAP_REPO_VERSION_TO_SPECS.get(d["repo"], {})
    true_version = None
    for v in specs:  # as evaluate_instance.py: the last spec version that is a substring of end_version
        if v in current:
            true_version = v
    if true_version is None:
        raise SystemExit(f"no harness spec for {iid} ({current})")
    d["version"] = true_version
    d["test_cmds"] = specs[true_version]["test_cmd"]
    d["log_parser"] = MAP_REPO_TO_PARSER[d["repo"]].__name__
    code = preds[iid]["model_patch"] or ""
    d["all_patch"] = merge_patches(code, d["test_patch"])
    d["code_patch"] = code
    instances.append(d)
    predictions[iid] = {KEY_MODEL: preds[iid].get("model_name_or_path", args.run_id), KEY_PREDICTION: d["all_patch"], KEY_INSTANCE_ID: iid}

client = docker.from_env()
specs = get_test_specs_from_dataset(instances)
for spec, ins in zip(specs, instances):
    img = client.images.pull(ins["image"])
    client.api.tag(image=img.id, repository=f"sweb.eval.x86_64.{ins['instance_id']}", tag="latest")
    client.api.tag(image=img.id, repository=spec.env_image_key)

run_instances(predictions, instances, "env", True, False, args.max_workers, args.run_id, args.timeout, namespace=None, instance_image_tag="latest", rewrite_reports=False)

for ins in instances:
    iid = ins["instance_id"]
    model = predictions[iid][KEY_MODEL].replace("/", "__")
    rep = pathlib.Path(RUN_EVALUATION_LOG_DIR) / args.run_id / model / iid / "report.json"
    if not rep.exists():
        print(f"{iid}: no report")
        continue
    r = json.loads(rep.read_text(encoding="utf-8"))[iid]
    ts = r.get("tests_status", {})
    f2p, p2p = ts.get("FAIL_TO_PASS", {}), ts.get("PASS_TO_PASS", {})
    nf = len(f2p.get("success", [])) + len(f2p.get("failure", []))
    print(f"{iid}: resolved={r.get('resolved')} F2P {len(f2p.get('success', []))}/{nf} P2P {len(p2p.get('success', []))}/{len(p2p.get('success', [])) + len(p2p.get('failure', []))}")
