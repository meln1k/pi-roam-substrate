// The Substrate sandbox kind on the server: the thing (its actor's name), and its connector (`MachineHosts`): a pi-env
// connection over the router's tunnel to the actor's bridge, which makes the actor at the first connect. Deleting the
// thing deletes its actor and with it the sandbox's files.

import { type Context, constant, contribute, defineFacet } from "@earendil-works/pi-roam/v1";
import {
	Connection,
	connectionFetch,
	placedFolder,
	RemoteExecutionEnv,
	remoteUploadsDir,
	thingServer,
} from "@earendil-works/pi-roam/v1/server";
import {
	keptTerminals,
	type MachineConnection,
	type MachineConnector,
	MachineHosts,
	machineGone,
	machineStatus,
} from "@earendil-works/pi-roam/v1/server/environments";
import { Sandbox, type SandboxId } from "./contract.ts";
import { substratePlugin } from "./plugin.ts";
import { actorOf, deleteActor, filesOf, sandboxTransport, substrateConfig } from "./substrate.ts";

/** The sandbox kind's connector: a sandbox's host over a pi-env connection to its actor. */
export const sandboxConnector: MachineConnector = {
	kind: Sandbox.name,
	// The keeper calls a kind's connector only for things of its kind.
	connect: (machine, context) => connectSandbox(machine as SandboxId, context),
};

async function connectSandbox(machine: SandboxId, context: Context): Promise<MachineConnection> {
	const connection = new Connection({ transport: sandboxTransport(substrateConfig(), machine) });
	try {
		const info = await connection.info(context.abortSignal);
		const env = new RemoteExecutionEnv({ connection, id: filesOf(machine), cwd: "/" });
		// The account's home as the sandbox spells it.
		const placed = await placedFolder(env, info.home, context);
		if (!placed.ok) throw placed.error;
		const http = connectionFetch(connection);
		return {
			host: {
				env,
				hidden: [],
				platform: "posix",
				home: placed.value,
				uploads: remoteUploadsDir(info),
				terminals: keptTerminals(connection),
				fetch: http.fetch,
			},
			close: () => {
				http.close();
				connection.close();
			},
		};
	} catch (error) {
		connection.close();
		throw error;
	}
}

export default defineFacet((host) => {
	thingServer(host, Sandbox, {
		implement: ({ thing, self }) => ({
			status: machineStatus(self, thing),
			actor: () => constant(actorOf(thing)),
			atespace: () => constant(substrateConfig().atespace),
		}),
		deleted: async (thing, ctx) => {
			await machineGone(thing, ctx);
			await deleteActor(substrateConfig(), actorOf(thing));
		},
	});
	contribute(host, substratePlugin.id("connector"), (self) => {
		self.contribute(MachineHosts, sandboxConnector);
	});
});
