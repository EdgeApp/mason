// @edge.app/mason: run Maestro YAML commands one at a time from
// JavaScript, through mason's local daemon.
//
//   import { Mason } from '@edge.app/mason'
//   const m = await Mason.attach({ device: 'FAKEPIXEL0002', appId: 'co.edgesecure.app' })
//   await m.launchApp({ clearState: true })
//   await m.tapOn('Login')
//   await m.assertVisible('Welcome', { timeout: 10_000 })

export { machineName, CLIENT_MACHINE_HEADER } from './transport.js'
export {
  Mason,
  DeviceFarmUtilities,
  hubURL,
  withQuery,
  ENV_HUB,
  ENV_TOKEN,
  ENV_CA,
  DEFAULT_HUB_PORT,
} from './daemon.js'
export type {
  ClaimOptions,
  ConnectOptions,
  DeviceAttachOptions,
  LeaseOptions,
  ReserveOptions,
  ShutdownOptions,
} from './daemon.js'
export { MasonDevice, buildValue, supportsStatusBar } from './device.js'
export type {
  CallOptions,
  CommandMethod,
  CommandMethods,
  FlowOptions,
  RestartOptions,
  RunOptions,
  Scalar,
  ScreenshotOptions,
} from './device.js'
export { ENV_HOLDER } from './holder.js'
export { MasonMaster } from './master.js'
export type {
  BuildDownload,
  BuildDownloadOptions,
  MasterAddresses,
  MasterBuilds,
  MasterCallOptions,
  MasterConnectOptions,
  MasterProjects,
  MasterRuns,
  MasterSecrets,
  MasterSnapshots,
  MasterTestMachines,
} from './master.js'
export {
  MasonError,
  isMasonError,
  codeFromStatus,
  EXIT_CODES,
  HTTP_STATUS,
} from './errors.js'
export { binaryPath, BUNDLED_TARGETS, PACKAGE_NAME } from './binary.js'
export {
  fetchBundleOutputs,
  pack,
  packFlow,
  upload,
  uploadBundle,
  uploadPath,
} from './pack.js'
export type {
  BundleManifest,
  FlowBundle,
  PackFlowOptions,
  PackUnit,
} from './pack.js'
export {
  resolveName,
  home,
  runDir,
  liveInfo,
  readInfo,
  ENV_NAME,
  ENV_HOME,
  ENV_DEVICE,
  ENV_BIN,
  DEFAULT_NAME,
} from './runfiles.js'
export * from '@edge.app/mason-types/testing'
export type * from '@edge.app/mason-types/master'
