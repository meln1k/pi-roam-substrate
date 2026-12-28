// The Substrate sandbox on the page: configuration, like every machine (shared through its place). Its Settings part is
// what other plugins add to every machine's (its terminals, port forwards), as This device's is.

import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import { ComputerIcon, type ThingSettingsProps, thingPage } from "@earendil-works/pi-roam/v1/web";
import { MachineSettingsExtras } from "@earendil-works/pi-roam/v1/web/environments";
import { Sandbox } from "./contract.ts";
import { messages } from "./messages.ts";

export default defineFacet((_host, self) => {
	thingPage(self, Sandbox, {
		title: messages.message("sandbox"),
		icon: ComputerIcon,
		views: [],
		configuration: true,
		settings: { component: SandboxSettings },
	});
	self.contribute(Translations, messages.translations);
});

function SandboxSettings({ workspace, thing, readOnly }: ThingSettingsProps<typeof Sandbox>) {
	return <MachineSettingsExtras machine={thing} readOnly={readOnly} workspace={workspace} />;
}
