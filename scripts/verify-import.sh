#!/usr/bin/env bash
# Verify the immutable import merges, not the current content of a moving package.
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
base=3fea4fd280a92c184661ae794633b64c95a077e9
pi=ba00b9e0f912f6deae4b0d3665b14416da6a5685
dsh=982c241319636b1804d2f12c988f610d70691e09
check() {
  local name=$1 previous=$2 merge=$3 source=$4
  git merge-base --is-ancestor "$merge" HEAD
  git merge-base --is-ancestor "$source" HEAD
  test "$(git rev-list --parents -n 1 "$merge")" = "$merge $previous $source"
  local original imported
  original=$(git rev-parse "$source^{tree}")
  imported=$(git rev-parse "$merge:packages/$name")
  test "$imported" = "$original"
  printf '%s: source=%s tree=%s import=%s\n' "$name" "$source" "$original" "$merge"
}
check pi "$base" "$pi" d0174272b111b7572727864cdf8743fee561ec87
check dsh "$pi" "$dsh" 2ee5fdf5f950450609ce265265402a5856336105
