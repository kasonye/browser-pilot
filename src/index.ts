export { ActionActuator, parseKeyCombo } from './actuation/actuator.js';
export { GuardedBatchRunner } from './actuation/batch-runner.js';
export {
  classifyBiDiResourceType,
  deserializeBiDiValue,
  FirefoxBiDiBridgeTransport,
  translateBiDiKey,
} from './bidi/bidi-bridge.js';
export { discoverFirefoxBinary, launchManagedFirefox } from './bidi/firefox-launcher.js';
export { buildScopedFetchPatterns, NetworkMocker } from './causal/mocker.js';
export { isUnstableGeneratedId, synthesizePlaywrightLocator, TrajectoryReporter } from './causal/reporter.js';
export { redactHeaders, redactHeaderValue, redactSensitiveBody, TelemetryMonitor } from './causal/telemetry.js';
export { attachExistingBrowser } from './cdp/connector.js';
export {
  discoverBrowserBinary,
  getBrowserPilotHome,
  launchManagedBrowser,
  removeDirBestEffort,
  removeDirBestEffortAsync,
} from './cdp/launcher.js';
export { CdpMultiplexer, CdpSession } from './cdp/multiplexer.js';
export { PipeTransport, WebSocketTransport } from './cdp/transport.js';
export { DaemonClient } from './daemon/client.js';
export { DaemonServer, DEFAULT_EXT_RELAY_PORT, getDefaultDaemonEndpoint } from './daemon/server.js';
export { BrowserSession } from './daemon/session.js';
export { buildActionFromCli, parseArgv } from './interfaces/cli.js';
export { runDoctor, type DoctorCheck, type DoctorReport } from './interfaces/doctor.js';
export { formatCompactNetworkSummary } from './interfaces/mcp.js';
export { installAgentSkills } from './interfaces/skill-installer.js';
export { computeSnapshotDelta, formatSingleNode, formatSnapshotText } from './perception/differ.js';
export { PerceptionEngine } from './perception/fusion.js';
export {
  computeNodePngDiff,
  cropPngBuffer,
  decodePngBuffer,
  detectImageMimeType,
  encodePngBuffer,
} from './perception/visual-diff.js';
export { loadBpConfig, type BpConfigFile } from './protocol/config.js';
export { BpError, type BpErrorCode } from './protocol/errors.js';
export { BP_VERSION } from './protocol/version.js';
export type * from './protocol/ipc.js';
export type * from './protocol/snapshot.js';
