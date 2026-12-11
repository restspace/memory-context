#!/bin/bash
# hard.sh: 30 hard SWE-bench Verified tasks x 4 arms. Per task: run the arms in parallel, grade each while the
# image is present, then remove the image. Two tasks at a time. Stops at CAP dollars of total spend.
cd /c/dev/memory-context
V=/c/Users/james/AppData/Local/Temp/claude/s/080887640789/scratchpad/swevenv/Scripts/python
ARMS="full off32 compact32 mask10"
CAP=30
export SWE_MAX_VHDX_GROWTH_GB=45 SWE_MIN_FREE_GB=10

spent() {
  node -e "const fs=require('fs');let s=0;for(const a of '$ARMS'.split(' ')){const d='results/swe-hard-'+a+'/runs';if(!fs.existsSync(d))continue;for(const f of fs.readdirSync(d)){try{s+=JSON.parse(fs.readFileSync(d+'/'+f,'utf8')).totals?.cost||0}catch{}}}console.log(s.toFixed(2))"
}

one() {
  id=$1
  s=$(spent)
  if node -e "process.exit($s >= $CAP ? 0 : 1)"; then echo "CAP $id skipped (spent \$$s)"; return; fi
  if [ -e STOP_HARD ]; then echo "STOP $id skipped"; return; fi
  for arm in $ARMS; do
    out=results/swe-hard-$arm
    mkdir -p $out/logs
    node scripts/swe/run.ts --arm $arm --ids $id --out $out --concurrency 1 > $out/logs/$id.log 2>&1 &
  done
  wait
  line="$id"
  for arm in $ARMS; do
    out=results/swe-hard-$arm
    r=$out/runs/$id.json
    if [ ! -f $r ]; then line="$line | $arm NORUN"; continue; fi
    node -e "const r=require('./$r');require('fs').writeFileSync('$out/logs/$id.preds.jsonl',JSON.stringify({instance_id:r.instance_id,model_name_or_path:'pi-$arm',model_patch:r.patch||''})+'\n')"
    (cd $out && PYTHONUTF8=1 PYTHONIOENCODING=utf-8 $V ../../scripts/swe/grade.py -d SWE-bench/SWE-bench_Verified -p logs/$id.preds.jsonl -i $id -id hard-$arm --max_workers 1 > logs/$id.grade.log 2>&1)
    res=$(grep -E "Instances resolved: " $out/logs/$id.grade.log | grep -oE "[0-9]+$")
    info=$(node -e "const r=require('./$r');console.log((r.error?'ERR ':'')+'\$'+(r.totals?.cost||0).toFixed(3)+' '+r.tool_calls+'t '+((r.ms||0)/60000).toFixed(0)+'m')")
    line="$line | $arm ${res:-?} $info"
  done
  img=$(echo "swebench/sweb.eval.x86_64.${id//__/_1776_}:latest" | tr 'A-Z' 'a-z')
  docker rmi -f $img > /dev/null 2>&1
  free=$(df -BG /c | awk 'NR==2{print $4}')
  echo "$line | free $free | spent \$$(spent)"
}
export -f one spent
export V ARMS CAP

cat ${LIST:-data/swe/hard30.txt} | tr -d '\r' | xargs -P 2 -I{} bash -c 'one {}'
echo "HARD DONE spent \$$(spent)"
