/**
 * AI 研究中心 Phase 4 统一编程导出入口（纯模块导出，无服务启动副作用）
 * 供 Phase 4 研究专家直接调用：本地 CH 90d 高速加载、离线幂等缓存、V2 多轮 Validation 打磨、
 * Walk-Forward 滚动检验、事后归因落盘与最终 Sealed Holdout 盲测及 Promotion Gate 晋级。
 */
export * from './ch-dataset-loader.js';
export * from './gemini-cache.js';
export * from './attribution.js';
export * from './promotion-gate.js';
export * from './experiment-runner.js';
export {
  executeCliExperiment,
  parseCliExperimentArgs,
  type CliExperimentArgs,
} from './cli-experiment.js';
export {
  runCopyPreviewBacktest,
  simulateCopyPreview,
  simulateCopyPreviewAsync,
  computeDecisionInputs,
  computeDecisionInputsAsync,
  resolveBacktestTimeRange,
  type AsyncDecisionResolver,
  type CopyBacktestDecisionTrace,
  type CopyBacktestRequest,
  type CopyBacktestResponse,
  type PortfolioSnapshotAtDecision,
  type SignalClosedOutcome,
  type SimulateCopyPreviewAsyncInput,
  type SimulateCopyPreviewAsyncResult,
  type SimulateCopyPreviewInput,
} from './copy-preview-simulator.js';
