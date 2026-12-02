export {
  CAPABILITIES,
  CONTROL_PROTOCOL,
  MAX_MESSAGE_BYTES,
  PROTOCOL_VERSION,
  ProtocolError,
  createHeartbeat,
  parseServerFrame,
  publicKeySha256,
  signHello,
  signaturePayload,
  verifyHelloSignature,
  type ChallengeFrame,
  type HeartbeatAckFrame,
  type HeartbeatFrame,
  type HelloFrame,
  type HelloWithoutSignature,
  type PingFrame,
  type ServerFrame,
  type WelcomeFrame,
} from './protocol.js'
export {
  DAEMON_VERSION,
  enrollDaemon,
  runDaemon,
  type DaemonOptions,
  type DaemonResult,
  type EnrollOptions,
} from './client.js'
export { defaultStatePath, loadState, saveState, type DaemonState } from './state.js'
export { ArgumentError, parseArgs, type CliArguments } from './args.js'
