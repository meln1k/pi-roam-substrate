// The Substrate sandbox kind (`ate.substrate.sandbox`): a machine that is one Agent Substrate actor, made from the
// Pi's configured actor template at its first connect and deleted with the thing. Pi seeds one; Editors make more.
// Data only: every facet imports it.

import { admin, editor, type IdOf, obj, str } from "@earendil-works/pi-roam/v1";
import { Machine } from "@earendil-works/pi-roam/v1/environments";
import { messages } from "./messages.ts";
import { substratePlugin } from "./plugin.ts";

export const Sandbox = substratePlugin.thing("sandbox", {
	implements: Machine,
	version: 1,
	make: { atLeast: editor, for: "people" },
	seed: { name: "Substrate sandbox", input: {} },
	placeAtLeast: { people: editor, agents: admin },
	state: { actor: str(), atespace: str() },
	ticks: {
		details: {
			label: messages.message("tickDetails"),
			for: "people",
			gives: ["actor", "atespace"],
			atLeast: editor,
		},
	},
	input: obj({}),
});

/** A sandbox's id. */
export type SandboxId = IdOf<typeof Sandbox>;
