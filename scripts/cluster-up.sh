#!/usr/bin/env bash
# Brings up the whole prototype on a single-node k3s cluster on this machine (made for an Amp orb: Debian, sudo, no
# KVM, kernel 6.1, a link-local default route):
#   1. k3s with a private node IP on dummy0, the local registry (localhost:5001, kind-registry:5000 in the cluster)
#   2. this prototype's images, built by scripts/build-images.sh and pushed to that registry
#   3. Agent Substrate (patched for kernels before 6.6), installed with its kind profile, gVisor only, and its gVisor
#      worker image
#   4. the pi-sandbox WorkerPool, atespace, access policy and the ActorTemplate of the current sandbox image
#   5. the celld fleet and its bucket, the Pi Roam store app deployed to it, then Pi Roam
# The machine needs only nix (with flakes), docker and sudo. Steps 4 and 5 deploy the images by digest, so a rerun after
# a change rolls it out. Each step is safe to repeat.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BUILD="$ROOT/.build"
SUBSTRATE_SRC="${SUBSTRATE_SRC:-$BUILD/substrate}"
NODE_IP=10.200.0.1
K3S_VERSION=v1.37.4+k3s1
REGISTRY_IMAGE=registry@sha256:b16f50434f3fc0f545c4b340b166b0d80f229c027859729bff1407396d006586
# Go runs Substrate's installer and ip makes the node's network; the flake pins both, so a machine needs only nix and
# docker. ip is named by its path, because sudo doesn't keep PATH.
export PATH="$(nix build "path:$ROOT#go" --no-link --print-out-paths)/bin:$HOME/go/bin:$PATH"
IP="$(nix build "path:$ROOT#iproute2^out" --no-link --print-out-paths)/bin/ip"
mkdir -p "$BUILD"

step() { printf '\n== %s\n' "$*"; }
fail() {
	echo "cluster-up: $*" >&2
	exit 1
}

# The digest the local registry holds for `<image>:dev`; fails when it holds none.
digest() {
	local accept='application/vnd.oci.image.index.v1+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json'
	local found
	found=$(curl -fsI -H "Accept: $accept" "localhost:5001/v2/$1/manifests/dev" | tr -d '\r' |
		awk -F': ' 'tolower($1)=="docker-content-digest"{print $2}') || true
	[ -n "$found" ] || fail "the registry holds no $1:dev"
	echo "$found"
}

# Starts orb service `name` with `command` unless it runs; fails when it won't start.
service() {
	local name=$1 command=$2
	if ! amp orb service list 2>/dev/null | grep -qE "^amp-svc-$name\.service .* running"; then
		amp orb service start "$name" --command "$command" || fail "orb service $name did not start"
	fi
}

# Waits up to `seconds` for `command…` to succeed.
await() {
	local seconds=$1
	shift
	local deadline=$((SECONDS + seconds))
	until "$@" >/dev/null 2>&1; do
		[ $SECONDS -lt $deadline ] || fail "timed out after ${seconds}s waiting for: $*"
		sleep 2
	done
}

step "k3s and the registry"
"$IP" link show dummy0 >/dev/null 2>&1 || sudo "$IP" link add dummy0 type dummy
if ! "$IP" addr show dummy0 | grep -q "$NODE_IP"; then
	sudo "$IP" link set dummy0 up
	sudo "$IP" addr add "$NODE_IP/24" dev dummy0
fi
sudo sysctl -q net.ipv4.conf.all.proxy_arp=1 net.ipv4.neigh.default.gc_thresh3=32768
if ! command -v k3s >/dev/null; then
	curl -sfL -o /tmp/k3s "https://github.com/k3s-io/k3s/releases/download/${K3S_VERSION/+/%2B}/k3s"
	sudo install -m755 /tmp/k3s /usr/local/bin/k3s
	sudo ln -sf /usr/local/bin/k3s /usr/local/bin/kubectl
fi
sudo mkdir -p /etc/rancher/k3s
printf 'mirrors:\n  "localhost:5001":\n    endpoint:\n      - "http://localhost:5001"\n' |
	sudo tee /etc/rancher/k3s/registries.yaml >/dev/null
service dockerd 'sudo /usr/bin/dockerd --group 0'
service k3s "sudo /usr/local/bin/k3s server --write-kubeconfig-mode 644 --disable traefik --disable metrics-server \
	--node-name orb --node-ip $NODE_IP --flannel-iface dummy0"
await 180 kubectl --kubeconfig /etc/rancher/k3s/k3s.yaml get nodes
mkdir -p ~/.kube && sudo cat /etc/rancher/k3s/k3s.yaml >~/.kube/config && chmod 600 ~/.kube/config
kubectl wait --for=condition=Ready node/orb --timeout=120s
await 60 docker info
if [ "$(docker inspect -f '{{.State.Running}}' kind-registry 2>/dev/null)" != "true" ]; then
	docker rm -f kind-registry >/dev/null 2>&1 || true
	docker run -d --restart=always -p 127.0.0.1:5001:5000 -p "$NODE_IP:5000:5000" --name kind-registry "$REGISTRY_IMAGE"
fi
await 60 curl -fs localhost:5001/v2/

step "images"
"$ROOT/scripts/build-images.sh"

step "Agent Substrate"
# The flake's patched source, copied out of the store: the installer builds with ko there and needs it writable.
patched="$(nix build "path:$ROOT#substrate-src" --no-link --print-out-paths)"
if [ "$(cat "$SUBSTRATE_SRC/.nix-source" 2>/dev/null)" != "$patched" ]; then
	rm -rf "$SUBSTRATE_SRC"
	cp -r --no-preserve=mode,ownership "$patched" "$SUBSTRATE_SRC"
	echo "$patched" >"$SUBSTRATE_SRC/.nix-source"
fi
cd "$SUBSTRATE_SRC"
# The copy has no .git of its own; keep the installer's git from finding this repository around it.
export GIT_CEILING_DIRECTORIES="$BUILD"
export ATE_INSTALL_KIND=true
# atenet-client is Substrate's own CLI client (kubectl ate proxy); pi-roam is the Pi Roam pod.
go run ./cmd/ate-setup --context default deploy ate-system --credential-provider='{"name":"k8s.io"}' \
	--ingress-allowed-spiffe-ids=spiffe://cluster.local/ns/ate-system/sa/atenet-client,spiffe://cluster.local/ns/pi/sa/pi-roam \
	--sandbox-classes=gvisor
go install ./cmd/kubectl-ate
# atelet pulls images itself, from kind's in-network name for the registry.
kubectl apply -f "$ROOT/deploy/substrate/kind-registry.yaml"
worker=$(go run ./cmd/ate-setup --context default publish worker-images | awk '$1=="ateworker-gvisor:"{print $2}')
[ -n "$worker" ] || fail "ate-setup published no ateworker-gvisor image"

step "Pi sandboxes"
sed "s#\${WORKER_IMAGE}#$worker#" "$ROOT/deploy/substrate/pi-sandbox-pool.yaml.tmpl" | kubectl apply -f -
kubectl ate get atespace pi-sandboxes >/dev/null 2>&1 || kubectl ate create atespace pi-sandboxes
policy="$ROOT/deploy/substrate/pi-sandboxes-policy.yaml"
if current=$(kubectl ate get access-policy -a pi-sandboxes -o json 2>/dev/null); then
	# An update names the version it replaces (uid and version, as `get` prints them).
	sed "s#^  name: default\$#  name: default\n  uid: $(jq -r .metadata.uid <<<"$current")\n  version: \"$(jq -r .metadata.version <<<"$current")\"#" \
		"$policy" >"$BUILD/pi-sandboxes-policy.yaml"
	kubectl ate update access-policy -a pi-sandboxes -f "$BUILD/pi-sandboxes-policy.yaml"
else
	kubectl ate create access-policy -a pi-sandboxes -f "$policy"
fi
# The sandbox sizes, each an ActorTemplate of its own (Substrate sizes an actor by its template): name, CPU in
# thousandths, memory in bytes. The first is the default. The WorkerPool's limits must hold the largest.
SIZES=(
	"small 1000 1073741824"
	"medium 2000 4294967296"
	"large 4000 8589934592"
)
# Templates can't be updated, so each version of each size's filled-in template (its sandbox image included) has its
# own, named by its hash. The new ones are made first; then the actors of older ones go (their files with them; each
# sandbox makes a new actor at its next connect) and so do the older templates. Pi Roam's pod gets the sizes as JSON
# (PI_SUBSTRATE_SIZES).
sandbox_image="localhost:5001/pi-sandbox@$(digest pi-sandbox)"
templates=$(kubectl ate get actor-template -a pi-sandboxes -o json)
current=()
sizes_json="[]"
for size in "${SIZES[@]}"; do
	read -r name cpu memory <<<"$size"
	file="$BUILD/pi-sandbox-template-$name.yaml"
	sed -e "s#\${IMAGE}#$sandbox_image#" -e "s#\${CPU_MILLICORES}#$cpu#" -e "s#\${MEMORY_BYTES}#$memory#" \
		"$ROOT/deploy/substrate/pi-sandbox-template.yaml.tmpl" >"$file"
	template="pi-sandbox-$(sha256sum "$file" | cut -c1-12)"
	sed -i "s#\${NAME}#$template#" "$file"
	if ! jq -e --arg t "$template" '.actorTemplates[]? | select(.metadata.name == $t)' <<<"$templates" >/dev/null; then
		kubectl ate create actor-template -f "$file"
	fi
	current+=("$template")
	sizes_json=$(jq -c --arg n "$name" --arg t "$template" --argjson c "$cpu" --argjson m "$memory" \
		'. + [{name: $n, template: $t, cpuMillicores: $c, memoryBytes: $m}]' <<<"$sizes_json")
done
keep=$(printf '%s\n' "${current[@]}" | jq -R . | jq -sc .)
actors=$(kubectl ate get actors -a pi-sandboxes -o json)
for actor in $(jq -r --argjson keep "$keep" '.actors[]? | select(.actorTemplate.name as $t | $keep | index($t) | not) |
	.metadata.name | select(test("^pi-[0-9a-f]{24}$"))' <<<"$actors"); do
	kubectl ate delete actor "$actor" -a pi-sandboxes
done
for old in $(jq -r --argjson keep "$keep" '.actorTemplates[]?.metadata.name | select(test("^pi-sandbox(-[0-9a-f]{12})?$")) |
	select(. as $t | $keep | index($t) | not)' <<<"$templates"); do
	kubectl ate delete actor-template "$old" -a pi-sandboxes
done

step "celld and Pi Roam"
kubectl create namespace pi --dry-run=client -o yaml | kubectl apply -f -
kubectl -n pi get secret celld-bucket >/dev/null 2>&1 ||
	kubectl -n pi create secret generic celld-bucket --from-literal=AWS_ACCESS_KEY_ID=celld \
		--from-file=AWS_SECRET_ACCESS_KEY=<(openssl rand -hex 20)
kubectl -n pi get secret pi-roam-store >/dev/null 2>&1 ||
	kubectl -n pi create secret generic pi-roam-store --from-file=STORE_TOKEN=<(openssl rand -hex 32)
# An OpenCode Go key in the environment becomes the Pi's model provider (models.json in pi-roam.yaml.tmpl). Read from a
# file, not argv; applied server-side, so no last-applied annotation keeps a copy of it.
if [ -n "${OPENCODE_API_KEY:-}" ]; then
	kubectl -n pi create secret generic opencode --from-file=OPENCODE_API_KEY=<(printf %s "$OPENCODE_API_KEY") \
		--dry-run=client -o yaml | kubectl apply --server-side --field-manager=cluster-up -f -
fi
celld=$(digest celld)
pi_roam=$(digest pi-roam)
# A Job's pod template can't change; this one only makes the bucket when it is missing, so it runs afresh each time.
kubectl -n pi delete job celld-bucket-init --ignore-not-found
sed "s#\${IMAGE}#localhost:5001/celld@$celld#" "$ROOT/deploy/pi/celld.yaml.tmpl" | kubectl apply -f -
kubectl -n pi wait --for=condition=complete job/celld-bucket-init --timeout=180s
"$ROOT/scripts/deploy-store-app.sh"
kubectl -n pi rollout status statefulset/celld --timeout=180s
kubectl apply -f "$ROOT/deploy/pi/pi-roam-policy.yaml"
# A new template or image changes the pod spec, so the Pi restarts onto it.
sed -e "s#\${IMAGE}#localhost:5001/pi-roam@$pi_roam#" -e "s#\${SANDBOX_SIZES}#$sizes_json#" \
	"$ROOT/deploy/pi/pi-roam.yaml.tmpl" | kubectl apply -f -
kubectl -n pi rollout status statefulset/pi-roam --timeout=300s
"$ROOT/scripts/owner-link.sh" || true
