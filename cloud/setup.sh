#!/usr/bin/env bash
# Setup script for the Claude Code cloud environment (paste into the environment's "Setup script" box,
# or have it run `bash cloud/setup.sh`). Runs as root on Ubuntu 24.04; must exit 0 and should
# finish within five minutes so the environment cache is kept.
set -euo pipefail

need_major=22
need_minor=19 # pi 1.8.0 requires node >= 22.19.0 (node:sqlite with FTS5 is built in)

node_ok() {
	command -v node >/dev/null 2>&1 || return 1
	local v major minor
	v=$(node -p 'process.versions.node')
	major=${v%%.*}
	minor=$(echo "$v" | cut -d. -f2)
	[ "$major" -gt "$need_major" ] || { [ "$major" -eq "$need_major" ] && [ "$minor" -ge "$need_minor" ]; }
}

if ! node_ok; then
	echo "node $(node -v 2>/dev/null || echo none) is too old; installing Node 24 with n"
	# Downloads from nodejs.org. If the environment uses Limited network access,
	# add nodejs.org to its allowed domains.
	npm install -g n
	n 24
	hash -r
fi
node -e 'const {DatabaseSync}=require("node:sqlite");new DatabaseSync(":memory:").exec("create virtual table t using fts5(x)")' 2>/dev/null \
	&& echo "node $(node -v): node:sqlite FTS5 ok"

# The repository is already cloned into the working directory when this runs in a session;
# the cached setup snapshot only needs the global toolchain. npm ci runs per session (fast, cached).
if [ -f package-lock.json ]; then
	npm ci --no-audit --no-fund
fi

# LongMemEval-S dataset (about 280 MB). huggingface.co redirects the file to its CDN, so the allowed
# domains need both huggingface.co and *.hf.co (e.g. us.aws.cdn.hf.co).
# Downloaded only when a run needs it: set FETCH_LME=1, or the routine prompt calls this with it set.
if [ "${FETCH_LME:-0}" = "1" ] && [ ! -s data/longmemeval_s_cleaned.json ]; then
	mkdir -p data
	if ! curl -fsSL -o data/longmemeval_s_cleaned.json \
		"https://huggingface.co/datasets/xiaowu0162/longmemeval-cleaned/resolve/main/longmemeval_s_cleaned.json"; then
		rm -f data/longmemeval_s_cleaned.json
		echo "ERROR: LongMemEval-S download failed. Allow huggingface.co and *.hf.co in the environment's network access." >&2
		exit 1
	fi
	echo "downloaded LongMemEval-S: $(du -h data/longmemeval_s_cleaned.json | cut -f1)"
fi
