/** Public library surface of Reelforge. */

export { VERSION, PACKAGE_NAME } from './version.js';
export * from './types.js';
export {
  EASING_NAMES,
  applyEasing,
  cubicBezier,
  easings,
  isEasingName,
  resolveEasing,
  type EasingFunction,
} from './easing.js';
export {
  ColorError,
  formatColor,
  isGradient,
  isValidColor,
  mixColor,
  normalizeColor,
  paintToCss,
  parseColor,
  withAlpha,
} from './color.js';
export {
  evaluateNumber,
  isKeyframeList,
  isSortedKeyframes,
  isValidEasing,
  validateNumberTrack,
} from './tracks.js';
export {
  FPS_MAX,
  FPS_MIN,
  buildTimeline,
  clampFrame,
  frameToTime,
  framesForDuration,
  resolveFrame,
  sceneStartTime,
  timeToFrame,
  type CompiledTransition,
  type FrameState,
  type Timeline,
  type TimelineSceneInput,
  type TimelineSegment,
  type TransitionState,
} from './timeline.js';
export { LIMITS, assertValidVideo, isValidVideo, validateVideo } from './validate.js';
export {
  compileVideo,
  defaultTransitionDuration,
  isVideoDefinition,
  normalizeVideo,
  type CompileOptions,
  type CompiledScene,
  type CompiledVideo,
} from './compile.js';
export {
  BrowserPool,
  DEFAULT_CHROMIUM_ARGS,
  type BrowserLease,
  type BrowserPoolOptions,
  type PageOptions,
  type PoolStats,
} from './browser/pool.js';
export { RUNTIME_SOURCE, STAGE_CSS } from './browser/runtime.js';
export {
  FrameEncoder,
  PNG_SIGNATURE,
  buildFfmpegArgs,
  defaultFfmpegPath,
  defaultFfprobePath,
  readPngSize,
  type EncoderState,
  type FrameEncoderOptions,
} from './render/encoder.js';
export {
  applyRenderOverrides,
  renderVideo,
  type RenderOptions,
  type RenderOverrides,
  type RenderProgress,
  type RenderResult,
} from './render/renderer.js';
export { parseRational, probeVideo, type VideoProbe } from './render/probe.js';
export {
  EMPTY_PROGRESS,
  TERMINAL_STATUSES,
  isTerminalStatus,
  toPublicJob,
  type CancelOutcome,
  type CancelResult,
  type JobProgress,
  type JobRecord,
  type JobRenderOptions,
  type JobRunner,
  type JobRunnerContext,
  type JobRunnerResult,
  type JobStatus,
  type NewJobInput,
  type PublicJob,
} from './jobs/types.js';
export {
  isPostgresUrl,
  resolveStoreOptionsFromEnv,
  type JobFinalizePatch,
  type JobStore,
  type StoreOptions,
} from './jobs/store.js';
export { SqliteJobStore } from './jobs/sqlite-store.js';
export { PostgresJobStore } from './jobs/postgres-store.js';
export { JobQueue, sanitizeJobOptions, type JobQueueOptions, type QueueStats } from './jobs/queue.js';
export {
  createRenderRunner,
  jobOutputPath,
  loadJobScene,
  resolveSceneFile,
  type RenderRunnerOptions,
  type SceneSource,
} from './jobs/runner.js';
export {
  getTemplate,
  launchTemplate,
  listTemplates,
  socialTemplate,
  templateNames,
  type TemplateEntry,
  type TemplateSummary,
} from './templates/index.js';
export {
  createApp,
  parseRangeHeader,
  type AppOptions,
  type ListeningAddress,
  type ReelforgeApp,
} from './server/app.js';
export {
  buildPreviewHtml,
  startPreviewServer,
  type PreviewServer,
  type PreviewServerOptions,
} from './preview/server.js';
export { runDoctor, type DoctorCheck, type DoctorOptions, type DoctorReport } from './doctor.js';
export {
  ReelforgeError,
  ValidationError,
  RenderError,
  EncoderError,
  BrowserError,
  StoreError,
  errorMessage,
  type ValidationIssue,
} from './errors.js';
export { createJobStore } from './jobs/create-store.js';
export { benchmarkRender, benchmarkThroughput, benchmarkVideo, type BenchmarkResult, type ThroughputResult } from './bench.js';
