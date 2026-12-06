#!/usr/bin/env sh
# Gate 1 — code check. Fails on any TypeScript error except the 3 known ones inherited from the B2C copy.
cd "$(dirname "$0")/.." || exit 1
OUT=$(npx tsc --noEmit -p . 2>&1 | grep "error TS" \
  | grep -v "schedule-reconciler-1.ts(27,35): error TS2307" \
  | grep -v "routineButtons-1.ts(20,46): error TS2307" \
  | grep -v "routineCardRenderer.ts(156,104): error TS2339")
if [ -n "$OUT" ]; then echo "$OUT"; echo "Gate 1 FAILED: new TypeScript errors"; exit 1; fi
echo "Gate 1 passed: no new TypeScript errors"
