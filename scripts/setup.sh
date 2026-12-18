#!/bin/sh
# Run with: ./scripts/setup.sh
# One-time setup on Linux: deps, git repo with initial commit, initial team.
set -e
case $0 in */*) cd "${0%/*}/.." ;; *) cd .. ;; esac

# Check everything first, so a missing program leaves nothing half-made.
missing=
for c in node npm git tmux; do
  command -v "$c" >/dev/null 2>&1 || missing="$missing $c"
done
if [ -n "$missing" ]; then
  echo "setup: not installed:$missing. Install, then run this again. Nothing was changed." >&2
  exit 1
fi
command -v claude >/dev/null 2>&1 || echo "setup: warning: claude is not on your PATH. Agents need it to start." >&2

npm install
if [ ! -e .git ]; then
  git init -b main
  git add -A
  git commit -m "Initial Backplane"
fi
node scripts/seed.js
