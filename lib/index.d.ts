import { KeyLike } from "node:crypto";

//#region src/protocol.d.ts
declare const CONTROL_PROTOCOL = "dsh-remote-control.v1";
declare const PROTOCOL_VERSION: 1;
declare const MAX_MESSAGE_BYTES: number;
declare const CAPABILITIES: readonly ["heartbeat-v1", "exec-v1", "files-v1", "pty-v1"];
interface HelloWithoutSignature {
  type: 'hello';
  protocol: 1;
  deviceId?: string;
  enrollmentToken?: string;
  publicKeyPem: string;
  bootId: string;
  daemonVersion: string;
  os: string;
  arch: string;
  hostname: string;
  capabilities: string[];
  label?: string;
}
interface HelloFrame extends HelloWithoutSignature {
  signature: string;
}
interface ChallengeFrame {
  type: 'challenge';
  protocol: 1;
  challenge: string;
  serverTime: string;
}
interface WelcomeFrame {
  type: 'welcome';
  protocol: 1;
  deviceId: string;
  generation: number;
  heartbeatIntervalMs: number;
  leaseMs: number;
  serverTime: string;
}
interface HeartbeatAckFrame {
  type: 'heartbeat-ack';
  generation: number;
  seq: number;
  serverTime?: string;
}
interface PingFrame {
  type: 'ping';
  id?: string;
  nonce?: string;
  serverTime?: string;
  sentAt?: string;
}
interface ErrorFrame {
  type: 'error';
  code: string;
  message: string;
}
type ServerFrame = ChallengeFrame | WelcomeFrame | HeartbeatAckFrame | PingFrame | ErrorFrame;
interface HeartbeatFrame {
  type: 'heartbeat';
  generation: number;
  seq: number;
  bootId: string;
  sentAt: string;
  health: {
    daemon: 'ok';
  };
}
declare class ProtocolError extends Error {
  name: string;
}
declare function parseServerFrame(data: string | Buffer): ServerFrame | undefined;
declare function publicKeySha256(publicKeyPem: string): string;
declare function signaturePayload(challenge: string, helloWithoutSignature: HelloWithoutSignature): Buffer;
declare function signHello(challenge: string, helloWithoutSignature: HelloWithoutSignature, privateKey: KeyLike | string): HelloFrame;
declare function verifyHelloSignature(challenge: string, hello: HelloFrame): boolean;
declare function createHeartbeat(generation: number, seq: number, bootId: string, sentAt?: string): HeartbeatFrame;
//#endregion
//#region src/log.d.ts
type LogLevel = 'info' | 'warn' | 'error';
interface Logger {
  log(level: LogLevel, message: string, fields?: Readonly<Record<string, string | number>>): void;
}
//#endregion
//#region src/state.d.ts
interface DaemonState {
  version: 1;
  deviceId: string;
  privateKeyPem: string;
  publicKeyPem: string;
  server: string;
  enrolledAt: string;
  label?: string;
}
declare function defaultStatePath(env?: NodeJS.ProcessEnv): string;
declare function loadState(path: string): Promise<DaemonState>;
declare function saveState(path: string, state: DaemonState): Promise<void>;
//#endregion
//#region src/client.d.ts
declare const DAEMON_VERSION = "0.1.0";
interface DaemonOptions {
  signal: AbortSignal;
  bootId?: string;
  logger?: Logger;
  random?: () => number;
  retryBaseMs?: number;
  retryCapMs?: number;
}
interface EnrollOptions extends DaemonOptions {
  server: string;
  token: string;
  statePath: string;
  label?: string;
}
interface DaemonResult {
  terminal: boolean;
  closeCode?: number;
  closeReason?: string;
}
declare function enrollDaemon(options: EnrollOptions): Promise<DaemonResult>;
declare function runDaemon(state: DaemonState, options: DaemonOptions): Promise<DaemonResult>;
//#endregion
//#region src/args.d.ts
type CliArguments = {
  command: 'enroll';
  server: string;
  token: string;
  state: string;
  label?: string;
} | {
  command: 'run';
  state: string;
} | {
  command: 'status';
  state: string;
} | {
  command: 'help';
} | {
  command: 'version';
};
declare class ArgumentError extends Error {
  name: string;
}
declare function parseArgs(args: string[], env?: NodeJS.ProcessEnv): CliArguments;
//#endregion
export { ArgumentError, CAPABILITIES, CONTROL_PROTOCOL, type ChallengeFrame, type CliArguments, DAEMON_VERSION, type DaemonOptions, type DaemonResult, type DaemonState, type EnrollOptions, type HeartbeatAckFrame, type HeartbeatFrame, type HelloFrame, type HelloWithoutSignature, MAX_MESSAGE_BYTES, PROTOCOL_VERSION, type PingFrame, ProtocolError, type ServerFrame, type WelcomeFrame, createHeartbeat, defaultStatePath, enrollDaemon, loadState, parseArgs, parseServerFrame, publicKeySha256, runDaemon, saveState, signHello, signaturePayload, verifyHelloSignature };
//# sourceMappingURL=index.d.ts.map