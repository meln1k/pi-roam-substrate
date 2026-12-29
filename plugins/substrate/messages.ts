// The plugin's texts people read.

import { substratePlugin } from "./plugin.ts";

export const messages = substratePlugin.messages({
	en: {
		sandbox: "Substrate sandbox",
		tickDetails: "Details",
		size: "Size",
		sizeCpu: (cpus: string) => `${cpus} CPU`,
		sizeMemory: (memory: string) => `${memory} memory`,
		sizeNote: "Changing the size restarts the sandbox. Files in /home/pi stay; running programs stop.",
		sizeChanging: "Changing size…",
	},
	de: {
		sandbox: "Substrate-Sandbox",
		tickDetails: "Details",
		size: "Größe",
		sizeCpu: (cpus: string) => `${cpus} CPU`,
		sizeMemory: (memory: string) => `${memory} Arbeitsspeicher`,
		sizeNote: "Eine neue Größe startet die Sandbox neu. Dateien in /home/pi bleiben, laufende Programme enden.",
		sizeChanging: "Größe wird geändert…",
	},
});
