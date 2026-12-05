#!/usr/bin/env node
// Entry point of `pi-sbx`. Node refuses to strip TypeScript types under node_modules, where an
// installed package lives, so this shim strips them itself for this package's own .ts files.
import module from "node:module";
import { dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const packageUrl = pathToFileURL(`${dirname(dirname(fileURLToPath(import.meta.url)))}/`).href;
if (packageUrl.includes("/node_modules/")) {
	// Drop only the experimental-feature warning stripTypeScriptTypes emits on first use.
	const emitWarning = process.emitWarning;
	process.emitWarning = (warning, ...rest) =>
		String(warning).includes("stripTypeScriptTypes") ? undefined : emitWarning.call(process, warning, ...rest);
	module.registerHooks({
		load(url, context, nextLoad) {
			if (!url.startsWith(packageUrl) || !url.endsWith(".ts")) return nextLoad(url, context);
			const { source } = nextLoad(url, { ...context, format: "module" });
			return { format: "module", source: module.stripTypeScriptTypes(String(source)), shortCircuit: true };
		},
	});
}

const { main } = await import("../src/cli.ts");
try {
	process.exitCode = await main(process.argv.slice(2));
} catch (error) {
	console.error(`pi-sbx: ${error instanceof Error ? error.message : error}`);
	process.exitCode = 1;
}
