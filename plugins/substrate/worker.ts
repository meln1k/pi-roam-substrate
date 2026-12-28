// The Substrate sandbox kind on a session's worker: its `MachineEnvs` entry, for the agents' tools in a sandbox. The
// machine part asks the entry only for sandboxes the session's agents hold with Work. The worker keeps one pi-env
// connection per sandbox, its own (a connection is one process's), over its own tunnel; the entry's object closes them.

import { contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import {
	Connection,
	type ConnectionFetch,
	connectionFetch,
	openProcess,
	RemoteExecutionEnv,
	remoteUploadsDir,
} from "@earendil-works/pi-roam/v1/worker";
import { MachineEnvs } from "@earendil-works/pi-roam/v1/worker/environments";
import { thingHarness } from "@earendil-works/pi-roam/v1/worker/harness";
import { Sandbox } from "./contract.ts";
import { substratePlugin } from "./plugin.ts";
import { filesOf, sandboxTransport, substrateConfig } from "./substrate.ts";

type Kept = { readonly connection: Connection; readonly http: ConnectionFetch };

class SandboxConnections {
	readonly #kept = new Map<string, Kept>();
	#closed = false;

	/** Sandbox `machine`'s connection, kept for the worker's life: pi-env's `Connection` reconnects by itself. */
	at(machine: string): Kept {
		if (this.#closed) throw new Error("substrate: the worker's sandbox connections closed");
		const kept = this.#kept.get(machine);
		if (kept !== undefined) return kept;
		const connection = new Connection({ transport: sandboxTransport(substrateConfig(), machine) });
		const next = { connection, http: connectionFetch(connection) };
		this.#kept.set(machine, next);
		return next;
	}

	close(): void {
		this.#closed = true;
		for (const { connection, http } of this.#kept.values()) {
			http.close();
			connection.close();
		}
		this.#kept.clear();
	}
}

export default defineFacet((host, self) => {
	thingHarness(self, Sandbox);
	contribute(host, substratePlugin.id("envs"), (part) => {
		const connections = part.open(
			async () => new SandboxConnections(),
			(opened) => opened.close(),
		);
		part.contribute(MachineEnvs, [
			{
				kind: Sandbox.name,
				env: async (machine, _workspace, location) =>
					new RemoteExecutionEnv({
						connection: connections.value.at(machine).connection,
						id: filesOf(machine),
						cwd: location.folder,
					}),
				process: (machine, _workspace, location, options) =>
					openProcess(connections.value.at(machine).connection, { ...options, cwd: location.folder }),
				fetch: (machine, _workspace, input, init) => connections.value.at(machine).http.fetch(input, init),
				uploads: async (machine, _workspace, context) =>
					remoteUploadsDir(await connections.value.at(machine).connection.info(context.abortSignal)),
			},
		]);
	});
});
