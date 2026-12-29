// The Substrate sandbox on the page: configuration, like every machine (shared through its place). Its Settings part
// has the sandbox's size, for those with Details, then what other plugins add to every machine's (its terminals, port
// forwards), as This device's has.

import { Radio, SelectionControlAndLabel, Stack, Text } from "@earendil-works/elanor-react";
import { defineFacet, Translations } from "@earendil-works/pi-roam/v1";
import {
	ComputerIcon,
	ErrorLine,
	RowHeading,
	type ThingSettingsProps,
	thingPage,
	useAction,
	useMessages,
	useWatch,
} from "@earendil-works/pi-roam/v1/web";
import { MachineSettingsExtras } from "@earendil-works/pi-roam/v1/web/environments";
import { Sandbox, type SandboxSize } from "./contract.ts";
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

function SandboxSettings({ workspace, thing, readOnly, held }: ThingSettingsProps<typeof Sandbox>) {
	return (
		<>
			<SizeSection details={held.can.details} readOnly={readOnly} />
			<MachineSettingsExtras machine={thing} readOnly={readOnly} workspace={workspace} />
		</>
	);
}

/** The size: a choice of the sizes offered, read only from above; nothing without Details or with one size. */
function SizeSection({
	details,
	readOnly,
}: {
	readonly details: ThingSettingsProps<typeof Sandbox>["held"]["can"]["details"];
	readonly readOnly: boolean;
}) {
	const { t } = useMessages(messages);
	const size = useWatch(details?.size);
	const sizes = useWatch(details?.sizes);
	const changing = useAction(details);
	if (details === undefined || size === undefined || sizes === undefined || sizes.length < 2) return null;
	const label = (each: SandboxSize) => {
		const facts = [
			each.cpuMillicores === undefined ? undefined : t("sizeCpu", String(each.cpuMillicores / 1000)),
			each.memoryBytes === undefined ? undefined : t("sizeMemory", gibibytes(each.memoryBytes)),
		].filter((fact) => fact !== undefined);
		return facts.length === 0 ? each.name : `${title(each.name)} · ${facts.join(", ")}`;
	};
	const shown = sizes.find((each) => each.name === size);
	return (
		<Stack align="stretch" data-substrate-size={size} gap="small">
			<RowHeading>{t("size")}</RowHeading>
			{readOnly ? (
				<Text>{shown === undefined ? size : label(shown)}</Text>
			) : (
				<>
					<Radio.Group
						aria-label={t("size")}
						disabled={changing.pending}
						onValueChange={(next: string) => {
							if (next !== size) void changing.run((ctx) => details.setSize({ size: next }, ctx));
						}}
						value={size}
					>
						<Stack gap="xxSmall">
							{sizes.map((each) => (
								<SelectionControlAndLabel
									control={
										<Radio.Root data-substrate-size-option={each.name} value={each.name}>
											<Radio.Indicator />
										</Radio.Root>
									}
									key={each.name}
								>
									{label(each)}
								</SelectionControlAndLabel>
							))}
						</Stack>
					</Radio.Group>
					<Text>{changing.pending ? t("sizeChanging") : t("sizeNote")}</Text>
					<ErrorLine text={changing.error} />
				</>
			)}
		</Stack>
	);
}

/** `small` as `Small`. */
const title = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);

/** Bytes as GiB, or MiB under one GiB. */
function gibibytes(bytes: number): string {
	const gib = bytes / 2 ** 30;
	return gib >= 1 ? `${Number(gib.toFixed(1))} GiB` : `${Math.round(bytes / 2 ** 20)} MiB`;
}
