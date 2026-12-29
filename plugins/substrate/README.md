# Substrate sandboxes

A Substrate sandbox is a machine that runs in an [Agent Substrate](https://github.com/agent-substrate/substrate)
actor: a gVisor sandbox that Substrate suspends when idle and resumes on the next request. Sessions work there as on
any machine: the agents' tools, terminals and Files run in the sandbox.

## What it adds

- **Substrate sandbox** (kind `ate.substrate.sandbox`, implementing `pi.environments.machine`; configuration). Pi
  seeds one at Global; Editors make more with New. Each sandbox is one actor, named `pi-<hash of the thing's id>`, in
  the configured atespace, made from its size's actor template at its first connect. Deleting the sandbox deletes
  the actor and its files. Its ticks are the machines' (See, Use, Work here) and Details (Editor: its actor and
  atespace, its size and the sizes offered, and `setSize`).
- **Sizes**, like an orb's: each sandbox has one of the configured sizes (the first by default), picked in its
  Settings. Substrate sizes an actor by its template, so each size is a template of its own. A new size moves the
  actor to that size's template and suspends it; it resumes at the new size on the next connect, with its files in
  `/home/pi` and without its running programs.
- **Connections**: the server and each session's worker reach a sandbox through atenet-router's CONNECT tunnel,
  authenticated by the Pi Roam pod's SPIFFE certificate, to the actor's `pi-env-bridge`, which starts a pi-env daemon
  for each connection, as the image's user (`pi`). The router resumes a suspended actor on connect. Every call to
  Substrate's API has a 15 s deadline and ends when the connection is closed.

## For agents

No tools of their own: with Work on a sandbox your coding tools and terminals run there. Find sandboxes with
`pi__things__workspace__things({ kind: "ate__substrate__sandbox" })` and move there with
`pi__sessions__session__configure({ location: { machine, folder } })`.

## Configuration

The server's environment, with the defaults for a Pi Roam pod in the Substrate cluster:

| Variable | Default |
| --- | --- |
| `PI_SUBSTRATE_ATESPACE` | `pi-sandboxes` |
| `PI_SUBSTRATE_SIZES` | The sizes, a JSON list of `{name, template, cpuMillicores?, memoryBytes?}`, the default first (`scripts/cluster-up.sh` sets small, medium and large) |
| `PI_SUBSTRATE_TEMPLATE` | `pi-sandbox`: the one size, `standard`, without `PI_SUBSTRATE_SIZES` |
| `PI_SUBSTRATE_PORT` | `80` (the bridge's port in the actor) |
| `PI_SUBSTRATE_ROUTER` | `atenet-router.ate-system.svc:8444` |
| `PI_SUBSTRATE_API` | `api.ate-system.svc:443` |
| `PI_SUBSTRATE_CREDENTIALS` | `/run/podidentity.podcert.ate.dev/credential-bundle.pem` |
| `PI_SUBSTRATE_TRUST` | `/run/servicedns.podcert.ate.dev/trust-bundle.pem` |

The pod's SPIFFE ID must be in the router's `--ingress-allowed-spiffe-ids` and hold `editor` in the atespace's access
policy. The WorkerPool's limits must hold the largest size.
