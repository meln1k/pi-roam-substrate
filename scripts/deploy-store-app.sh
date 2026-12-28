#!/usr/bin/env bash
# Deploys celld-store/ (Pi Roam's stores as cells) to the celld fleet's bucket, through a port-forward to it. The
# store token comes from Secret pi-roam-store and travels as a Wrangler var: `celld deploy` does not read .dev.vars.
# celld and esbuild come from the flake (CELLD overrides celld).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CELLD="${CELLD:-$(nix build "path:$ROOT#celld" --no-link --print-out-paths)/bin/celld}"
export PATH="$PATH:$(nix build "path:$ROOT#esbuild" --no-link --print-out-paths)/bin"
work="$(mktemp -d)"
forward=
trap '[ -z "$forward" ] || kill $forward 2>/dev/null; rm -rf "$work"' EXIT

kubectl -n pi port-forward svc/celld-bucket 19000:9000 >/dev/null 2>&1 &
forward=$!
for _ in $(seq 1 30); do
	curl -s -o /dev/null http://127.0.0.1:19000/ && break
	kill -0 $forward 2>/dev/null || { echo "deploy-store-app: the port-forward to celld-bucket ended" >&2; exit 1; }
	sleep 1
done

cp "$ROOT/celld-store/index.js" "$work/"
# The token through the environment, never a process argument.
STORE_TOKEN="$(kubectl -n pi get secret pi-roam-store -o jsonpath='{.data.STORE_TOKEN}' | base64 -d)" node -e '
const fs = require("node:fs");
const config = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
config.vars = { STORE_TOKEN: process.env.STORE_TOKEN };
fs.writeFileSync(process.argv[2], JSON.stringify(config, null, "\t"), { mode: 0o600 });
' "$ROOT/celld-store/wrangler.json" "$work/wrangler.json"

export AWS_ACCESS_KEY_ID="$(kubectl -n pi get secret celld-bucket -o jsonpath='{.data.AWS_ACCESS_KEY_ID}' | base64 -d)"
export AWS_SECRET_ACCESS_KEY="$(kubectl -n pi get secret celld-bucket -o jsonpath='{.data.AWS_SECRET_ACCESS_KEY}' | base64 -d)"
"$CELLD" deploy "$work" --bucket s3://pi-roam-cells --endpoint http://127.0.0.1:19000 --region us-east-1
