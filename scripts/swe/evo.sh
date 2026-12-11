#!/bin/bash
# evo.sh: SWE-EVO tasks x arms. Per task: grade the gold patch (skip the task unless it resolves), run the arms
# in parallel, grade each, then remove the task image. Two tasks at a time. Stops at CAP dollars of total spend.
# Usage: EV=<python with SWE-EVO's swebench fork> LIST=data/swe/evo-large.txt CAP=20 bash scripts/swe/evo.sh
cd /c/dev/memory-context
ARMS=${ARMS:-"full off32 compact32"}
CAP=${CAP:-20}
export SWE_MAX_VHDX_GROWTH_GB=${SWE_MAX_VHDX_GROWTH_GB:-45} SWE_MIN_FREE_GB=${SWE_MIN_FREE_GB:-10}
mkdir -p results/swe-evo/logs

spent() {
  node -e "const fs=require('fs');let s=0;for(const a of '$ARMS'.split(' ')){const d='results/swe-evo-'+a+'/runs';if(!fs.existsSync(d))continue;for(const f of fs.readdirSync(d)){try{s+=JSON.parse(fs.readFileSync(d+'/'+f,'utf8')).totals?.cost||0}catch{}}}console.log(s.toFixed(2))"
}

grade() { # grade <predictions|gold> <run_id> <id> -> "resolved=... F2P a/b P2P c/d"
  (cd results/swe-evo && PYTHONUTF8=1 PYTHONIOENCODING=utf-8 $EV ../../scripts/swe/evo-grade.py --dataset ../../data/swe/sweevo.jsonl \
    --predictions $1 --run_id $2 --ids $3 --max_workers 1 > logs/$3.$2.log 2>&1)
  grep -E "^$3: " results/swe-evo/logs/$3.$2.log | sed "s/^$3: //" | sed 's/resolved=//'
}

one() {
  id=$1
  s=$(spent)
  if node -e "process.exit($s >= $CAP ? 0 : 1)"; then echo "CAP $id skipped (spent \$$s)"; return; fi
  if [ -e STOP_EVO ]; then echo "STOP $id skipped"; return; fi
  image=$(grep -F "\"instance_id\": \"$id\"" data/swe/sweevo.jsonl | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).image))")
  gold=$(grade gold evo-gold $id)
  line="$id | gold ${gold:-?}"
  if [[ "$gold" == True* ]]; then
    for arm in $ARMS; do
      out=results/swe-evo-$arm
      mkdir -p $out/logs
      node scripts/swe/run.ts --arm $arm --dataset data/swe/sweevo.jsonl --ids $id --out $out --concurrency 1 --timeout 3600 > $out/logs/$id.log 2>&1 &
    done
    wait
    for arm in $ARMS; do
      out=results/swe-evo-$arm
      r=$out/runs/$id.json
      if [ ! -f $r ]; then line="$line | $arm NORUN"; continue; fi
      node -e "const r=require('./$r');require('fs').writeFileSync('$out/logs/$id.preds.jsonl',JSON.stringify({instance_id:r.instance_id,model_name_or_path:'pi-$arm',model_patch:r.patch||''})+'\n')"
      res=$(grade ../swe-evo-$arm/logs/$id.preds.jsonl evo-$arm $id)
      info=$(node -e "const r=require('./$r');console.log((r.error?'ERR ':'')+'\$'+(r.totals?.cost||0).toFixed(3)+' '+r.tool_calls+'t '+(r.compactions?r.compactions+'c ':'')+(r.memory_calls?r.memory_calls+'mq ':'')+((r.ms||0)/60000).toFixed(0)+'m')")
      line="$line | $arm ${res:-?} $info"
    done
  fi
  docker rmi -f $(docker image inspect -f '{{.Id}}' $image 2>/dev/null) > /dev/null 2>&1
  free=$(df -BG /c | awk 'NR==2{print $4}')
  echo "$line | free $free | spent \$$(spent)"
}
export -f one spent grade
export EV ARMS CAP

cat ${LIST:-data/swe/evo-large.txt} | tr -d '\r' | xargs -P 2 -I{} bash -c 'one {}'
echo "EVO DONE spent \$$(spent)"
