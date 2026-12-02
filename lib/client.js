import { dirname, join, resolve } from "node:path";
import { createHash, createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename, rm } from "node:fs/promises";
import { arch, homedir, hostname, platform } from "node:os";
import WebSocket from "ws";

//#region src/state.ts
const STATE_KEYS = new Set([
	"version",
	"deviceId",
	"privateKeyPem",
	"publicKeyPem",
	"server",
	"enrolledAt",
	"label"
]);
function defaultStatePath(env = process.env) {
	const home = env.DSH_REMOTE_HOME;
	return join(home === void 0 || home.length === 0 ? join(homedir(), ".dsh-remote") : resolve(home), "state.json");
}
function requireNonEmptyString(object, key) {
	const value = object[key];
	if (typeof value !== "string" || value.length === 0) throw new Error(`invalid state: ${key} must be a non-empty string`);
	return value;
}
function parseState(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("invalid state: expected an object");
	const object = value;
	const unexpected = Object.keys(object).find((key) => !STATE_KEYS.has(key));
	if (unexpected !== void 0) throw new Error(`invalid state: unexpected field ${unexpected}`);
	if (object.version !== 1) throw new Error("invalid state: unsupported version");
	const server = requireNonEmptyString(object, "server");
	let parsedUrl;
	try {
		parsedUrl = new URL(server);
	} catch {
		throw new Error("invalid state: server must be a URL");
	}
	if (parsedUrl.protocol !== "ws:" && parsedUrl.protocol !== "wss:") throw new Error("invalid state: server must use ws or wss");
	const labelValue = object.label;
	if (labelValue !== void 0 && (typeof labelValue !== "string" || labelValue.length === 0)) throw new Error("invalid state: label must be a non-empty string when present");
	return {
		version: 1,
		deviceId: requireNonEmptyString(object, "deviceId"),
		privateKeyPem: requireNonEmptyString(object, "privateKeyPem"),
		publicKeyPem: requireNonEmptyString(object, "publicKeyPem"),
		server,
		enrolledAt: requireNonEmptyString(object, "enrolledAt"),
		...typeof labelValue === "string" ? { label: labelValue } : {}
	};
}
async function assertPrivateFile(path) {
	const stat = await lstat(path);
	if (!stat.isFile()) throw new Error(`state is not a regular file: ${path}`);
	if (process.platform !== "win32" && (stat.mode & 63) !== 0) throw new Error(`refusing group/world-accessible private-key state: ${path}`);
}
async function loadState(path) {
	await assertPrivateFile(path);
	let value;
	try {
		value = JSON.parse(await readFile(path, "utf8"));
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`could not parse state: ${message}`);
	}
	return parseState(value);
}
async function saveState(path, state) {
	const validated = parseState(state);
	const directory = dirname(path);
	await mkdir(directory, {
		recursive: true,
		mode: 448
	});
	if (process.platform !== "win32") await chmod(directory, 448);
	const temporaryPath = join(directory, `.${randomUUID()}.tmp`);
	let handle;
	try {
		handle = await open(temporaryPath, "wx", 384);
		await handle.writeFile(`${JSON.stringify(validated, null, 2)}\n`, "utf8");
		await handle.sync();
		await handle.close();
		handle = void 0;
		if (process.platform !== "win32") await chmod(temporaryPath, 384);
		await rename(temporaryPath, path);
		if (process.platform !== "win32") await chmod(path, 384);
		const directoryHandle = await open(directory, "r");
		try {
			await directoryHandle.sync();
		} finally {
			await directoryHandle.close();
		}
	} catch (error) {
		await handle?.close().catch(() => void 0);
		await rm(temporaryPath, { force: true }).catch(() => void 0);
		throw error;
	}
}

//#endregion
//#region src/args.ts
var ArgumentError = class extends Error {
	name = "ArgumentError";
};
function parseOptions(args, allowed) {
	const values = /* @__PURE__ */ new Map();
	let help = false;
	for (let index = 0; index < args.length; index += 1) {
		const argument = args[index];
		if (argument === "--help" || argument === "-h") {
			help = true;
			continue;
		}
		if (argument === void 0 || !argument.startsWith("--")) throw new ArgumentError(`unexpected argument: ${argument ?? ""}`);
		const equals = argument.indexOf("=");
		const name = equals === -1 ? argument.slice(2) : argument.slice(2, equals);
		if (!allowed.has(name)) throw new ArgumentError(`unknown option: --${name}`);
		if (values.has(name)) throw new ArgumentError(`duplicate option: --${name}`);
		const value = equals === -1 ? args[index + 1] : argument.slice(equals + 1);
		if (value === void 0 || value.length === 0 || equals === -1 && value.startsWith("--")) throw new ArgumentError(`option --${name} requires a value`);
		values.set(name, value);
		if (equals === -1) index += 1;
	}
	return {
		values,
		help
	};
}
function requireOption(options, name) {
	const value = options.get(name);
	if (value === void 0) throw new ArgumentError(`missing required option: --${name}`);
	return value;
}
function validateServer(server) {
	let url;
	try {
		url = new URL(server);
	} catch {
		throw new ArgumentError("--server must be a valid ws/wss URL");
	}
	if (url.protocol !== "ws:" && url.protocol !== "wss:" || url.username || url.password) throw new ArgumentError("--server must be a valid ws/wss URL without credentials");
	return url.toString();
}
function parseArgs(args, env = process.env) {
	const command = args[0];
	if (command === void 0 || command === "--help" || command === "-h" || command === "help") return { command: "help" };
	if (command === "--version" || command === "-V" || command === "version") {
		if (args.length !== 1) throw new ArgumentError("version does not accept arguments");
		return { command: "version" };
	}
	if (command === "enroll") {
		const parsed = parseOptions(args.slice(1), new Set([
			"server",
			"token",
			"state",
			"label"
		]));
		if (parsed.help) return { command: "help" };
		const label = parsed.values.get("label");
		return {
			command,
			server: validateServer(requireOption(parsed.values, "server")),
			token: requireOption(parsed.values, "token"),
			state: parsed.values.get("state") ?? defaultStatePath(env),
			...label === void 0 ? {} : { label }
		};
	}
	if (command === "run" || command === "status") {
		const parsed = parseOptions(args.slice(1), new Set(["state"]));
		if (parsed.help) return { command: "help" };
		return {
			command,
			state: parsed.values.get("state") ?? defaultStatePath(env)
		};
	}
	throw new ArgumentError(`unknown command: ${command}`);
}
const USAGE = `Usage:
  dsh-remote-daemon enroll --server <ws/wss URL> --token <token> [--state <path>] [--label <name>]
  dsh-remote-daemon run [--state <path>]
  dsh-remote-daemon status [--state <path>]

Commands:
  enroll  Generate a device key, enroll, and remain connected
  run     Connect using existing device state
  status  Print a non-secret state summary
`;

//#endregion
//#region src/log.ts
const stderrLogger = { log(level, message, fields = {}) {
	const suffix = Object.entries(fields).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(" ");
	process.stderr.write(`${(/* @__PURE__ */ new Date()).toISOString()} ${level} ${message}${suffix.length > 0 ? ` ${suffix}` : ""}\n`);
} };

//#endregion
//#region src/protocol.ts
const CONTROL_PROTOCOL = "dsh-remote-control.v1";
const PROTOCOL_VERSION = 1;
const MAX_MESSAGE_BYTES = 1024 * 1024;
const CAPABILITIES = ["heartbeat-v1"];
var ProtocolError = class extends Error {
	name = "ProtocolError";
};
function isRecord(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function requireString(object, key) {
	const value = object[key];
	if (typeof value !== "string" || value.length === 0) throw new ProtocolError(`${key} must be a non-empty string`);
	return value;
}
function optionalString(object, key) {
	const value = object[key];
	if (value === void 0) return void 0;
	if (typeof value !== "string" || value.length === 0) throw new ProtocolError(`${key} must be a non-empty string when present`);
	return value;
}
function requireNumber(object, key) {
	const value = object[key];
	if (typeof value !== "number" || !Number.isFinite(value)) throw new ProtocolError(`${key} must be a finite number`);
	return value;
}
function requireNonNegativeInteger(object, key) {
	const value = requireNumber(object, key);
	if (!Number.isSafeInteger(value) || value < 0) throw new ProtocolError(`${key} must be a non-negative integer`);
	return value;
}
function requirePositiveInteger(object, key) {
	const value = requireNumber(object, key);
	if (!Number.isSafeInteger(value) || value <= 0) throw new ProtocolError(`${key} must be a positive integer`);
	return value;
}
function assertKeys(object, allowed) {
	const allowedSet = new Set(allowed);
	const unexpected = Object.keys(object).find((key) => !allowedSet.has(key));
	if (unexpected !== void 0) throw new ProtocolError(`unexpected field: ${unexpected}`);
}
function parseJson(data) {
	if ((typeof data === "string" ? Buffer.byteLength(data) : data.byteLength) > MAX_MESSAGE_BYTES) throw new ProtocolError("message exceeds 1 MiB");
	let value;
	try {
		value = JSON.parse(typeof data === "string" ? data : data.toString("utf8"));
	} catch {
		throw new ProtocolError("message is not valid JSON");
	}
	if (!isRecord(value)) throw new ProtocolError("message must be a JSON object");
	return value;
}
function parseServerFrame(data) {
	const object = parseJson(data);
	const type = requireString(object, "type");
	if (type === "challenge") {
		assertKeys(object, [
			"type",
			"protocol",
			"challenge",
			"serverTime"
		]);
		if (object.protocol !== PROTOCOL_VERSION) throw new ProtocolError("protocol mismatch");
		const challenge = requireString(object, "challenge");
		if (!/^[A-Za-z0-9_-]+$/.test(challenge)) throw new ProtocolError("challenge must be base64url");
		return {
			type,
			protocol: PROTOCOL_VERSION,
			challenge,
			serverTime: requireString(object, "serverTime")
		};
	}
	if (type === "welcome") {
		assertKeys(object, [
			"type",
			"protocol",
			"deviceId",
			"generation",
			"heartbeatIntervalMs",
			"leaseMs",
			"serverTime"
		]);
		if (object.protocol !== PROTOCOL_VERSION) throw new ProtocolError("protocol mismatch");
		return {
			type,
			protocol: PROTOCOL_VERSION,
			deviceId: requireString(object, "deviceId"),
			generation: requirePositiveInteger(object, "generation"),
			heartbeatIntervalMs: requirePositiveInteger(object, "heartbeatIntervalMs"),
			leaseMs: requirePositiveInteger(object, "leaseMs"),
			serverTime: requireString(object, "serverTime")
		};
	}
	if (type === "heartbeat-ack") {
		assertKeys(object, [
			"type",
			"generation",
			"seq",
			"serverTime"
		]);
		const serverTime = optionalString(object, "serverTime");
		return {
			type,
			generation: requireNonNegativeInteger(object, "generation"),
			seq: requireNonNegativeInteger(object, "seq"),
			...serverTime === void 0 ? {} : { serverTime }
		};
	}
	if (type === "ping") {
		assertKeys(object, [
			"type",
			"id",
			"nonce",
			"serverTime",
			"sentAt"
		]);
		const id = optionalString(object, "id");
		const nonce = optionalString(object, "nonce");
		const serverTime = optionalString(object, "serverTime");
		const sentAt = optionalString(object, "sentAt");
		return {
			type,
			...id === void 0 ? {} : { id },
			...nonce === void 0 ? {} : { nonce },
			...serverTime === void 0 ? {} : { serverTime },
			...sentAt === void 0 ? {} : { sentAt }
		};
	}
	if (type === "error") {
		assertKeys(object, [
			"type",
			"code",
			"message"
		]);
		return {
			type,
			code: requireString(object, "code"),
			message: requireString(object, "message")
		};
	}
	throw new ProtocolError(`unsupported frame type: ${type}`);
}
function publicKeySha256(publicKeyPem) {
	const der = createPublicKey(publicKeyPem).export({
		type: "spki",
		format: "der"
	});
	return createHash("sha256").update(der).digest("base64url");
}
function signaturePayload(challenge, helloWithoutSignature) {
	const fixedFields = {
		protocol: helloWithoutSignature.protocol,
		deviceId: helloWithoutSignature.deviceId ?? null,
		enrollmentTokenPresent: helloWithoutSignature.enrollmentToken !== void 0,
		publicKeySha256: publicKeySha256(helloWithoutSignature.publicKeyPem),
		bootId: helloWithoutSignature.bootId,
		daemonVersion: helloWithoutSignature.daemonVersion,
		os: helloWithoutSignature.os,
		arch: helloWithoutSignature.arch,
		hostname: helloWithoutSignature.hostname,
		capabilities: [...new Set(helloWithoutSignature.capabilities)].sort()
	};
	return Buffer.from(`${CONTROL_PROTOCOL}\n${challenge}\n${JSON.stringify(fixedFields)}`, "utf8");
}
function signHello(challenge, helloWithoutSignature, privateKey) {
	const signature = sign(null, signaturePayload(challenge, helloWithoutSignature), privateKey);
	return {
		...helloWithoutSignature,
		signature: signature.toString("base64")
	};
}
function verifyHelloSignature(challenge, hello) {
	if (!/^[A-Za-z0-9+/]+={0,2}$/.test(hello.signature)) return false;
	const { signature, ...withoutSignature } = hello;
	try {
		return verify(null, signaturePayload(challenge, withoutSignature), createPublicKey(hello.publicKeyPem), Buffer.from(signature, "base64"));
	} catch {
		return false;
	}
}
function createHeartbeat(generation, seq, bootId, sentAt = (/* @__PURE__ */ new Date()).toISOString()) {
	return {
		type: "heartbeat",
		generation,
		seq,
		bootId,
		sentAt,
		health: { daemon: "ok" }
	};
}

//#endregion
//#region src/client.ts
const DAEMON_VERSION = "0.1.0";
function exportPem(key) {
	const type = key.type === "private" ? "pkcs8" : "spki";
	return key.export({
		type,
		format: "pem"
	}).toString();
}
function rawDataToBuffer(data) {
	if (Buffer.isBuffer(data)) return data;
	if (data instanceof ArrayBuffer) return Buffer.from(data);
	return Buffer.concat(data);
}
function isTerminalClose(code, reason) {
	if (code === 4003 || code === 4004 || code === 4005) return true;
	const normalized = reason.toLowerCase().replaceAll("_", "-").replaceAll(" ", "-");
	return normalized.includes("revoked") || normalized.includes("auth-failed");
}
function pongFor(frame) {
	return {
		type: "pong",
		...frame.id === void 0 ? {} : { id: frame.id },
		...frame.nonce === void 0 ? {} : { nonce: frame.nonce },
		sentAt: Date.now()
	};
}
function waitForRetry(milliseconds, signal) {
	if (signal.aborted) return Promise.resolve();
	return new Promise((resolve$1) => {
		const timer = setTimeout(finish, milliseconds);
		function finish() {
			clearTimeout(timer);
			signal.removeEventListener("abort", finish);
			resolve$1();
		}
		signal.addEventListener("abort", finish, { once: true });
	});
}
function createHello(identity, bootId) {
	if (identity.kind === "enrollment") return {
		type: "hello",
		protocol: PROTOCOL_VERSION,
		enrollmentToken: identity.token,
		publicKeyPem: identity.publicKeyPem,
		bootId,
		daemonVersion: DAEMON_VERSION,
		os: platform(),
		arch: arch(),
		hostname: hostname(),
		capabilities: [...CAPABILITIES],
		...identity.label === void 0 ? {} : { label: identity.label }
	};
	return {
		type: "hello",
		protocol: PROTOCOL_VERSION,
		deviceId: identity.state.deviceId,
		publicKeyPem: identity.state.publicKeyPem,
		bootId,
		daemonVersion: DAEMON_VERSION,
		os: platform(),
		arch: arch(),
		hostname: hostname(),
		capabilities: [...CAPABILITIES]
	};
}
function connectSession(identity, bootId, signal, logger, onWelcome) {
	const server = identity.kind === "enrollment" ? identity.server : identity.state.server;
	const privateKeyPem = identity.kind === "enrollment" ? identity.privateKeyPem : identity.state.privateKeyPem;
	return new Promise((resolve$1) => {
		const socket = new WebSocket(server, CONTROL_PROTOCOL, {
			handshakeTimeout: 15e3,
			maxPayload: MAX_MESSAGE_BYTES,
			perMessageDeflate: false
		});
		let phase = "challenge";
		let heartbeatTimer;
		let generation;
		let sequence = 1;
		let welcomed = false;
		let settled = false;
		let processing = Promise.resolve();
		function send(value) {
			if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(value));
		}
		function stopHeartbeat() {
			if (heartbeatTimer !== void 0) clearInterval(heartbeatTimer);
			heartbeatTimer = void 0;
		}
		function sendHeartbeat() {
			if (generation === void 0) return;
			send(createHeartbeat(generation, sequence, bootId));
			sequence += 1;
		}
		function protocolFailure(error) {
			const message = error instanceof Error ? error.message : "invalid protocol frame";
			logger.log("error", "protocol error", { error: message });
			if (socket.readyState === WebSocket.OPEN) socket.close(1002, "protocol error");
			else socket.terminate();
		}
		async function handleMessage(data, isBinary) {
			if (isBinary) throw new ProtocolError("binary frames are not supported");
			const frame = parseServerFrame(rawDataToBuffer(data));
			if (frame.type === "error") {
				logger.log("warn", "server reported error", {
					code: frame.code,
					message: frame.message
				});
				return;
			}
			if (frame.type === "ping") {
				send(pongFor(frame));
				return;
			}
			if (phase === "challenge") {
				if (frame.type !== "challenge") throw new ProtocolError("expected challenge");
				const withoutSignature = createHello(identity, bootId);
				send(signHello(frame.challenge, withoutSignature, privateKeyPem));
				phase = "welcome";
				return;
			}
			if (phase === "welcome") {
				if (frame.type !== "welcome") throw new ProtocolError("expected welcome");
				if (identity.kind === "device" && frame.deviceId !== identity.state.deviceId) throw new ProtocolError("welcome deviceId does not match state");
				const closeAfterWelcome = await onWelcome(frame);
				welcomed = true;
				generation = frame.generation;
				phase = "active";
				logger.log("info", "connected", {
					deviceId: frame.deviceId,
					generation: frame.generation,
					heartbeatIntervalMs: frame.heartbeatIntervalMs
				});
				if (closeAfterWelcome) {
					socket.close(1e3, "enrollment complete");
					return;
				}
				sendHeartbeat();
				heartbeatTimer = setInterval(sendHeartbeat, frame.heartbeatIntervalMs);
				heartbeatTimer.unref();
				return;
			}
			if (frame.type !== "heartbeat-ack") throw new ProtocolError("expected heartbeat acknowledgement or ping");
			if (frame.generation !== generation || frame.seq >= sequence) throw new ProtocolError("heartbeat acknowledgement does not match an emitted heartbeat");
		}
		function gracefulClose() {
			if (socket.readyState === WebSocket.OPEN) socket.close(1e3, "shutdown");
			else if (socket.readyState === WebSocket.CONNECTING) socket.once("open", () => socket.close(1e3, "shutdown"));
		}
		signal.addEventListener("abort", gracefulClose, { once: true });
		if (signal.aborted) gracefulClose();
		socket.on("open", () => {
			logger.log("info", "websocket connected", { server });
			if (signal.aborted) gracefulClose();
		});
		socket.on("message", (data, isBinary) => {
			processing = processing.then(() => handleMessage(data, isBinary)).catch(protocolFailure);
		});
		socket.on("error", (error) => {
			logger.log("warn", "websocket error", { error: error.message });
		});
		socket.on("close", (code, reasonBuffer) => {
			stopHeartbeat();
			signal.removeEventListener("abort", gracefulClose);
			if (settled) return;
			settled = true;
			const reason = reasonBuffer.toString("utf8");
			const terminal = isTerminalClose(code, reason);
			logger.log(terminal ? "error" : "warn", "websocket closed", { code });
			processing.finally(() => {
				resolve$1({
					terminal,
					closeCode: code,
					...reason.length === 0 ? {} : { closeReason: reason },
					welcomed
				});
			});
		});
	});
}
async function maintainConnection(initialIdentity, statePath, options) {
	const bootId = options.bootId ?? randomUUID();
	const logger = options.logger ?? stderrLogger;
	const random = options.random ?? Math.random;
	const retryBaseMs = options.retryBaseMs ?? 1e3;
	const retryCapMs = options.retryCapMs ?? 3e4;
	let identity = initialIdentity;
	let retryAttempt = 0;
	let enrollmentCompleted = false;
	while (!options.signal.aborted) {
		const result = await connectSession(identity, bootId, options.signal, logger, async (welcome) => {
			if (identity.kind !== "enrollment") return false;
			if (statePath === void 0) throw new Error("enrollment state path is missing");
			const state = {
				version: 1,
				deviceId: welcome.deviceId,
				privateKeyPem: identity.privateKeyPem,
				publicKeyPem: identity.publicKeyPem,
				server: identity.server,
				enrolledAt: (/* @__PURE__ */ new Date()).toISOString(),
				...identity.label === void 0 ? {} : { label: identity.label }
			};
			await saveState(statePath, state);
			identity = {
				kind: "device",
				state
			};
			enrollmentCompleted = true;
			logger.log("info", "enrollment state saved", {
				deviceId: state.deviceId,
				statePath
			});
			return true;
		});
		if (options.signal.aborted) return {
			terminal: false,
			...result.closeCode === void 0 ? {} : { closeCode: result.closeCode }
		};
		if (result.terminal) return result;
		if (enrollmentCompleted && result.welcomed) return result;
		if (result.welcomed) retryAttempt = 0;
		const exponentialCap = Math.min(retryCapMs, retryBaseMs * 2 ** Math.min(retryAttempt, 20));
		const delay = Math.floor(random() * exponentialCap);
		logger.log("info", "reconnecting", { delayMs: delay });
		retryAttempt += 1;
		await waitForRetry(delay, options.signal);
	}
	return { terminal: false };
}
async function enrollDaemon(options) {
	const { privateKey, publicKey } = generateKeyPairSync("ed25519");
	return maintainConnection({
		kind: "enrollment",
		server: options.server,
		token: options.token,
		privateKeyPem: exportPem(privateKey),
		publicKeyPem: exportPem(publicKey),
		...options.label === void 0 ? {} : { label: options.label }
	}, options.statePath, options);
}
async function runDaemon(state, options) {
	return maintainConnection({
		kind: "device",
		state
	}, void 0, options);
}

//#endregion
export { USAGE as _, CONTROL_PROTOCOL as a, loadState as b, ProtocolError as c, publicKeySha256 as d, signHello as f, ArgumentError as g, stderrLogger as h, CAPABILITIES as i, createHeartbeat as l, verifyHelloSignature as m, enrollDaemon as n, MAX_MESSAGE_BYTES as o, signaturePayload as p, runDaemon as r, PROTOCOL_VERSION as s, DAEMON_VERSION as t, parseServerFrame as u, parseArgs as v, saveState as x, defaultStatePath as y };
//# sourceMappingURL=client.js.map