"""Export the SWE-EVO dataset (https://github.com/SWE-EVO/SWE-EVO, hf_out/hf_dataset/test) to JSONL for run.ts.

Each row keeps the SWE-bench fields run.ts needs (instance_id, image, base_commit, problem_statement) plus the
SWE-EVO fields evo-grade.py needs. The task image is a SWE-Gym / SWE-bench image whose /testbed is already at
base_commit (the start_version release).

Usage: python scripts/swe/evo-export.py <SWE-EVO>/hf_out/hf_dataset/test/data-00000-of-00001.arrow data/swe/sweevo.jsonl
"""

import json
import sys

from datasets import Dataset

d = Dataset.from_file(sys.argv[1])
with open(sys.argv[2], "w", encoding="utf-8", newline="\n") as f:
    for r in d:
        f.write(json.dumps(dict(r)) + "\n")
print(f"{len(d)} tasks -> {sys.argv[2]}")
