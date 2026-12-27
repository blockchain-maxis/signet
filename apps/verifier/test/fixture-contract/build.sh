#!/usr/bin/env bash
#
# Build the rebuild-test fixture in the pinned stellar-cli container (#1157).
#
#   build.sh          refresh fixture.tar.gz and fixture.wasm in place
#   build.sh --check  fail if either differs from the crate's source (CI)
#
# The container run mirrors the argv `rebuildSep58` replays
# (apps/verifier/src/tiers/sep58.ts), and the wasm records it as SEP-58 meta.
# There is no `source_uri`, so the source is found by its sha256 alone.
#
# PINNED_IMAGE is an input: the single-arch image digest, and the tag it came
# from. To move to another image, edit it (and rust-toolchain.toml), then run
# this script.
#
# Needs git >= 2.42 (`git archive --mtime`), gzip, tar and docker, or the
# engine named by VERIFIER_CONTAINER_ENGINE.
set -euo pipefail

HERE=$(cd "$(dirname "$0")" && pwd)
ENGINE="${VERIFIER_CONTAINER_ENGINE:-docker}"
MODE="${1:---build}"
SOURCES=(Cargo.toml Cargo.lock rust-toolchain.toml src)

if [ "$MODE" != "--build" ] && [ "$MODE" != "--check" ]; then
  echo "usage: build.sh [--build|--check]" >&2
  exit 2
fi

IMAGE=$(sed -n 's/^image=//p' "$HERE/PINNED_IMAGE")
WORK=$(mktemp -d)

cleanup() {
  # The image's user owns target/, so only a container can remove it.
  if [ -d "$WORK/fixture/target" ]; then
    "$ENGINE" run --rm --entrypoint rm -v "$WORK/fixture:/source" "$IMAGE" \
      -rf /source/target >/dev/null || true
  fi
  rm -rf "$WORK"
}
trap cleanup EXIT

# Archive the working tree's sources, committed or not, through a throwaway
# index. The fixed mtime and umask and the disabled CRLF conversion make the
# tar depend on the file contents only.
archive() {
  local root prefix tree
  root=$(git -C "$HERE" rev-parse --show-toplevel)
  prefix=$(git -C "$HERE" rev-parse --show-prefix)
  (cd "$HERE" && GIT_INDEX_FILE="$WORK/index" git add -- "${SOURCES[@]}")
  tree=$(GIT_INDEX_FILE="$WORK/index" git -C "$root" write-tree --prefix="$prefix")
  git -C "$root" -c core.autocrlf=false -c tar.umask=0022 archive \
    --format="$1" --mtime='2026-01-01T00:00:00Z' --prefix=fixture/ "$tree"
}

# Compare the tars, not the .tar.gz: gzip output varies with the zlib version,
# and source_sha256 only has to match the committed archive.
archive tar >"$WORK/fresh.tar"
if [ -f "$HERE/fixture.tar.gz" ] && gzip -dc "$HERE/fixture.tar.gz" | cmp -s - "$WORK/fresh.tar"; then
  cp "$HERE/fixture.tar.gz" "$WORK/fixture.tar.gz"
elif [ "$MODE" = "--check" ]; then
  echo "::error::fixture.tar.gz differs from the crate's source; run build.sh and commit the result"
  exit 1
else
  archive tar.gz >"$WORK/fixture.tar.gz"
fi

SOURCE_SHA256=$(sha256sum "$WORK/fixture.tar.gz" | cut -d' ' -f1)
tar -xzf "$WORK/fixture.tar.gz" -C "$WORK"
# The image runs as its own user, which has to create target/ in here.
chmod -R a+rwX "$WORK/fixture"

TOOLCHAIN=$("$ENGINE" run --rm --entrypoint rustup "$IMAGE" default | cut -d' ' -f1)
"$ENGINE" run --rm -v "$WORK/fixture:/source" -e "RUSTUP_TOOLCHAIN=$TOOLCHAIN" "$IMAGE" \
  contract build --locked \
  --meta "bldimg=$IMAGE" \
  --meta "bldopt=--locked" \
  --meta "source_sha256=$SOURCE_SHA256"

BUILT="$WORK/fixture/target/wasm32v1-none/release/fixture.wasm"
if [ "$MODE" = "--build" ]; then
  cp "$WORK/fixture.tar.gz" "$HERE/fixture.tar.gz"
  cat "$BUILT" >"$HERE/fixture.wasm"
  echo "refreshed fixture.tar.gz ($SOURCE_SHA256) and fixture.wasm"
elif [ ! -f "$HERE/fixture.wasm" ] || ! cmp -s "$BUILT" "$HERE/fixture.wasm"; then
  echo "::error::fixture.wasm differs from a fresh build; run build.sh and commit the result"
  exit 1
else
  echo "ok fixture.tar.gz and fixture.wasm"
fi
