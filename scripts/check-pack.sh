#!/usr/bin/env bash
# Exercise the actual npm archives from a clean Linux checkout (no registry write).
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
target=${1:-}
case "$target" in
  pi) cd "$root/packages/pi" ;;
  dsh-desktop|dsh-android) cd "$root/packages/dsh" ;;
  *) echo "Usage: $0 pi|dsh-desktop|dsh-android" >&2; exit 2 ;;
esac

scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
# A desktop run must not ship a left-over Android probe. Never delete it.
if [[ $target == dsh-desktop ]]; then
  if [[ -e bin/relay-probe ]]; then
    echo "Use a clean desktop build without bin/relay-probe" >&2
    exit 1
  fi
  npm run pack:desktop
  mv dist/*.tgz "$scratch/"
else
  if [[ $target == dsh-android ]]; then export ROVEWIRE_PACK_TARGET=android; fi
  npm pack --silent --pack-destination "$scratch"
fi
archives=("$scratch"/*.tgz)
test "${#archives[@]}" -eq 1
archive=${archives[0]}
tar -tf "$archive" > "$scratch/entries"
if grep -Eq '(^|/)(node_modules|[.]github)/|[.]tgz$' "$scratch/entries"; then
  echo "Unexpected bundled dependencies, CI files or nested archive" >&2
  exit 1
fi
tar --same-permissions -xf "$archive" -C "$scratch"
pkg="$scratch/package"
cmp LICENSE "$pkg/LICENSE"
diff -qr dist "$pkg/dist"
sha256sum "$archive"

if [[ $target == pi ]]; then
  npm install --prefix "$scratch/consumer" --no-audit --no-fund --ignore-scripts --strict-peer-deps "$archive"
  cd "$scratch/consumer"
  node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { PiHostService } from '@rovewire-labs/pi-rovewire';
import '@rovewire-labs/pi-rovewire/protocol';
assert.equal(typeof PiHostService, 'function');
JS
  ./node_modules/.bin/pi-rovewire --help > help.txt
  grep -Fq 'pi-rovewire serve' help.txt
  exit
fi

cmp client.js "$pkg/client.js"
patch=$(node -p 'require(process.argv[1]).dsh.bundle.patch' "$pkg/package.json")
cmp cordis.patch.yml "$pkg/${patch#./}"
if [[ $target == dsh-android ]]; then
  cmp bin/relay-probe "$pkg/bin/relay-probe"
  test "$(stat -c %a "$pkg/bin/relay-probe")" = 755
else
  test ! -e "$pkg/bin/relay-probe"
fi
for version in 4.1.0 4.2.0; do
  host="$scratch/host-$version"
  npm install --prefix "$host" --no-audit --no-fund --strict-peer-deps --ignore-scripts \
    "@deepseek-ai/cordis@$version" "$archive"
  cp tests/packaged-cordis.mjs "$host/"
  node "$host/packaged-cordis.mjs"
  (cd "$host" && node --input-type=module <<'JS'
import assert from 'node:assert/strict';
import { apply } from '@rovewire-labs/dsh-rovewire/dsh-host';
import { access } from 'node:fs/promises';
assert.equal(typeof apply, 'function');
for (const name of ['client', 'package.json']) {
  await access(new URL(import.meta.resolve('@rovewire-labs/dsh-rovewire/' + name)));
}
JS
  )
done
