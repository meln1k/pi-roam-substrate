// Substrate sandboxes end to end, against a real Agent Substrate install: run inside a pod with the plugin's
// configuration (the Pi Roam pod: its SPIFFE certificate, the router and the API in the cluster). Skipped unless
// PI_SUBSTRATE_E2E=1.
//
// 1. The connector keeps `MachineConnector`'s contract (Pi Roam's kit), on an actor of its own.
// 2. A real Pi Roam server and a session's worker: an owner makes a sandbox, Files' path reaches it (commands run in
//    the actor, as its user, in /home/pi), it shows ready, the picker lists it for the agents, the session's worker
//    reads what the server wrote through its own connection and pipes a program both ways, and deleting the sandbox
//    deletes its actor.

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, until, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import { type MachineId, Machines } from "@earendil-works/pi-roam/v1/environments";
import { type ExecutionEnv, makeThing, Things } from "@earendil-works/pi-roam/v1/server";
import { MachineConnections, reachMachine } from "@earendil-works/pi-roam/v1/server/environments";
import {
	ids,
	machineConnectorCases,
	owner as machineOwner,
	TEST_MODEL_PROVIDER,
	type TestHarness,
	type TestServer,
	testHarness,
	testServer,
	within,
} from "@earendil-works/pi-roam/v1/testing";
import { withChordHost } from "@earendil-works/pi-roam/v1/worker";
import { MachineEnvs } from "@earendil-works/pi-roam/v1/worker/environments";
import { Sandbox, type SandboxId } from "../contract.ts";
import { sandboxConnector } from "../server.ts";
import { actorExists, actorOf, deleteActor, substrateConfig } from "../substrate.ts";

const SKIP = process.env.PI_SUBSTRATE_E2E === "1" ? false : "set PI_SUBSTRATE_E2E=1 in a pod next to Substrate";
const SUBSTRATE = fileURLToPath(new URL("../", import.meta.url));
const ENVIRONMENTS = fileURLToPath(import.meta.resolve("@earendil-works/pi-roam/v1/environments")).replace(
	/contract\.ts$/,
	"",
);

/** What `command` printed on `env`, which must exit 0. */
async function output(env: ExecutionEnv, command: readonly string[]): Promise<string> {
	let text = "";
	const ran = await env.exec(
		command,
		{
			onOutput: (chunk) => {
				text += chunk;
			},
		},
		context,
	);
	if (!ran.ok) throw new Error(ran.error.message);
	assert.equal(ran.value.exitCode, 0, text);
	return text;
}

const KIT_MACHINE = `kit-${Date.now()}` as MachineId;
if (SKIP === false) {
	machineConnectorCases("Substrate sandbox", async () => ({ connector: sandboxConnector(), machine: KIT_MACHINE }));
	after(() => deleteActor(substrateConfig(), actorOf(KIT_MACHINE)));
}

describe("a Substrate sandbox in Pi Roam", { skip: SKIP }, () => {
	let t: TestServer;
	let h: TestHarness;
	let workspace: WorkspaceId;
	let owner: { kind: "person"; person: Awaited<ReturnType<typeof machineOwner>>["person"]; name: string };
	// The test's sandbox, its actor deleted after a failure too (it would hold one of the pool's workers).
	let box: SandboxId | undefined;

	before(async () => {
		t = await testServer({ plugins: [TEST_MODEL_PROVIDER, SUBSTRATE] }, context);
		const people = await machineOwner(t, context);
		owner = { kind: "person", person: people.person, name: people.name };
		h = await testHarness(t, { plugins: [SUBSTRATE, ENVIRONMENTS] }, context);
		workspace = h.workspace;
	});

	after(async () => {
		try {
			if (box !== undefined) await deleteActor(substrateConfig(), actorOf(box));
			await h?.close(context);
		} finally {
			await t?.close(context);
		}
	});

	it("is made, reached by Files, listed for the agents, worked on by the session and deleted with its actor", async () => {
		const made = (await t.host.root(async (ctx) => {
			const things = await ctx.get(Things, {});
			const by = { kind: "person", person: owner.person } as const;
			return (await makeThing(things, Sandbox, { workspace, name: "E2E sandbox", input: {}, by }, ctx)).thing;
		}, context)) as SandboxId;
		box = made;

		// Files' path: the server's kept connection, which made the actor.
		const keep = (await t.host.registry(MachineConnections, context)).value;
		const host = await t.host.root(
			async (root) => reachMachine(await root.get(Things, {}), keep, workspace, made, root),
			context,
		);
		assert.equal(host!.home, "/home/pi");
		// gVisor's kernel: the command ran in the actor, not in this pod; as its user, not root.
		assert.match(await output(host!.env, ["uname", "-sr"]), /^Linux .*gvisor/);
		assert.equal(await output(host!.env, ["id", "-un"]), "pi\n");
		await output(host!.env, ["sh", "-c", "echo written-by-the-server > /home/pi/e2e.txt"]);

		// Its status and the picker's row, as the owner sees them.
		const row = await t.host.root(
			async (ctx) => {
				const ref = await ctx.get(Sandbox.contract, { workspace, thing: made });
				await until(ref.status, (now) => now === "ready", within("the sandbox ready", ctx));
				const machines = await ctx.get(Machines, { workspace });
				const rows = await until(machines.machines, (now) => now.rows.some((r) => r.machine === made), ctx);
				return rows.rows.find((r) => r.machine === made);
			},
			context,
			{ principal: owner },
		);
		assert.deepEqual(
			{ access: row?.access, agentsWork: row?.agentsWork, status: row?.status },
			{ access: "use", agentsWork: true, status: "ready" },
		);

		// The session's tools: the worker's own connection to the same actor.
		await h.held(made, (held) => held.granted.has("work"), context);
		const entries = await until(
			await h.host.registry(MachineEnvs, context),
			(now) => now.has(Sandbox.name),
			within("the sandbox's entry", context),
		);
		const entry = entries.get(Sandbox.name)!;
		const location = { machine: made, folder: ids.folder("/home/pi") };
		const env = await entry.env(made, workspace, location, withChordHost(h.host, context));
		assert.equal(await output(env, ["cat", "e2e.txt"]), "written-by-the-server\n");
		let piped = "";
		const program = await entry.process(
			made,
			workspace,
			location,
			{
				argv: ["sh", "-c", 'read line; echo "$(pwd): $line"'],
				onStdout: (b) => {
					piped += Buffer.from(b);
				},
			},
			withChordHost(h.host, context),
		);
		program.write("hello from the worker\n");
		assert.equal(await program.exited, 0);
		assert.equal(piped, "/home/pi: hello from the worker\n");

		// Deleting the sandbox deletes its actor.
		await t.host.root(async (ctx) => (await ctx.get(Things, {})).remove({ thing: made }, ctx), context);
		const deadline = Date.now() + 30_000;
		while (await actorExists(substrateConfig(), actorOf(made))) {
			assert.ok(Date.now() < deadline, `actor ${actorOf(made)} still exists 30 s after its sandbox was deleted`);
			await new Promise((resolve) => setTimeout(resolve, 500));
		}
		box = undefined;
	});
});
