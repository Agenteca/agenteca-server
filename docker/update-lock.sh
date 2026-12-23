#!/usr/bin/env bash
# Writes package-lock.json, the exact versions of the libraries in the image, from the package.json
# files of agenteca-core and agenteca-server. Run it after a change of dependencies, or to take their
# latest corrections; it ends with the list of the known vulnerabilities.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
repos=$(cd "$here/../.." && pwd)
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
for repo in agenteca-core agenteca-server; do
  mkdir "$work/$repo"
  cp "$repos/$repo/package.json" "$work/$repo/"
done
echo '{"private":true,"workspaces":["agenteca-core","agenteca-server"]}' > "$work/package.json"
cd "$work"
npm install --package-lock-only --no-audit --no-fund
cp package-lock.json "$here/package-lock.json"
npm audit --omit=dev || true
