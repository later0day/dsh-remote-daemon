#!/usr/bin/env node
import { _ as USAGE, b as loadState, d as publicKeySha256, g as ArgumentError, h as stderrLogger, n as enrollDaemon, r as runDaemon, t as DAEMON_VERSION, v as parseArgs } from "./client.js";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

//#region src/cli.ts
function signalController() {
	const controller = new AbortController();
	const shutdown = (signal) => {
		stderrLogger.log("info", "shutdown requested", { signal });
		controller.abort();
	};
	process.once("SIGINT", shutdown);
	process.once("SIGTERM", shutdown);
	return controller;
}
async function main(argv = process.argv.slice(2)) {
	let args;
	try {
		args = parseArgs(argv);
	} catch (error) {
		if (error instanceof ArgumentError) {
			process.stderr.write(`Error: ${error.message}\n\n${USAGE}`);
			return 2;
		}
		throw error;
	}
	if (args.command === "help") {
		process.stdout.write(USAGE);
		return 0;
	}
	if (args.command === "version") {
		process.stdout.write(`${DAEMON_VERSION}\n`);
		return 0;
	}
	if (args.command === "status") {
		const state = await loadState(args.state);
		process.stdout.write(`${JSON.stringify({
			stateVersion: state.version,
			deviceId: state.deviceId,
			server: state.server,
			publicKeySha256: publicKeySha256(state.publicKeyPem),
			enrolledAt: state.enrolledAt,
			...state.label === void 0 ? {} : { label: state.label }
		}, null, 2)}\n`);
		return 0;
	}
	const controller = signalController();
	return (args.command === "enroll" ? await enrollDaemon({
		server: args.server,
		token: args.token,
		statePath: args.state,
		signal: controller.signal,
		...args.label === void 0 ? {} : { label: args.label }
	}) : await runDaemon(await loadState(args.state), { signal: controller.signal })).terminal ? 1 : 0;
}
const invokedPath = process.argv[1];
if (invokedPath !== void 0 && fileURLToPath(import.meta.url) === resolve(invokedPath)) main().then((exitCode) => {
	process.exitCode = exitCode;
}, (error) => {
	const message = error instanceof Error ? error.message : String(error);
	stderrLogger.log("error", "fatal error", { error: message });
	process.exitCode = 1;
});

//#endregion
export { main };
//# sourceMappingURL=cli.js.map