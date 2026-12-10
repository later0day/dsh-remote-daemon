import { createRequire } from "node:module";
import { createHash, createPublicKey, generateKeyPairSync, randomUUID, sign, verify } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { arch, homedir, hostname, platform } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import WebSocket from "ws";
import { spawn } from "node:child_process";
import { constants } from "node:fs";

//#region rolldown:runtime
var __require = /* @__PURE__ */ createRequire(import.meta.url);

//#endregion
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
	const stat$1 = await lstat(path);
	if (!stat$1.isFile()) throw new Error(`state is not a regular file: ${path}`);
	if (process.platform !== "win32" && (stat$1.mode & 63) !== 0) throw new Error(`refusing group/world-accessible private-key state: ${path}`);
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
//#region src/ledger.ts
/**
* Durable operation ledger on the daemon side: one-row-per-operation idempotency,
* process tracking, and stdout/stderr event journals for resume.
* @module dsh-remote-daemon/ledger
*/
var InMemoryLedger = class {
	ops = /* @__PURE__ */ new Map();
	seq = 0;
	events = [];
	path_;
	constructor(maxEvents = 1e5) {
		this.maxEvents = maxEvents;
	}
	setPath(path) {
		this.path_ = path;
	}
	async getOrCreate(opId, kind, cwd) {
		let op = this.ops.get(opId);
		if (op === void 0) {
			op = {
				opId,
				kind,
				state: "offered",
				createdAt: (/* @__PURE__ */ new Date()).toISOString(),
				updatedAt: (/* @__PURE__ */ new Date()).toISOString()
			};
			if (cwd !== void 0) op.cwd = cwd;
			this.ops.set(opId, op);
		}
		return op;
	}
	transition(opId, state, extra) {
		const op = this.ops.get(opId);
		if (op === void 0) throw new Error(`unknown operation ${opId}`);
		if (extra !== void 0) Object.assign(op, extra);
		Object.assign(op, {
			state,
			updatedAt: (/* @__PURE__ */ new Date()).toISOString()
		});
		return { ...op };
	}
	get(opId) {
		return this.ops.get(opId);
	}
	appendEvent(opId, channel, data) {
		this.seq += 1;
		this.events.push({
			seq: this.seq,
			opId,
			time: (/* @__PURE__ */ new Date()).toISOString(),
			channel,
			data
		});
		if (this.events.length > this.maxEvents) this.events.splice(0, this.events.length - this.maxEvents);
	}
	getEvents(opId, afterSeq) {
		return this.events.filter((e) => e.opId === opId && e.seq > (afterSeq ?? 0));
	}
	listOps(state) {
		const all = [...this.ops.values()];
		return state === void 0 ? all : all.filter((op) => op.state === state);
	}
	async flush() {
		if (this.path_ === void 0) return;
		const snapshot = {
			ops: [...this.ops.values()],
			seq: this.seq
		};
		await writeFile(this.path_, JSON.stringify(snapshot, null, 2));
	}
	async restore() {
		if (this.path_ === void 0) return;
		try {
			const { size } = await stat(this.path_);
			if (size > 16777216) return;
		} catch {
			return;
		}
		try {
			const raw = JSON.parse(await (await import("node:fs/promises")).readFile(this.path_, "utf8"));
			if (raw?.ops && Array.isArray(raw.ops)) for (const op of raw.ops) this.ops.set(op.opId, op);
			this.seq = raw?.seq ?? 0;
		} catch {}
	}
	async drainTerminated(keepMs = 6e5) {
		const cutoff = new Date(Date.now() - keepMs).toISOString();
		const terminal = new Set([
			"completed",
			"failed",
			"cancelled",
			"timeout",
			"aborted",
			"rejected"
		]);
		for (const [id, op] of this.ops) if (terminal.has(op.state) && op.updatedAt < cutoff) this.ops.delete(id);
		this.events = this.events.filter((e) => this.ops.has(e.opId) || e.time > cutoff).slice(-this.maxEvents);
	}
};
const defaultLedger = new InMemoryLedger();

//#endregion
//#region src/executor.ts
/**
* Remote process execution with process-group containment, stdout/stderr spool,
* and graceful cancellation escalation.
* @module dsh-remote-daemon/executor
*/
const MAX_OUTPUT = 16 * 1024 * 1024;
const active = /* @__PURE__ */ new Map();
function signalProcessGroup(child, signal) {
	const pid = child.pid;
	if (pid === void 0) return;
	try {
		if (process.platform !== "win32") process.kill(-pid, signal);
		else child.kill(signal);
	} catch {
		try {
			child.kill(signal);
		} catch {}
	}
}
async function run(op, command, env, deadlineMs, maxOutputBytes = MAX_OUTPUT) {
	if (active.has(op.opId)) throw new Error(`operation ${op.opId} is already running`);
	return new Promise((resolve$1) => {
		const child = spawn(command, {
			shell: true,
			cwd: op.cwd ?? process.cwd(),
			env: {
				...process.env,
				...env ?? {}
			},
			stdio: [
				"ignore",
				"pipe",
				"pipe"
			],
			detached: true
		});
		let finishDrain;
		const drainPromise = new Promise((resolveDrain) => {
			finishDrain = resolveDrain;
		});
		const handle = {
			pid: child.pid ?? 0,
			stdoutBytes: 0,
			stderrBytes: 0,
			cancelled: false,
			timedOut: false,
			done: false,
			exitCode: null,
			truncated: false,
			stdoutTruncated: false,
			stderrTruncated: false,
			drain() {
				return drainPromise;
			},
			forceKill() {
				signalProcessGroup(child, "SIGKILL");
			}
		};
		const entry = {
			process: child,
			handle
		};
		defaultLedger.transition(op.opId, "running", { pid: handle.pid });
		active.set(op.opId, entry);
		if (deadlineMs !== void 0 && deadlineMs > 0) {
			entry.deadline = setTimeout(() => {
				handle.timedOut = true;
				cancel(op.opId);
				defaultLedger.transition(op.opId, "timeout", { error: "deadline exceeded" });
			}, deadlineMs);
			entry.deadline.unref();
		}
		const outputLimit = Number.isSafeInteger(maxOutputBytes) ? Math.max(0, Math.min(maxOutputBytes, MAX_OUTPUT)) : MAX_OUTPUT;
		const stdout = [];
		const stderr = [];
		let stdoutBytes = 0, stderrBytes = 0;
		const appendTail = (target, chunk, channel) => {
			if (handle.done || chunk.byteLength === 0) return;
			target.push(chunk);
			if (channel === "stdout") stdoutBytes += chunk.byteLength;
			else stderrBytes += chunk.byteLength;
			let bytes = channel === "stdout" ? stdoutBytes : stderrBytes;
			let truncated = false;
			while (bytes > outputLimit && target.length > 0) {
				truncated = true;
				handle.truncated = true;
				if (channel === "stdout") handle.stdoutTruncated = true;
				else handle.stderrTruncated = true;
				const first = target[0];
				const excess = bytes - outputLimit;
				if (first.byteLength <= excess) {
					target.shift();
					bytes -= first.byteLength;
				} else {
					target[0] = first.subarray(excess);
					bytes -= excess;
				}
			}
			if (truncated) while (target.length > 0) {
				const first = target[0];
				let offset = 0;
				while (offset < first.byteLength && (first[offset] & 192) === 128) offset += 1;
				if (offset === 0) break;
				bytes -= offset;
				if (offset < first.byteLength) {
					target[0] = first.subarray(offset);
					break;
				}
				target.shift();
			}
			if (channel === "stdout") stdoutBytes = bytes;
			else stderrBytes = bytes;
		};
		child.stdout.on("data", (chunk) => appendTail(stdout, chunk, "stdout"));
		child.stderr.on("data", (chunk) => appendTail(stderr, chunk, "stderr"));
		const settled = (code, signal) => {
			if (handle.done) return;
			for (const data of stdout) defaultLedger.appendEvent(op.opId, "stdout", data);
			for (const data of stderr) defaultLedger.appendEvent(op.opId, "stderr", data);
			handle.stdoutBytes = stdoutBytes;
			handle.stderrBytes = stderrBytes;
			handle.done = true;
			handle.exitCode = signal === null ? code : null;
			if (signal !== null) handle.signal = signal;
			const e = active.get(op.opId);
			if (e?.deadline !== void 0) clearTimeout(e.deadline);
			active.delete(op.opId);
			if (!handle.timedOut) defaultLedger.transition(op.opId, handle.cancelled ? "cancelled" : handle.error === void 0 && code === 0 ? "completed" : "failed");
			finishDrain();
		};
		child.on("close", settled);
		child.on("error", (err) => {
			handle.error = err.message;
		});
		resolve$1(handle);
	});
}
function cancel(opId) {
	const entry = active.get(opId);
	if (entry === void 0) return false;
	entry.handle.cancelled = true;
	signalProcessGroup(entry.process, "SIGINT");
	const terminate = setTimeout(() => {
		if (!entry.handle.done) signalProcessGroup(entry.process, "SIGTERM");
	}, 5e3);
	const kill = setTimeout(() => {
		if (!entry.handle.done) signalProcessGroup(entry.process, "SIGKILL");
	}, 1e4);
	terminate.unref();
	kill.unref();
	return true;
}

//#endregion
//#region src/channels.ts
const CHANNEL_STDOUT = 1;
const CHANNEL_STDERR = 2;
const CHANNEL_FILE_DATA = 3;
/** Phase-3: PTY output relayed hub←daemon; PTY input travels as hub→daemon binary on the same channel id. */
const CHANNEL_PTY_OUTPUT = 4;
const CHANNEL_PTY_INPUT = 5;
function packBinary(channel, streamId, data) {
	const frames = [];
	let offset = 0;
	do {
		const piece = data.subarray(offset, offset + 65535);
		const header = Buffer.allocUnsafe(7);
		header[0] = channel;
		header.writeUInt32BE(streamId, 1);
		header.writeUInt16BE(piece.byteLength, 5);
		frames.push(Buffer.concat([header, piece]));
		offset += 65535;
	} while (offset < data.byteLength);
	return frames;
}
/** Send every frame of a chunked payload on one open WebSocket. */
function sendBinary(ws, open$1, channel, streamId, data) {
	if (ws.readyState !== open$1) return;
	for (const frame of packBinary(channel, streamId, data)) ws.send(frame);
}

//#endregion
//#region src/path-policy.ts
/** Canonical daemon-side confinement for hub-dispatched paths. */
function contained(root, target) {
	const child = relative(root, target);
	return child === "" || child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
}
async function sameFile(handle, path) {
	const [opened, resolved] = await Promise.all([handle.stat(), stat(path)]);
	return opened.dev === resolved.dev && opened.ino === resolved.ino;
}
function isUnavailableRootError(error) {
	const code = error.code;
	return code === "ENOENT" || code === "EACCES" || code === "EPERM" || code === "ENOTDIR";
}
async function canonicalRoots(roots) {
	if (roots.length === 0) throw new Error("path operation denied: no remote roots were supplied");
	const canonical = [];
	for (const root of roots) {
		if (!isAbsolute(root)) throw new Error(`path operation denied: root is not absolute: ${root}`);
		try {
			canonical.push(await realpath(root));
		} catch (error) {
			if (!isUnavailableRootError(error)) throw error;
		}
	}
	if (canonical.length === 0) throw new Error("path operation denied: none of the configured roots exist on this host");
	return canonical;
}
function rootsFromFrame(frame) {
	if (!Array.isArray(frame.roots) || !frame.roots.every((root) => typeof root === "string")) throw new Error("path operation denied: remote roots are missing or malformed");
	return frame.roots;
}
function scopeFromFrame(frame) {
	if (frame.scope === void 0) return void 0;
	if (typeof frame.scope !== "string") throw new Error("path operation denied: scope is malformed");
	return frame.scope;
}
async function assertAllowed(target, roots, scope, source) {
	const allowed = await canonicalRoots(roots);
	if (!allowed.some((root) => contained(root, target))) throw new Error(`path operation denied: target resolves outside configured roots: ${source}`);
	if (scope === void 0) return;
	const canonicalScope = await realpath(scope);
	if (!allowed.some((root) => contained(root, canonicalScope)) || !contained(canonicalScope, target)) throw new Error(`path operation denied: target resolves outside operation scope: ${source}`);
}
async function canonicalExistingPath(path, roots, scope) {
	if (!isAbsolute(path)) throw new Error(`path operation denied: path is not absolute: ${path}`);
	const target = await realpath(path);
	await assertAllowed(target, roots, scope, path);
	return target;
}
/** Open first, then validate the opened inode so a symlink swap cannot redirect a read. */
async function openAllowedFile(path, roots, scope) {
	if (!isAbsolute(path)) throw new Error(`path operation denied: path is not absolute: ${path}`);
	const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const target = await realpath(path);
		if (!await sameFile(handle, target)) throw new Error(`path operation denied: path changed while it was opened: ${path}`);
		await assertAllowed(target, roots, scope, path);
		return handle;
	} catch (error) {
		await handle.close().catch(() => void 0);
		throw error;
	}
}
/** Pin and validate the target's parent directory for the duration of an atomic write. */
async function openAllowedWritablePath(path, roots, scope) {
	if (!isAbsolute(path)) throw new Error(`path operation denied: path is not absolute: ${path}`);
	const parentInput = dirname(path);
	const directory = await open(parentInput, constants.O_RDONLY | (constants.O_DIRECTORY ?? 0));
	try {
		const parent = await realpath(parentInput);
		if (!await sameFile(directory, parent)) throw new Error(`path operation denied: parent changed while it was opened: ${path}`);
		const canonicalPath = join(parent, basename(path));
		await assertAllowed(canonicalPath, roots, scope, path);
		return {
			directory,
			path: join(process.platform === "linux" ? `/proc/self/fd/${String(directory.fd)}` : process.platform === "darwin" ? `/dev/fd/${String(directory.fd)}` : parent, basename(path)),
			canonicalPath
		};
	} catch (error) {
		await directory.close().catch(() => void 0);
		throw error;
	}
}

//#endregion
//#region src/pty.ts
const WS_OPEN$1 = 1;
const sessions = /* @__PURE__ */ new Map();
let rawSpawn;
try {
	rawSpawn = __require("node-pty").spawn;
} catch {}
/** Shell words for the command; a bare executable spawns with no arguments. */
function shellWords(command) {
	const parts = command.trim().split(/\s+/u);
	return {
		file: parts[0] ?? "bash",
		args: parts.slice(1)
	};
}
/**
* Open a PTY shell for one streamId.
* @returns an error string when the PTY could not be opened (missing
* node-pty, spawn failure), undefined on success.
*/
function openPty(ws, streamId, options) {
	if (rawSpawn === void 0) return "pty is not supported on this daemon (node-pty missing)";
	if (sessions.has(streamId)) return `stream ${streamId} already has a pty`;
	const command = options.command ?? "bash";
	const cols = options.cols ?? 80;
	const rows = options.rows ?? 24;
	if (rawSpawn === void 0) return "pty is not supported on this daemon (node-pty missing)";
	const { file, args } = shellWords(command);
	let pty;
	try {
		pty = rawSpawn(file, args, {
			name: "xterm-256color",
			cols,
			rows,
			...options.cwd === void 0 ? {} : { cwd: options.cwd },
			...options.env === void 0 ? {} : { env: options.env }
		});
	} catch (error) {
		return `spawn failed: ${error instanceof Error ? error.message : String(error)}`;
	}
	const session = {
		streamId,
		pty,
		buffer: [],
		listeners: [],
		closed: false
	};
	sessions.set(streamId, session);
	pty.onData((data) => {
		const chunk = Buffer.from(data, "utf8");
		if (session.closed) return;
		for (const listener of session.listeners) listener(chunk);
		session.buffer.push(chunk);
		if (session.buffer.length > 200) session.buffer.splice(0, session.buffer.length - 200);
		sendBinary(ws, WS_OPEN$1, CHANNEL_PTY_OUTPUT, streamId, chunk);
	});
	pty.onExit(({ exitCode }) => {
		session.closed = true;
		sessions.delete(streamId);
		if (ws.readyState === WS_OPEN$1) ws.send(JSON.stringify({
			type: "pty-exit",
			streamId,
			exitCode
		}));
	});
}
/** Write input to one PTY. Returns false when no such session exists. */
function ptyInput(streamId, data) {
	const session = sessions.get(streamId);
	if (session === void 0) return false;
	session.pty.write(data.toString("utf8"));
	return true;
}
/** Resize one PTY. Returns false when no such session exists. */
function ptyResize(streamId, cols, rows) {
	const session = sessions.get(streamId);
	if (session === void 0) return false;
	session.pty.resize(cols, rows);
	return true;
}
/** Close one PTY. Returns false when no such session existed. */
function ptyClose(streamId) {
	const session = sessions.get(streamId);
	if (session === void 0) return false;
	session.closed = true;
	sessions.delete(streamId);
	session.pty.kill();
	return true;
}
/** List open PTY stream ids (for diagnostics). */
function ptyStreams() {
	return [...sessions.keys()];
}

//#endregion
//#region src/handler.ts
/**
* Phase-2 handler: dispatches exec-request/file-* frames from the hub to the
* executor, forwarding binary stdout/stderr/file-data back through the WSS.
* Installed on the socket during the active phase, alongside heartbeat.
*
* Correctness rules this module owns:
*  - per-operation send cursors so journal replay never duplicates output;
*  - all binary payloads go through chunked framing (≤65535 bytes per frame);
*  - stream-abort maps streamId → operation id, not the other way round;
*  - file writes use the 7-byte header offsets and atomic temp+rename.
* @module dsh-remote-daemon/handler
*/
const WS_OPEN = 1;
const MAX_FILE_READ_BYTES = 32 * 1024 * 1024;
const MAX_FILE_WRITE_BYTES = 32 * 1024 * 1024;
const SEND_CURSOR = /* @__PURE__ */ new WeakMap();
const STREAM_OWNER = /* @__PURE__ */ new WeakMap();
const STREAM_ABORT = /* @__PURE__ */ new WeakMap();
function cursorFor(ws, opId) {
	let map = SEND_CURSOR.get(ws);
	if (map === void 0) {
		map = /* @__PURE__ */ new Map();
		SEND_CURSOR.set(ws, map);
	}
	return map.get(opId) ?? 0;
}
function advanceCursor(ws, opId, seq) {
	let map = SEND_CURSOR.get(ws);
	if (map === void 0) {
		map = /* @__PURE__ */ new Map();
		SEND_CURSOR.set(ws, map);
	}
	map.set(opId, seq);
}
function ownerFor(ws, streamId) {
	return STREAM_OWNER.get(ws)?.get(streamId);
}
function claimStream(ws, streamId, opId) {
	let map = STREAM_OWNER.get(ws);
	if (map === void 0) {
		map = /* @__PURE__ */ new Map();
		STREAM_OWNER.set(ws, map);
	}
	map.set(streamId, opId);
}
function registerAbort(ws, streamId, abort) {
	let map = STREAM_ABORT.get(ws);
	if (map === void 0) {
		map = /* @__PURE__ */ new Map();
		STREAM_ABORT.set(ws, map);
	}
	map.set(streamId, abort);
}
function releaseStream(ws, streamId) {
	STREAM_OWNER.get(ws)?.delete(streamId);
	STREAM_ABORT.get(ws)?.delete(streamId);
}
function handlePhase2(frame, ws, _state) {
	const logger = stderrLogger;
	const type = String(frame.type ?? "");
	const send = (f) => {
		if (ws.readyState === WS_OPEN) ws.send(JSON.stringify(f));
	};
	if (type === "exec-request") {
		const opId = String(frame.operationId ?? "");
		const command = String(frame.command ?? "");
		const cwd = frame.cwd === void 0 ? void 0 : String(frame.cwd);
		const env = frame.env !== null && typeof frame.env === "object" && !Array.isArray(frame.env) ? frame.env : void 0;
		const deadlineMs = frame.deadlineMs === void 0 ? void 0 : Number(frame.deadlineMs);
		const maxOutputBytes = frame.maxOutputBytes === void 0 ? void 0 : Number(frame.maxOutputBytes);
		const streamId = Number(frame.streamId ?? 0);
		if (opId === "" || command === "" || !Number.isSafeInteger(streamId) || streamId < 1) return;
		claimStream(ws, streamId, opId);
		(async () => {
			const canonicalCwd = cwd === void 0 ? void 0 : await canonicalExistingPath(cwd, rootsFromFrame(frame), scopeFromFrame(frame));
			const op = await defaultLedger.getOrCreate(opId, "exec", canonicalCwd);
			const existing = defaultLedger.get(op.opId);
			if (existing !== void 0 && (existing.state === "running" || existing.state === "started")) return;
			defaultLedger.transition(op.opId, "accepted");
			const handle = await run(op, command, env, deadlineMs, maxOutputBytes);
			send({
				type: "exec-accepted",
				streamId,
				operationId: opId,
				pid: handle.pid
			});
			await handle.drain();
			const events = defaultLedger.getEvents(opId, cursorFor(ws, opId));
			for (const event of events) {
				sendBinary(ws, WS_OPEN, event.channel === "stdout" ? CHANNEL_STDOUT : CHANNEL_STDERR, streamId, event.data);
				advanceCursor(ws, opId, event.seq);
			}
			send({
				type: "exec-exit",
				streamId,
				exitCode: handle.exitCode,
				...handle.signal === void 0 ? {} : { signal: handle.signal },
				...handle.error === void 0 ? {} : { error: handle.error },
				...handle.timedOut ? { timedOut: true } : {},
				truncated: handle.truncated,
				stdoutTruncated: handle.stdoutTruncated,
				stderrTruncated: handle.stderrTruncated
			});
			releaseStream(ws, streamId);
		})().catch((error) => {
			const message = error instanceof Error ? error.message : String(error);
			send({
				type: "exec-exit",
				streamId,
				exitCode: -1,
				truncated: false,
				error: message
			});
			releaseStream(ws, streamId);
			logger.log("warn", "exec failed", {
				opId,
				error: message
			});
		});
		return;
	}
	if (type === "pty-open") {
		const streamId = Number(frame.streamId ?? 0);
		if (!Number.isSafeInteger(streamId) || streamId < 1) return;
		const command = frame.command === void 0 ? void 0 : String(frame.command);
		const cols = frame.cols === void 0 ? 80 : Number(frame.cols);
		const rows = frame.rows === void 0 ? 24 : Number(frame.rows);
		const cwd = frame.cwd === void 0 ? void 0 : String(frame.cwd);
		(async () => {
			const canonicalCwd = cwd === void 0 ? void 0 : await canonicalExistingPath(cwd, rootsFromFrame(frame), scopeFromFrame(frame));
			const error = openPty(ws, streamId, {
				...command === void 0 ? {} : { command },
				cols,
				rows,
				...canonicalCwd === void 0 ? {} : { cwd: canonicalCwd }
			});
			if (error === void 0) send({
				type: "pty-opened",
				streamId
			});
			else send({
				type: "pty-error",
				streamId,
				error
			});
		})().catch((error) => {
			send({
				type: "pty-error",
				streamId,
				error: error instanceof Error ? error.message : String(error)
			});
		});
		return;
	}
	if (type === "pty-resize") {
		const streamId = Number(frame.streamId ?? 0);
		const cols = Number(frame.cols ?? 80);
		const rows = Number(frame.rows ?? 24);
		if (!Number.isSafeInteger(streamId) || streamId < 1) return;
		send(ptyResize(streamId, cols, rows) ? {
			type: "pty-resized",
			streamId
		} : {
			type: "pty-error",
			streamId,
			error: "no such pty"
		});
		return;
	}
	if (type === "pty-close") {
		const streamId = Number(frame.streamId ?? 0);
		if (!Number.isSafeInteger(streamId) || streamId < 1) return;
		send(ptyClose(streamId) ? {
			type: "pty-closed",
			streamId
		} : {
			type: "pty-error",
			streamId,
			error: "no such pty"
		});
		return;
	}
	if (type === "pty-list") {
		send({
			type: "pty-sessions",
			streams: ptyStreams()
		});
		return;
	}
	if (type === "stream-abort") {
		const streamId = Number(frame.streamId ?? 0);
		if (!Number.isSafeInteger(streamId) || streamId < 1) return;
		const abort = STREAM_ABORT.get(ws)?.get(streamId);
		if (abort !== void 0) abort();
		else {
			const owner = ownerFor(ws, streamId);
			if (owner !== void 0) cancel(owner);
		}
		return;
	}
	if (type === "file-read-request") {
		const opId = String(frame.operationId ?? "");
		const path = String(frame.path ?? "");
		const offset = Number(frame.offset ?? 0);
		const maxBytes = Number(frame.maxBytes ?? 4096);
		const streamId = Number(frame.streamId ?? 0);
		if (opId === "" || path === "" || !Number.isSafeInteger(streamId) || streamId < 1 || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(maxBytes) || maxBytes <= 0) return;
		claimStream(ws, streamId, opId);
		let aborted = false;
		let fd;
		registerAbort(ws, streamId, () => {
			if (aborted) return;
			aborted = true;
			fd?.close().catch(() => void 0);
			const op = defaultLedger.get(opId);
			if (op !== void 0) defaultLedger.transition(op.opId, "cancelled");
			releaseStream(ws, streamId);
		});
		(async () => {
			fd = await openAllowedFile(path, rootsFromFrame(frame), scopeFromFrame(frame));
			if (aborted) return;
			const op = await defaultLedger.getOrCreate(opId, "read-file");
			if (aborted) {
				defaultLedger.transition(op.opId, "cancelled");
				return;
			}
			defaultLedger.transition(op.opId, "started");
			const limit = Math.min(maxBytes, MAX_FILE_READ_BYTES);
			const buffer = Buffer.alloc(limit + 1);
			const { bytesRead } = await fd.read(buffer, 0, buffer.byteLength, offset);
			if (aborted) return;
			const data = buffer.subarray(0, Math.min(bytesRead, limit));
			sendBinary(ws, WS_OPEN, CHANNEL_FILE_DATA, streamId, data);
			send({
				type: "file-read-result",
				streamId,
				size: data.byteLength,
				truncated: bytesRead > limit
			});
			defaultLedger.transition(op.opId, "completed");
		})().catch(async (error) => {
			if (aborted) return;
			const message = error instanceof Error ? error.message : String(error);
			const op = await defaultLedger.getOrCreate(opId, "read-file");
			send({
				type: "file-read-result",
				streamId,
				size: 0,
				truncated: true,
				error: message
			});
			defaultLedger.transition(op.opId, "failed", { error: message });
		}).finally(async () => {
			await fd?.close().catch(() => void 0);
			releaseStream(ws, streamId);
		});
		return;
	}
	if (type === "file-write-request") {
		const opId = String(frame.operationId ?? "");
		const path = String(frame.path ?? "");
		const size = Number(frame.size ?? 0);
		const mode = frame.mode === void 0 ? 420 : Number(frame.mode);
		const streamId = Number(frame.streamId ?? 0);
		if (opId === "" || path === "" || !Number.isSafeInteger(streamId) || streamId < 1 || !Number.isSafeInteger(size) || size < 0) return;
		if (size > MAX_FILE_WRITE_BYTES) {
			send({
				type: "file-write-result",
				streamId,
				committed: false,
				error: `file exceeds the ${String(MAX_FILE_WRITE_BYTES)}-byte write limit`
			});
			return;
		}
		claimStream(ws, streamId, opId);
		let aborted = false;
		let committing = false;
		let timer;
		let onMessage;
		let temp;
		let writable;
		const controller = new AbortController();
		const cleanup = () => {
			if (timer !== void 0) clearTimeout(timer);
			if (onMessage !== void 0) ws.off("message", onMessage);
			if (writable !== void 0) {
				writable.directory.close().catch(() => void 0);
				writable = void 0;
			}
			releaseStream(ws, streamId);
		};
		registerAbort(ws, streamId, () => {
			if (aborted || committing) return;
			aborted = true;
			controller.abort();
			cleanup();
			if (temp !== void 0) rm(temp, { force: true }).catch(() => void 0);
			const op = defaultLedger.get(opId);
			if (op !== void 0) defaultLedger.transition(op.opId, "cancelled");
		});
		(async () => {
			writable = await openAllowedWritablePath(path, rootsFromFrame(frame), scopeFromFrame(frame));
			if (aborted) return;
			const op = await defaultLedger.getOrCreate(opId, "write-file");
			if (aborted) {
				defaultLedger.transition(op.opId, "cancelled");
				return;
			}
			defaultLedger.transition(op.opId, "started");
			send({
				type: "file-write-accepted",
				streamId,
				operationId: opId
			});
			const chunks = [];
			let total = 0;
			timer = setTimeout(() => {
				if (aborted || total >= size) return;
				const message = "file write data timed out";
				defaultLedger.transition(op.opId, "timeout", { error: message });
				send({
					type: "file-write-result",
					streamId,
					committed: false,
					error: message
				});
				cleanup();
			}, 3e4);
			onMessage = (message, isBinary) => {
				if (!isBinary || aborted) return;
				const source = message instanceof ArrayBuffer ? Buffer.from(message) : Buffer.isBuffer(message) ? message : Buffer.concat(message);
				let offset = 0;
				while (offset + 7 <= source.byteLength) {
					const length = source.readUInt16BE(offset + 5);
					if (source.byteLength < offset + 7 + length) break;
					const channel = source[offset] ?? 1;
					const frameStream = source.readUInt32BE(offset + 1);
					const payload = source.subarray(offset + 7, offset + 7 + length);
					offset += 7 + length;
					if (channel !== CHANNEL_FILE_DATA || frameStream !== streamId) continue;
					if (total + payload.byteLength > size) {
						const message$1 = "file write received more data than declared";
						defaultLedger.transition(op.opId, "failed", { error: message$1 });
						send({
							type: "file-write-result",
							streamId,
							committed: false,
							error: message$1
						});
						cleanup();
						return;
					}
					chunks.push(payload);
					total += payload.byteLength;
					if (total === size) {
						if (timer !== void 0) clearTimeout(timer);
						ws.off("message", onMessage);
						const content = Buffer.concat(chunks);
						const hash = createHash("sha256").update(content).digest("hex");
						temp = join(dirname(writable.path), `.${randomUUID()}.tmp`);
						(async () => {
							try {
								await writeFile(temp, content, {
									mode,
									signal: controller.signal
								});
								if (aborted) return;
								committing = true;
								await rename(temp, writable.path);
								temp = void 0;
								if (aborted) return;
								send({
									type: "file-write-result",
									streamId,
									committed: true,
									sha256: hash
								});
								defaultLedger.transition(op.opId, "completed");
							} catch (error) {
								if (aborted) return;
								const message$1 = error instanceof Error ? error.message : String(error);
								send({
									type: "file-write-result",
									streamId,
									committed: false,
									error: message$1
								});
								defaultLedger.transition(op.opId, "failed", { error: message$1 });
							} finally {
								if (temp !== void 0) await rm(temp, { force: true }).catch(() => void 0);
								cleanup();
							}
						})();
						return;
					}
				}
			};
			ws.on("message", onMessage);
		})().catch(async (error) => {
			if (aborted) return;
			const message = error instanceof Error ? error.message : String(error);
			const op = await defaultLedger.getOrCreate(opId, "write-file");
			send({
				type: "file-write-result",
				streamId,
				committed: false,
				error: message
			});
			defaultLedger.transition(op.opId, "failed", { error: message });
			cleanup();
		});
		return;
	}
}

//#endregion
//#region src/protocol.ts
const CONTROL_PROTOCOL = "dsh-remote-control.v1";
const PROTOCOL_VERSION = 1;
const MAX_MESSAGE_BYTES = 1024 * 1024;
const CAPABILITIES = [
	"heartbeat-v1",
	"exec-v1",
	"files-v1",
	"pty-v1"
];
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
			if (isBinary) {
				const buf = rawDataToBuffer(data);
				if (buf.byteLength >= 7) {
					if ((buf[0] ?? 1) === CHANNEL_PTY_INPUT) {
						const streamId = buf.readUInt32BE(1);
						const length = buf.readUInt16BE(5);
						if (buf.byteLength >= 7 + length) ptyInput(streamId, buf.subarray(7, 7 + length));
						return;
					}
				}
				return;
			}
			const frame = parseServerFrame(rawDataToBuffer(data));
			if (frame === void 0) {
				handlePhase2(JSON.parse(rawDataToBuffer(data).toString()), socket, identity.kind === "device" ? identity.state : {
					deviceId: "",
					server: ""
				});
				return;
			}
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
			if (frame.type !== "heartbeat-ack") {
				handlePhase2(frame, socket, identity.kind === "device" ? identity.state : {
					deviceId: "",
					server: ""
				});
				return;
			}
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