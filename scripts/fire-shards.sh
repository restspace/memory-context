#!/usr/bin/env bash
# Fire one Cloud Routine run per shard through the routine's API trigger.
#
#   ROUTINE_FIRE_URL=... ROUTINE_TOKEN=... scripts/fire-shards.sh <n-shards> [config] [scenarios] [model] [tag]
#
# Copy the Fire URL and Token from the routine's API trigger (claude.ai/code/routines -> task -> Edit -> Trigger + -> API).
# The token is shown only once. ROUTINE_ID (the trig_... part of the URL) also works instead of the URL.
# Limits (research preview): 30 Run-now/API fires per routine per hour, 100 API fires per account per hour.
set -euo pipefail

n=${1:?usage: fire-shards.sh <n-shards> [config] [scenarios] [model] [tag]}
config=${2:-memory}
scenarios=${3:-scenarios/smoke.json}
model=${4:-}
tag=${5:-run}
: "${ROUTINE_FIRE_URL:=https://api.anthropic.com/v1/claude_code/routines/${ROUTINE_ID:?set ROUTINE_FIRE_URL or ROUTINE_ID}/fire}"
: "${ROUTINE_TOKEN:?set ROUTINE_TOKEN}"

for i in $(seq 1 "$n"); do
	payload="config=$config shard=$i/$n scenarios=$scenarios tag=$tag${model:+ model=$model}"
	body=$(node -e 'process.stdout.write(JSON.stringify({text: process.argv[1]}))' "$payload")
	echo "firing: $payload"
	curl -sS -X POST "$ROUTINE_FIRE_URL" \
		-H "Authorization: Bearer $ROUTINE_TOKEN" \
		-H "anthropic-beta: experimental-cc-routine-2026-04-01" \
		-H "content-type: application/json" \
		--data-binary "$body"
	echo
done
