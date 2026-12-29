// The Substrate sandbox kind (`ate.substrate.sandbox`): a machine that is one Agent Substrate actor, made from the
// actor template of its size at its first connect and deleted with the thing. Pi seeds one; Editors make more and pick
// each one's size, like an orb's. Data only: every facet imports it.

import {
	admin,
	arr,
	editor,
	type IdOf,
	int,
	method,
	nul,
	obj,
	opt,
	type Static,
	str,
} from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { messages } from "./messages.ts";
import { substratePlugin } from "./plugin.ts";

/** A size the Pi offers: its name and, when known, the CPU (thousandths) and memory its sandboxes get. */
export const SandboxSize = obj({ name: str(), cpuMillicores: opt(int()), memoryBytes: opt(int()) });

/** A size the Pi offers (see `SandboxSize`). */
export type SandboxSize = Static<typeof SandboxSize>;

/**
 * A Substrate sandbox. Details gives its actor and atespace, its size, the sizes offered, and `setSize`, which moves
 * the sandbox to another size: it restarts, keeping its files in /home/pi and losing its running programs.
 */
export const Sandbox = substratePlugin.thing("sandbox", {
	implements: Machine,
	version: 1,
	make: { atLeast: editor, for: "people" },
	seed: { name: "Substrate sandbox", input: {} },
	placeAtLeast: { people: editor, agents: admin },
	state: { actor: str(), atespace: str(), size: str(), sizes: arr(SandboxSize) },
	methods: {
		/** Moves the sandbox to size `size`, one of `sizes`: it restarts at its next connect. */
		setSize: method(obj({ size: str({ min: 1, max: 64 }) }), nul()),
	},
	ticks: {
		details: {
			label: messages.message("tickDetails"),
			for: "people",
			gives: ["actor", "atespace", "size", "sizes", "setSize"],
			atLeast: editor,
		},
	},
	input: obj({}),
});

/** A sandbox's id. */
export type SandboxId = IdOf<typeof Sandbox>;
