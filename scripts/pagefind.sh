#!/usr/bin/env bash
set -euo pipefail

# Build the Pagefind index for the already-rendered public/ directory.
# Uses a local binary when present, otherwise the same pinned version as CI.
cd "$(dirname "$0")/.."

SITE="${1:-public}"

if command -v pagefind >/dev/null 2>&1; then
  pagefind --site "$SITE"
elif command -v npx >/dev/null 2>&1; then
  npx --yes pagefind@1.5.0 --site "$SITE"
else
  echo "pagefind not found (install it or npx); search index was not built" >&2
  exit 127
fi
