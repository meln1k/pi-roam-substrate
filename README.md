# Pi Roam on cellDST with Substrate sandboxes

A prototype that runs [Pi Roam](https://github.com/earendil-works/pi/tree/main/apps/roam) with its stores kept in
[cellDST](https://github.com/meln1k/cellDST) cells and its coding sandboxes run as
[Agent Substrate](https://github.com/agent-substrate/substrate) actors, all on one k3s cluster.

## How the pieces fit

```
browser ──► Pi Roam (StatefulSet pi-roam, namespace pi)
              │  server and session stores: local SQLite copy, every write committed to a celld cell first
              ├──► celld fleet (StatefulSet celld, 2 nodes, rustfs bucket) running celld-store/
              │
              │  plugin ate.substrate: one machine kind, "Substrate sandbox"
              └──► Substrate API (gRPC, pod SPIFFE cert) ── creates / deletes actors from ActorTemplate pi-sandbox-<hash>
                   Substrate router ── GET /pi-env (WebSocket upgrade) ──► actor :80 pi-env-bridge ──► pi-env daemon
```

- **Store fork** ([patches/pi-roam-celld-store.patch](patches/pi-roam-celld-store.patch)): adds
  `apps/roam/src/celld-store.ts` and hooks it into `openPrivateStore`, the server's start, restores and
  `pi-roam migrate`. The server store maps to cell `<pi>/server` and each session to `<pi>/session/<id>`. Reads use
  the local copy, on a connection of their own. Each commit goes to the cell first with sequence fencing (409 on a
  conflict), then to the copy, whose sequence number lives in the copy itself. Commits over 4 MiB go up in parts and
  apply in one transaction of the cell. Set by `PI_ROAM_CELLD_URL`, `PI_ROAM_CELLD_TOKEN` and `PI_ROAM_CELLD_PI`;
  the image's entrypoint sets `PI_ROAM_CELLD_DATA_DIR`, and the server refuses to start when it isn't its data folder.
- **Opening a store** compares the copy with its cell. A copy behind the cell (a fresh volume, a crash mid-commit) is
  rebuilt from it. A store moving onto celld seeds an empty cell. A restore or a migration marks the stores it
  replaced, and they replace their cells. A copy ahead of its cell, or one never on celld beside a cell with data, is
  refused with nothing changed: remove the copy to take the cell's state, or start once with
  `PI_ROAM_CELLD_RESEED=1` to make the copy the cell's.
- **Store app** ([celld-store/](celld-store)): the cell program that holds a store's SQLite and serves a paged dump,
  staged parts and commits.
- **Machine kind plugin** ([plugins/substrate/](plugins/substrate)): kind `ate.substrate.sandbox`. A sandbox's actor
  is made at its first connect; deleting the sandbox deletes the actor. The worker side reaches pi-env through the
  router.
- **Actor image** (built by the flake from [actor/bridge](actor/bridge)): pi-env's daemon behind `pi-env-bridge`,
  which upgrades `GET /pi-env` to the daemon's stdin and stdout. The router only carries HTTP, so a raw TCP connection
  is not an option. The bridge runs as root for port 80 and starts each daemon as `pi`, so agents' commands run as
  `pi`. pi-env's token only matches a stream to its client; who may connect is Substrate's to decide (the router's
  SPIFFE allowlist and the atespace's access policy).
- **Substrate patch** ([patches/substrate-legacy-overlay.patch](patches/substrate-legacy-overlay.patch)): when the
  kernel refuses overlayfs `lowerdir+` (before 6.7, or 6.6.23), image mounts fall back to `mount(2)`.
- **Manifests** ([deploy/](deploy)): the sandbox WorkerPool, ActorTemplate (memory snapshots, `/home/pi` durable) and
  access policy; the celld fleet; Pi Roam. They are templates: `cluster-up.sh` fills in image digests and the
  template's name.

## Build it with Nix

[flake.nix](flake.nix) pins Pi, cellDST and Substrate at the tested commits and applies [patches/](patches) to them.
Everything builds from there: Pi Roam's tree (npm dependencies, built packages, offline model catalog), pi-env's
daemon, the bridge, Pi Roam's entrypoint, and both images with `dockerTools`. celld and its image come from cellDST's
own flake.

```sh
nix build path:.#pi-roam-image      # also: pi-sandbox-image, celld-image, pi-roam, pi-env, pi-env-bridge
nix build path:.#pi-src             # the patched sources, to read: pi-src, substrate-src
```

Use `path:`, not `.`: Nix's libgit2 can't open this repository's SHA-256 object format. Substrate's own images are
still built by its installer (with ko), run from a writable copy of `substrate-src`. The sandbox image is capped at
8 layers because the patched overlay mount passes every layer in one option string, which holds only one page.

## Run it

```sh
scripts/cluster-up.sh       # k3s, registry, images, Substrate, sandbox pool, celld, store app, Pi Roam
```

The machine needs only nix (with flakes), docker and sudo; the flake pins everything else, Go included. Under gVisor,
as in an Amp orb, Nix can't run its build sandbox: set `sandbox = false` in `~/.config/nix/nix.conf`. Nix there also
fails now and then with "unexpected EOF reading a line"; run the build again and it continues.
`cluster-up.sh` itself needs a real Linux kernel: an orb whose whole machine runs in gVisor can't make the network
interfaces k3s needs (`RTNETLINK answers: Operation not supported`). Build the images there and deploy elsewhere.
`cluster-up.sh` builds the three images with `scripts/build-images.sh` and deploys them by digest, so running it
again rolls out a rebuild. Templates can't be updated, so each version
of the filled-in sandbox template, its image included, gets its own, `pi-sandbox-<hash>`. `cluster-up.sh` makes the
new one first, then deletes older templates and their actors. Each sandbox makes a fresh actor at its next connect,
so **a new sandbox image or template loses the sandboxes' files**.

With `OPENCODE_API_KEY` set, `cluster-up.sh` stores it in Secret `opencode`, and the Pi gets an OpenCode Go model
provider from its `models.json`. The key is read from the mounted Secret file for each request, never stored by Pi.

Then port-forward `svc/pi-roam` 8799 and set `publicHost` in ConfigMap `pi-roam` to the host you open it on.
`scripts/owner-link.sh` prints an owner sign-in link, at that host; each works once, for 10 minutes. (`pi-roam login
--link` can't: it asks Pi's supervisor, which the pod doesn't run.) New sessions start on the Substrate sandbox
(`deploy/pi/pi-roam-policy.yaml`), though a person can still pick This device. `scripts/deploy-store-app.sh` redeploys
only the cell program.

## On an existing Substrate install

Pi Roam also runs on a k3s cluster whose Substrate is already installed from the orb-provider chart, in namespace
`pi`, served at a host of its own through Traefik. `cluster-up.sh` doesn't fit there, since it installs k3s and
Substrate, so the steps are by hand:

1. Build the three images (`nix build path:.#<image>-image`) and push them to the cluster's registry, then deploy them
   by digest. The ActorTemplate names the registry by its ClusterIP, because atelet pulls over plain HTTP only from a
   private IP.
2. Make namespace `pi` and the Secrets `celld-bucket`, `pi-roam-store` and `opencode` as `cluster-up.sh` does.
3. Apply `deploy/homelab/pi-sandbox-pool.yaml.tmpl`, with `${WORKER_IMAGE}` the gVisor worker image the install
   already runs. Make atespace `pi-sandboxes`, its access policy and one ActorTemplate per sandbox size (the `SIZES`
   in `cluster-up.sh`) with `kubectl ate`, as the install's owner.
4. Let Pi Roam reach the router: add `spiffe://cluster.local/ns/pi/sa/pi-roam` to atenet-router's allowed SPIFFE IDs,
   and add a NetworkPolicy in `ate-system` that admits Pi Roam's pod. These change the shared install.
5. Apply `deploy/pi/celld.yaml.tmpl`, run `scripts/deploy-store-app.sh`, apply `deploy/pi/pi-roam-policy.yaml`, then
   `deploy/homelab/pi-roam.yaml.tmpl` with `${HOST}` and `${SANDBOX_SIZES}` set (the sizes' JSON, as `cluster-up.sh`
   makes it). That install serves no ClusterTrustBundle or podCertificate
   volumes, so this manifest gets the pod's certificate from a podcert-agent sidecar instead.
6. Sign in with `scripts/owner-link.sh` (`KUBECTL` sets the kubectl command, such as one with `sudo` and the k3s
   kubeconfig).

## What was tested

- `scripts/cluster-up.sh` ran start to finish three times on this orb's cluster. The second run rolled out a changed
  sandbox template; the third, with nothing changed, deleted nothing and left Pi Roam running.
- `plugins/substrate/test/e2e.test.ts` (Pi's machine connector cases plus a full server and worker case) passes 6/6
  inside the cluster with `PI_SUBSTRATE_E2E=1`. Commands run as `pi`, and deleting a sandbox deletes its actor.
- The store against the live celld fleet: a fresh store, a no-op commit not sent, a 12 MiB commit in staged parts with
  reads running during it, a fresh volume rebuilt from the paged dump, a copy behind the cell rebuilt, a copy ahead
  refused unchanged, an unknown store refused then pushed with `PI_ROAM_CELLD_RESEED=1`, a restore replacing its
  cell, a 10 MiB store seeded into an empty cell, and a second writer fenced with 409.
- In the UI, the Coding app lists "Substrate sandbox" and browses its filesystem. After the copies were removed, the
  Pi rebuilt its server and session stores from their cells with the earlier project and chat.
- Suspending and resuming an actor took 0.3 s and kept files and running processes (on the Debian-based sandbox
  image, before the move to Nix; not rerun since).
- An agent chat on Claude Haiku 5.5 through OpenCode Go, in a project on the sandbox, ran shell commands as `pi` on
  gVisor's kernel and wrote files there.

On a k3s cluster with an existing Substrate install (the steps above), the e2e test passed 6/6 in the pod. Through
Traefik in a browser, sign-in worked, the picker listed "Substrate sandbox", and a chat ran `whoami` and `uname` there
(`pi`, gVisor's kernel) and wrote a file.

## Gaps

- Search and the backup plugin's uploads still use local files, not cells. A restore works: the stores it brings
  replace their cells.
- The scripts ran end to end on this orb's existing cluster, never on a fresh machine. The existing-install steps
  have no script.
- `kubectl ate` reads Substrate's CA from ClusterTrustBundles, which the orb-provider chart doesn't serve; on that
  install it needs a locally patched client.
- The node needs disk headroom: below about 15% free, the kubelet evicts Substrate's pods mid-install. Nix's store,
  Docker's build cache and old images fill it; `nix-collect-garbage` and `docker system prune` free it.
