#!/usr/bin/env bash
# Fire one Cloud Routine run per shard through the routine's API trigger.
#
#   ROUTINE_FIRE_URL=... ROUTINE_TOKEN=... scripts/fire-shards.sh <n-shards> [config] [scenarios] [model] [tag]
#   BENCHMARK=lme-s VARIANT=grouped SAMPLE=10 ... scripts/fire-shards.sh 10 "" "" openrouter/openai/gpt-6-luna lme1
#
# Copy the Fire URL and Token from the routine's API trigger (claude.ai/code/routines -> task -> Edit -> Trigger + -> API).
# The token is shown only once. ROUTINE_ID (the trig_... part of the URL) also works instead of the URL.
# Limits (research preview): 30 Run-now/API fires per routine per hour, 100 API fires per account per hour.
set -euo pipefail

# Credentials live outside the repo (never commit them). Default: ~/.secrets/memory-context.env containing
#   ROUTINE_FIRE_URL='https://api.anthropic.com/v1/claude_code/routines/trig_.../fire'
#   ROUTINE_TOKEN='...'
secrets=${MEMORY_CONTEXT_SECRETS:-$HOME/.secrets/memory-context.env}
if [ -f "$secrets" ]; then
	set -a # export what the file assigns, with or without "export"
	# shellcheck disable=SC1090
	. "$secrets"
	set +a
fi

n=${1:?usage: fire-shards.sh <n-shards> [config] [scenarios] [model] [tag]}
config=${2:-memory}; config=${config:-memory}
scenarios=${3:-scenarios/smoke.json}; scenarios=${scenarios:-scenarios/smoke.json}
model=${4:-}
tag=${5:-run}
: "${ROUTINE_FIRE_URL:=https://api.anthropic.com/v1/claude_code/routines/${ROUTINE_ID:?set ROUTINE_FIRE_URL or ROUTINE_ID}/fire}"
: "${ROUTINE_TOKEN:?set ROUTINE_TOKEN}"

for i in $(seq 1 "$n"); do
	if [ "${BENCHMARK:-scenarios}" = "lme-s" ]; then
		payload="benchmark=lme-s shard=$i/$n tag=$tag variant=${VARIANT:-base}${model:+ model=$model}${SAMPLE:+ sample=$SAMPLE}"
	else
		payload="config=$config shard=$i/$n scenarios=$scenarios tag=$tag${model:+ model=$model}"
	fi
	body=$(node -e 'process.stdout.write(JSON.stringify({text: process.argv[1]}))' "$payload")
	echo "firing: $payload"
	curl -sS --fail-with-body -X POST "$ROUTINE_FIRE_URL" \
		-H "Authorization: Bearer $ROUTINE_TOKEN" \
		-H "anthropic-version: 2023-06-01" \
		-H "anthropic-beta: experimental-cc-routine-2026-04-01" \
		-H "content-type: application/json" \
		--data-binary "$body"
	echo
done
