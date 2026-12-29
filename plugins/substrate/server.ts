// The Substrate sandbox kind on the server: the thing (its actor's name, its size), and its connector
// (`MachineHosts`): a pi-env connection over the router's tunnel to the actor's bridge. Each connect first puts the
// actor on its size's template (made at the first connect). A resize stores the size, moves the actor and reconnects.
// Deleting the thing deletes its actor and with it the sandbox's files.

import { type Context, constant, contribute, defineFacet, type Reference } from "@earendil-works/pi-roam/v1";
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
	reconnectMachine,
} from "@earendil-works/pi-roam/v1/server/environments";
import { Sandbox, type SandboxId } from "./contract.ts";
import { substratePlugin } from "./plugin.ts";
import { SandboxSizes, serveSizes } from "./sizes.ts";
import { actorOf, deleteActor, filesOf, placeActor, sandboxTransport, sizeOf, substrateConfig } from "./substrate.ts";

/**
 * The sandbox kind's connector: a sandbox's host over a pi-env connection to its actor, on its stored size's template
 * (without `sizes`, as in a test of the connector alone, the default size's, and only when the actor is made).
 */
export function sandboxConnector(sizes?: Reference<typeof SandboxSizes>): MachineConnector {
	return {
		kind: Sandbox.name,
		// The keeper calls a kind's connector only for things of its kind.
		connect: (machine, context) => connectSandbox(machine as SandboxId, context, sizes),
	};
}

async function connectSandbox(
	machine: SandboxId,
	context: Context,
	sizes: Reference<typeof SandboxSizes> | undefined,
): Promise<MachineConnection> {
	const config = substrateConfig();
	// Read at each connect: a resize reconnects, so a connection never outlives the size it was made for.
	const size = sizes === undefined ? undefined : sizeOf(config, (await sizes.sizes.get(machine, context))?.size);
	const prepare =
		size === undefined
			? undefined
			: (actor: string, signal: AbortSignal) => placeActor(config, actor, size.template, signal);
	const connection = new Connection({ transport: sandboxTransport(config, machine, prepare) });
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
	serveSizes(host);
	thingServer(host, Sandbox, {
		implement: ({ thing, self }) => {
			const config = substrateConfig();
			const store = self.get(SandboxSizes, {});
			// Pinned for this object: loaded before it goes live, kept while it lives.
			const stored = store.sizes.at(thing);
			return {
				status: machineStatus(self, thing),
				actor: () => constant(actorOf(thing)),
				atespace: () => constant(config.atespace),
				size: () => self.derive([stored], ([value]) => sizeOf(config, value.size).name),
				sizes: () => constant(config.sizes.map(({ template: _, ...shown }) => shown)),
				setSize: async ({ size }, ctx) => {
					const chosen = config.sizes.find((each) => each.name === size);
					if (chosen === undefined) throw new Error(`substrate: no sandbox size ${size}`);
					// The actor moves before the size is stored: a failed move leaves the sandbox as it was, and saying so.
					await placeActor(config, actorOf(thing), chosen.template, ctx.abortSignal);
					await store.set({ thing, size }, ctx);
					await reconnectMachine(thing, ctx);
					return null;
				},
			};
		},
		deleted: async (thing, ctx) => {
			await machineGone(thing, ctx);
			await deleteActor(substrateConfig(), actorOf(thing));
			await (await ctx.get(SandboxSizes, {})).clear({ thing }, ctx);
		},
	});
	contribute(host, substratePlugin.id("connector"), (self) => {
		self.contribute(MachineHosts, sandboxConnector(self.get(SandboxSizes, {})));
	});
});
