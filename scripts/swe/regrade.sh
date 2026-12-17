#!/bin/bash
# regrade.sh: regrade recorded SWE-EVO runs under a new run_id (evo-<arm>-fix3), without rerunning the agent.
# For grades made before evo.sh stripped .github/ changes (2026-12-13): the agent's edit to
# .github/workflows/tests.yml clashed with the hidden test patch, `git apply` failed, and the grader's `patch`
# fallback assumed the test patch was already applied and reversed it. Patches lose .github/ changes, and on
# dvc 2.7.3 test_requirements.txt, as in every other grade. The old reports are kept.
# Usage: EV=<python with SWE-EVO's swebench fork> bash scripts/swe/regrade.sh arm:instance_id ...
cd /c/dev/memory-context
mkdir -p results/swe-evo/logs
for pair in "$@"; do
  arm=${pair%%:*}; id=${pair#*:}; rid=evo-$arm-fix3
  preds=results/swe-evo/logs/$id.$rid.preds.jsonl
  node -e "
    const r=require('./results/swe-evo-$arm/runs/$id.json');
    const drop=c=>/^diff --git a\/\.github\//.test(c)||('$id'.endsWith('2.7.3')&&/^diff --git a\/test_requirements\.txt /.test(c));
    const patch=(r.patch||'').split(/(?=^diff --git )/m).filter(c=>!drop(c)).join('');
    require('fs').writeFileSync('$preds',JSON.stringify({instance_id:r.instance_id,model_name_or_path:'pi-$arm',model_patch:patch})+'\n')"
  rm -rf results/swe-evo/logs/run_evaluation/$rid/*/$id
  (cd results/swe-evo && PYTHONUTF8=1 PYTHONIOENCODING=utf-8 $EV ../../scripts/swe/evo-grade.py --dataset ../../data/swe/sweevo.jsonl \
    --predictions ../../$preds --run_id $rid --ids $id --max_workers 1 > logs/$id.$rid.log 2>&1)
  res=$(grep -E "^$id: " results/swe-evo/logs/$id.$rid.log | sed "s/^$id: //")
  applied=$(grep -c "Failed to apply patch" results/swe-evo/logs/run_evaluation/$rid/*/$id/run_instance.log 2>/dev/null)
  echo "$arm $id | ${res:-no report} | apply failures: ${applied:-?}"
done
echo REGRADE DONE
