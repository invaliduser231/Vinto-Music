#!/bin/sh
set -eu

# libdave and mlspp with Fluxer's DAVE v2 cipher suite, MIT and BSD-2-Clause.
commit=ca8c2ed60e88808750f9cc7e55812831296cb5b1
target=${1:-"$(dirname "$0")/../third-party"}

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
git clone -q --filter=blob:none --no-checkout https://github.com/fluxerapp/fluxer.git "$work"
git -C "$work" sparse-checkout set fluxer_voice/dave/third-party
git -C "$work" checkout -q "$commit"
rm -rf "$target"
cp -r "$work/fluxer_voice/dave/third-party" "$target"
