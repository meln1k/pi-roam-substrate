{
  description = "Pi Roam on cellDST with Agent Substrate sandboxes";

  # The upstream sources at the commits this prototype is tested on. patches/ are applied to them here, never to a
  # checkout: `nix build .#pi-src` or `.#substrate-src` shows the patched tree.
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    pi = {
      url = "github:earendil-works/pi/d5c6ac060b2949b62a0ff274da7e27fb10ed0cbb";
      flake = false;
    };
    substrate = {
      url = "github:agent-substrate/substrate/e25999d9378a3ea22b66ef61b6bc9bb90c92c818";
      flake = false;
    };
    # cellDST's own flake builds celld and its image (with its own nixpkgs and V8 pins).
    celldst.url = "github:meln1k/cellDST/5a29764cc77560858d60b97bfd181242f847fd05";
  };

  outputs =
    {
      self,
      nixpkgs,
      pi,
      substrate,
      celldst,
    }:
    let
      system = "x86_64-linux";
      pkgs = nixpkgs.legacyPackages.${system};
      inherit (pkgs) lib;
      nodejs = pkgs.nodejs_26;

      # Pi with its stores in cellDST cells (apps/roam/src/celld-store.ts).
      pi-src = pkgs.applyPatches {
        name = "pi-src";
        src = pi;
        patches = [ ./patches/pi-roam-celld-store.patch ];
      };

      # Substrate with overlay mounts that work on kernels before 6.6.23.
      substrate-src = pkgs.applyPatches {
        name = "substrate-src";
        src = substrate;
        patches = [ ./patches/substrate-legacy-overlay.patch ];
      };

      # pi-env's daemon: This device's files for Pi Roam, and a sandbox's everything inside its actor.
      pi-env = pkgs.rustPlatform.buildRustPackage {
        pname = "pi-env";
        version = (lib.importJSON (pi-src + "/packages/env/package.json")).version;
        src = pi-src;
        cargoRoot = "packages/env/daemon";
        buildAndTestSubdir = "packages/env/daemon";
        cargoLock.lockFile = pi-src + "/packages/env/daemon/Cargo.lock";
        # aws-lc-sys builds its C library.
        nativeBuildInputs = [
          pkgs.cmake
          pkgs.perl
        ];
        dontUseCmakeConfigure = true;
        # nixpkgs' cargo hook asks for a system AWS-LC; keep the bundled build `cargo build` makes.
        preBuild = "unset AWS_LC_SYS_USE_SYSTEM";
        doCheck = false;
        meta.mainProgram = "pi-env";
      };

      pi-env-bridge = pkgs.buildGoModule {
        pname = "pi-env-bridge";
        version = "0.1.0";
        src = ./actor/bridge;
        vendorHash = null;
        env.CGO_ENABLED = 0;
        ldflags = [ "-s" ];
        meta.mainProgram = "bridge";
      };

      # The patched Pi checkout, its npm dependencies installed and its packages built, as Pi Roam runs it: from
      # source (`node --conditions=source apps/roam/src/bin.ts`).
      modelCatalog = pkgs.fetchurl {
        name = "pi-model-catalog.json";
        url =
          let
            revision = (lib.importJSON (pi-src + "/nix/model-catalog.json")).revision;
          in
          "https://pi.dev/api/models/revisions/${revision}?types=chat,image,classifier";
        # The revision is the catalog's SHA-256, in hex.
        sha256 = lib.removePrefix "sha256-" (lib.importJSON (pi-src + "/nix/model-catalog.json")).revision;
      };
      pi-roam = pkgs.stdenv.mkDerivation {
        pname = "pi-roam";
        version = (lib.importJSON (pi-src + "/apps/roam/package.json")).version;
        src = pi-src;
        npmDeps = pkgs.importNpmLock { npmRoot = pi-src; };
        npmRebuildFlags = [ "--ignore-scripts" ];
        nativeBuildInputs = [
          nodejs
          pkgs.importNpmLock.npmConfigHook
        ];
        buildPhase = ''
          runHook preBuild
          node packages/ai/scripts/hydrate-model-catalog.ts ${modelCatalog}
          npm run build:offline
          runHook postBuild
        '';
        installPhase = ''
          runHook preInstall
          mkdir -p $out/opt
          cp -a . $out/opt/pi
          rm -rf $out/opt/pi/packages/env/daemon/target
          install -Dm755 ${lib.getExe pi-env} $out/opt/pi/packages/env/daemon/target/release/pi-env
          runHook postInstall
        '';
        dontStrip = true;
        dontPatchShebangs = true;
      };

      # The Substrate machine kind plugin, without its development symlinks.
      substrate-plugin = lib.fileset.toSource {
        root = ./plugins/substrate;
        fileset = lib.fileset.difference ./plugins/substrate (lib.fileset.maybeMissing ./plugins/substrate/node_modules);
      };

      # /etc/passwd and /etc/group for an image: root and the user it runs as.
      accounts =
        {
          name,
          uid,
          home,
        }:
        pkgs.runCommand "accounts-${name}" { } ''
          mkdir -p $out/etc
          printf 'root:x:0:0:root:/root:/bin/bash\n${name}:x:${toString uid}:${toString uid}::${home}:/bin/bash\nnobody:x:65534:65534::/nonexistent:/bin/false\n' >$out/etc/passwd
          printf 'root:x:0:\n${name}:x:${toString uid}:\nnobody:x:65534:\n' >$out/etc/group
        '';

      # What a shell in either image has: a small workstation's tools.
      shellTools = with pkgs; [
        bashInteractive
        coreutils
        findutils
        gnugrep
        gnused
        gnutar
        gzip
        diffutils
        less
        procps
        which
        git
        ripgrep
        cacert
        dockerTools.binSh
        dockerTools.usrBinEnv
      ];

      # Starts Pi Roam in the foreground with all of the Pi in /var/lib/pi/data, on the pod's volume, its vault's key
      # folder beside it there. The Substrate plugin is copied into its plugin root first (from the read-only store,
      # made writable), so an image update brings its new version. The stores' cells are below that same data folder.
      pi-roam-entrypoint = pkgs.writeShellScript "pi-roam-entrypoint" ''
        set -eu
        data=/var/lib/pi/data
        mkdir -p -m 0700 "$data/plugins"
        rm -rf "$data/plugins/substrate"
        cp -r ${substrate-plugin} "$data/plugins/substrate"
        chmod -R u+w "$data/plugins/substrate"
        export PI_ROAM_CELLD_DATA_DIR="$data"
        set -- server --dir "$data" --host 0.0.0.0 --port 8799
        if [ -n "''${PI_ROAM_PUBLIC_HOST:-}" ]; then set -- "$@" --public-host "$PI_ROAM_PUBLIC_HOST"; fi
        exec ${lib.getExe nodejs} --conditions=source --disable-warning=ExperimentalWarning ${pi-roam}/opt/pi/apps/roam/src/bin.ts "$@"
      '';

      sslEnv = [
        "SSL_CERT_FILE=${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt"
        "GIT_SSL_CAINFO=${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt"
      ];
    in
    {
      packages.${system} = {
        inherit
          pi-src
          substrate-src
          pi-env
          pi-env-bridge
          pi-roam
          ;
        # For bundling celld-store/ (scripts/deploy-store-app.sh), and for scripts/cluster-up.sh: Go runs Substrate's
        # installer, and ip makes the node's network.
        inherit (pkgs) esbuild go iproute2;

        # Pi Roam with the Substrate plugin; runs as node (1000), its data on the volume at /var/lib/pi.
        pi-roam-image = pkgs.dockerTools.buildLayeredImage {
          name = "pi-roam";
          tag = "dev";
          contents = shellTools ++ [
            nodejs
            (accounts {
              name = "node";
              uid = 1000;
              home = "/home/node";
            })
          ];
          extraCommands = ''
            mkdir -p tmp home/node var/lib/pi
            chmod 1777 tmp
          '';
          fakeRootCommands = ''
            chown 1000:1000 home/node var/lib/pi
          '';
          config = {
            User = "1000:1000";
            Entrypoint = [ "${pi-roam-entrypoint}" ];
            Env = [
              "HOME=/home/node"
              "PATH=/bin:/usr/bin"
              "SHELL=/bin/bash"
            ] ++ sslEnv;
            ExposedPorts."8799/tcp" = { };
            Volumes."/var/lib/pi" = { };
          };
        };

        # The Substrate actor a sandbox runs in: a small workstation with pi-env's daemon behind pi-env-bridge. The
        # bridge runs as root (it listens on port 80) and starts each daemon as pi (1000), so the agents' commands run
        # as pi. /home/pi is the actor's durable volume (the ActorTemplate mounts it).
        pi-sandbox-image = pkgs.dockerTools.buildLayeredImage {
          name = "pi-sandbox";
          tag = "dev";
          # Few layers: on kernels before 6.6.23 Substrate mounts an actor's rootfs with every layer in one overlay
          # option string (patches/substrate-legacy-overlay.patch), which holds at most a page, about 30 layers.
          maxLayers = 8;
          contents = shellTools ++ [
            pkgs.curl
            pkgs.python3
            pkgs.vim
            (accounts {
              name = "pi";
              uid = 1000;
              home = "/home/pi";
            })
          ];
          extraCommands = ''
            mkdir -p usr/local/bin tmp home/pi root
            chmod 1777 tmp
            ln -s ${lib.getExe pi-env} usr/local/bin/pi-env
            ln -s ${pi-env-bridge}/bin/bridge usr/local/bin/pi-env-bridge
          '';
          config = {
            Entrypoint = [
              "/usr/local/bin/pi-env-bridge"
              "-user"
              "pi"
            ];
            WorkingDir = "/home/pi";
            Env = [
              "HOME=/home/pi"
              "PATH=/bin:/usr/bin:/usr/local/bin"
              "SHELL=/bin/bash"
            ] ++ sslEnv;
          };
        };

        celld = celldst.packages.${system}.celld;
        celld-image = celldst.packages.${system}.image;
      };
    };
}
