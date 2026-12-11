#!/usr/bin/env bash
# Mutation-test wrapper (EXECUTION_PROTOCOL.md §5/§7).
#
# WHY THIS EXISTS. Stryker mutates source files IN PLACE and restores them when it finishes.
# An interrupted run (Ctrl-C, timeout, OOM kill, a stopped agent) strands live mutations in the
# working tree; tests then fail in code nobody touched, which reads as "the repo is broken" and
# invites the wrong fix. Running Stryker directly against the working tree is a protocol violation
# in itself, so this runs it in a DISPOSABLE git worktree built from a commit.
#   1. It mutates COMMITTED state. Uncommitted work is invisible to it: commit first.
#   2. The worktree is removed on exit, including on failure; the HTML/JSON report is copied back
#      to reports/mutation/ in the real repo (gitignored).
#
# Usage:  scripts/mutate.sh [git-ref] [stryker args...]
# e.g.    scripts/mutate.sh
#         scripts/mutate.sh HEAD --mutate "src/modification/**/*.ts,src/shared/store.ts"
#         scripts/mutate.sh HEAD -c stryker.full.conf.mjs
set -euo pipefail

REF="${1:-HEAD}"
[ "$#" -gt 0 ] && shift

REPO_ROOT="$(git rev-parse --show-toplevel)"
TRACKER_DIR="$REPO_ROOT/packages/tracker"
cd "$TRACKER_DIR"

if [ ! -f stryker.conf.mjs ]; then
  echo "error: no stryker.conf.mjs at $TRACKER_DIR" >&2
  exit 1
fi

if [ -n "$(git status --porcelain)" ]; then
  echo "warning: working tree is dirty. This run measures '$REF', NOT your uncommitted changes."
fi

WORKTREE="$(mktemp -d -t intempt-js-mutate-XXXXXX)"
cleanup() {
  cd "$REPO_ROOT"
  git worktree remove --force "$WORKTREE" >/dev/null 2>&1 || true
  rm -rf "$WORKTREE" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

echo "-> worktree: $WORKTREE  (ref: $REF)"
git worktree add --detach "$WORKTREE" "$REF" >/dev/null

cd "$WORKTREE/packages/tracker"
echo "-> pnpm install --frozen-lockfile"
pnpm install --frozen-lockfile

echo "-> stryker run $*"
status=0
npx stryker run "$@" || status=$?

if [ -d reports/mutation ]; then
  mkdir -p "$TRACKER_DIR/reports"
  rm -rf "$TRACKER_DIR/reports/mutation"
  cp -r reports/mutation "$TRACKER_DIR/reports/mutation"
  echo "-> report: $TRACKER_DIR/reports/mutation/index.html"
fi
exit "$status"
