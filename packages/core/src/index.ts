export * from './utils/index.js';
export * from './variants/index.js';
export * from './logging/ring-buffer.js';
export * from './config/index.js';
export * from './db/index.js';
export * from './analytics/index.js';
export * from './analytics/repository.js';
export * from './tasks/index.js';
export * from './main/types.js';
export * from './main/index.js';
export * from './parser/index.js';
export * from './formatters/index.js';
export * from './transformers/index.js';
export * from './debrid/index.js';
export * from './usenet/integration/index.js';
export * from './torrent/index.js';
export * from './engine/index.js';
// Kept out of `engine/index.ts`: they read both libraries, which import that.
export * from './engine/library.js';
export * from './engine/retention.js';
export * from './engine/archive.js';
export * from './engine/urls.js';
export * from './engine/windows.js';
export * from './release-blocklist/index.js';
export * from './stream-sessions/index.js';
export * from './shares/index.js';
export * from './arr/index.js';
export * from './proxy/index.js';
export * from './linked-accounts/index.js';
export * from './community/index.js';
export * from './app-reports/index.js';
export * from './watch-state/index.js';
export * from './jellyfin/index.js';
export * from './sync/index.js';
export * from './mux/index.js';
export * from './mux/hls.js';
export * from './mux/capacity-probe.js';
export * from './mux/capacity-guard.js';
export * from './utils/capacity-model.js';
export {
  createHlsSession,
  deleteSyncOffsetEntry,
  isValidSyncOffsetKey,
  isSyncIncompatibleError,
  listSyncOffsetEntries,
  MuxSyncIncompatibleError,
  MUX_SYNC_INCOMPATIBLE_CODE,
  type HlsSession,
  type HlsSessionOptions,
  type HlsSegment,
  type HlsStats,
  type SyncOffsetSummaryEntry,
} from './mux/hls-session.js';
export type {
  SyncAbortedBy,
  SyncCallDiagnostics,
  SyncCaller,
  SyncStderrClass,
  SyncWaitOutcome,
  SyncWaitSource,
} from './mux/sync-diagnostics.js';
export {
  injectMuxStreams,
  injectStreamMergePresetStreams,
  orderStreamMergeCards,
  shouldInjectLegacyMux,
  streamMergeSelectionTimeoutMs,
  type StreamMergePresetInjection,
  type StreamMergePresetInjectionOptions,
} from './mux/inject.js';
export * from './mux/presets.js';
export * from './utils/stream-merge-hls.js';
export { requestTitleMetadata } from './media-info/lookup.js';
export {
  httpReader,
  httpSequentialReader,
} from './media-info/readers.js';
export {
  extractHlsVideoIndex,
  withHlsVideoProxy,
} from './mux/hls-video-index.js';
export {
  withLoopbackUrl,
  type FileReader,
} from './media-info/loopback.js';
export {
  onPlay,
  onProxiedPlay,
  probesOn,
  idsFromVideoId,
  type PlaybackPlay,
} from './media-info/play.js';
export {
  mediaInfoProber,
  type ProbeFinished,
  type ProbeJob,
  type ProberSnapshot,
} from './media-info/probe.js';
export {
  mediaInfoFiles,
  mediaInfoSummary,
  pruneMediaInfoProbes,
  type MediaInfoFile,
  type MediaInfoSummary,
} from './media-info/summary.js';
export type { MediaInfoRecord } from './media-info/record.js';
export { shareStored, type StoredShare } from './media-info/community.js';
export { MEDIA_INFO_PROBE_PATHS } from './config/schema/media-info.js';
export { SceneMappingDataset } from './metadata/scene-mappings.js';
export { IdMappingDataset } from './metadata/id-mappings.js';
export {
  TorBoxSearchAddon,
  GDriveAddon,
  GoogleOAuth,
  GDriveAPI,
  TorznabAddon,
  NewznabAddon,
  ProwlarrAddon,
  KnabenAddon,
  EztvAddon,
  TheRARBGAddon,
  ThePirateBayAddon,
  TsukihimeAddon,
  TorrentGalaxyAddon,
  SeaDexAddon,
  EasynewsSearchAddon,
  EasynewsAuthSchema,
  EasynewsNzbParamsSchema,
  EasynewsApi,
  type EasynewsNzbParams,
  SeaDexDataset,
  LibraryAddon,
  XtreamAddon,
  XtreamError,
  testXtreamLogin,
  M3uAddon,
  M3uError,
  refreshLibraryCacheForService,
  testNabEndpoint,
  type NabNamespaceId,
} from './builtins/index.js';
export { PresetManager } from './presets/index.js';
export {
  buildPlayChain,
  getPlayChain,
  describeChainItem,
  isFailoverRetryableError,
} from './main/play-chain.js';
export type {
  PlayChainItem,
  PlayChainRecord,
  ResolvedPlayChain,
  FailoverContentType,
  BuildPlayChainOptions,
} from './main/play-chain.js';
export {
  runPlayChain,
  resolvePlaybackTarget,
  resolveExternalTarget,
  parsePlaybackUrl,
  decodeFileInfo,
} from './main/failover.js';
export type {
  PlaybackTarget,
  FailoverAttempt,
  RunPlayChainConfig,
  RunPlayChainResult,
} from './main/failover.js';
