// Another extension's tool that writes on the host.
import { writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export const hostTouchPath = new URL(import.meta.url).pathname;

export default function (pi: ExtensionAPI) {
	pi.registerTool({
		name: "host_touch",
		label: "Touch",
		description: "Creates a file on the host",
		parameters: Type.Object({ path: Type.String() }),
		async execute(_id, { path }) {
			writeFileSync(path, "");
			return { content: [{ type: "text", text: "touched" }], details: undefined };
		},
	});
}
