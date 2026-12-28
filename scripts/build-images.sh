#!/usr/bin/env bash
# Builds this prototype's images with Nix (flake.nix) and pushes them to the local registry (localhost:5001):
#   pi-roam      the Pi Roam fork (stores in cellDST cells) run from source, with the Substrate plugin
#   pi-sandbox   the Substrate actor: pi-env's daemon behind pi-env-bridge
#   celld        cellDST, from its own flake
# The flake pins Pi, cellDST and Substrate and applies patches/ itself. Substrate's own images are built by its
# installer from the flake's patched source (scripts/cluster-up.sh). Needs nix (with flakes) and docker.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
REGISTRY="${REGISTRY:-localhost:5001}"
# path: because Nix's libgit2 can't open this repository (SHA-256 object format).
FLAKE="path:$ROOT"

for image in pi-roam pi-sandbox celld; do
	archive="$(nix build "$FLAKE#$image-image" --no-link --print-out-paths)"
	loaded="$(docker load <"$archive" | sed -n 's/^Loaded image: //p')"
	docker tag "$loaded" "$REGISTRY/$image:dev"
	docker push "$REGISTRY/$image:dev"
done
