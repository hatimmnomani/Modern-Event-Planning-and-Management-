#!/bin/sh
# Mac and Linux: run  sh start.sh  in this folder
cd "$(dirname "$0")" || exit 1
if ! node -e 'const [a,b]=process.versions.node.split(".").map(Number);process.exit(a>22||(a===22&&b>=18)?0:1)' 2>/dev/null; then
  echo "Install Node.js 24 (LTS) from https://nodejs.org, then run this again."; exit 1
fi
[ -d node_modules ] || npm ci --omit=dev || exit 1
exec node server/index.ts
