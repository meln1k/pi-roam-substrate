#!/usr/bin/env bash
# Prints a fresh owner sign-in link from the running Pi Roam server. It works once and expires after 10 minutes.
# `pi-roam login --link` can't make one: it asks Pi's supervisor, and the pod runs the server without one, so this asks
# the server's local socket the same question. The link points at ConfigMap pi-roam's publicHost when one is set.
# KUBECTL overrides the kubectl command, such as "sudo kubectl --kubeconfig /etc/rancher/k3s/k3s.yaml".
set -euo pipefail

KUBECTL=${KUBECTL:-kubectl}
host=$($KUBECTL -n pi get configmap pi-roam -o jsonpath='{.data.publicHost}' 2>/dev/null || true)
$KUBECTL -n pi exec -i pi-roam-0 -c pi-roam -- sh -c \
	'cd /tmp && PI=$(ls -d /nix/store/*-pi-roam-[0-9]*/opt/pi | head -n1) PUBLIC_HOST="$1" exec node --conditions=source --disable-warning=ExperimentalWarning --input-type=module' \
	sh "$host" <<'EOF'
const { askServer } = await import(`${process.env.PI}/apps/roam/src/local-socket.ts`);
const reply = await askServer("/var/lib/pi/data", { kind: "command", name: "owner-link" }, 10000);
const link = new URL(reply.answer.value);
if (process.env.PUBLIC_HOST) Object.assign(link, { protocol: "https:", host: process.env.PUBLIC_HOST, port: "" });
console.log(link.href);
EOF
