// The size each sandbox was given (`ate.substrate.size-store`), one document per sandbox keyed by its id: the size's
// name, `""` for the default. The server reads it at each connect and puts the actor on that size's template.

import { type FacetHost, keyed, method, obj, type PiRoamPrincipal, str } from "@earendil-works/pi-roam/v1";
import { substratePlugin } from "./plugin.ts";

const Stored = obj({ size: str() });

/** Every sandbox's size, by its id; absent until set (`at` answers the default, `""`). */
const Sizes = substratePlugin.document("sizes", {
	schema: Stored,
	version: 1,
	keyed: true,
	persist: true,
	initial: () => ({ size: "" }),
	// Each write replaces the whole value: only the latest is kept, and a load replays nothing.
	checkpointWhen: () => true,
});

/** The sandboxes' sizes and their writes. */
export const SandboxSizes = substratePlugin.local("size-store", {
	version: 1,
	params: {},
	members: {
		/** Sandbox `key`'s size: `""` until one is set, the default. */
		sizes: keyed(Stored),
		/** Sets sandbox `thing`'s size. */
		set: method(obj({ thing: str(), size: str() })),
		/** Forgets sandbox `thing`'s size. Safe to repeat. */
		clear: method(obj({ thing: str() })),
	},
});

/** Serves `SandboxSizes` on `host`. */
export function serveSizes(host: FacetHost<PiRoamPrincipal>): void {
	host.serve(SandboxSizes, (_params, self) => {
		const sizes = self.document(Sizes);
		return {
			sizes,
			set: async ({ thing, size }, ctx) => {
				await sizes.change(
					thing,
					(draft) => {
						draft.size = size;
					},
					ctx,
				);
				return null;
			},
			clear: async ({ thing }, ctx) => {
				await sizes.retire(thing, ctx);
				return null;
			},
		};
	});
}
