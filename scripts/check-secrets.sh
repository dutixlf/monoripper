#!/usr/bin/env bash
# Scan every commit reachable from <commit> (default HEAD) and the commit messages for secrets.
# Fails closed: without gitleaks, or on any finding outside .gitleaksignore, nothing may be pushed.
# MONORIPPER_PRIVATE_PATTERNS may name a local file with extended regular expressions, one per line,
# for private names that must not appear in new commits. Keep that file outside the repository.
set -euo pipefail

tip=$(git rev-parse --verify "${1:-HEAD}^{commit}")
cd "$(git rev-parse --show-toplevel)"
command -v gitleaks > /dev/null || { echo 'Secret scan: gitleaks 8.19 or newer is required' >&2; exit 1; }

gitleaks git --redact --no-banner --log-level warn --log-opts="$tip" .
git log --format='%an <%ae>%n%B' "$tip" | gitleaks stdin --redact --no-banner --log-level warn

if [ -n "${MONORIPPER_PRIVATE_PATTERNS:-}" ]; then
  [ -s "$MONORIPPER_PRIVATE_PATTERNS" ] || { echo 'Secret scan: MONORIPPER_PRIVATE_PATTERNS names no readable pattern file' >&2; exit 1; }
  range=$tip
  if git show-ref --verify --quiet refs/remotes/origin/main; then range="refs/remotes/origin/main..$tip"; fi
  added=$(mktemp)
  trap 'rm -f "$added" "$added.diff"' EXIT
  # Added lines, new file names ("+++ b/<path>"), authors and messages of commits that are not on origin/main yet.
  git log -p --format= --no-ext-diff --unified=0 "$range" > "$added.diff"
  { grep '^+' "$added.diff" || true; git log --format='%an <%ae>%n%B' "$range"; } > "$added"
  # Print only the count: a match is private by definition.
  hits=$(grep -ciE -f "$MONORIPPER_PRIVATE_PATTERNS" "$added" || true)
  if [ "$hits" != 0 ]; then echo "Secret scan: $hits new lines match private patterns" >&2; exit 1; fi
fi
echo "PASS: no secrets in history up to $tip"
