import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type { WhaleDto } from '@echelonfi/contracts';
import {
  BaselineSeries,
  CandlestickSeries,
  ColorType,
  createChart,
  createSeriesMarkers,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  LineStyle,
  type IChartApi,
  type SeriesMarker,
  type UTCTimestamp,
} from 'lightweight-charts';
import { ServiceApiError } from '../api/client';
import {
  researchApi,
  type CopyBacktestAction,
  type CopyBacktestCandle,
  type CopyBacktestCandleInterval,
  type CopyBacktestDecisionEffect,
  type CopyBacktestDataSource,
  type CopyBacktestDecisionTrace,
  type CopyBacktestJobState,
  type CopyBacktestLiveOperation,
  type CopyBacktestLiveSummary,
  type CopyBacktestOperation,
  type CopyBacktestRangePreset,
  type CopyBacktestResponse,
  type CopyBacktestRiskPreference,
} from '../api/services';
import { StatusBadge } from './StatusBadge';
import {
  formatNumber,
  formatPct,
  formatProfitFactor,
  formatTime,
  formatWhaleFreq,
  formatWhaleMetricsBrief,
  pnlClassName,
  shortenAddress,
  sortKoiByQuality,
} from '../utils/format';

export interface CopyBacktestStrategyParams {
  copyMode: 'fixed_amount' | 'proportional';
  fixedMarginUsdc: string;
  proportionalRatio: string;
  maxLeverage: string;
  stopLossPct: string;
  takeProfitPct: string;
  dailyMaxLossPct: string;
  riskPreference: CopyBacktestRiskPreference;
  decisionEnabled: boolean;
}

export interface CopyBacktestBoardProps {
  koiPool: WhaleDto[];
  selectedKoi: string[];
  onSelectedKoiChange: (addresses: string[]) => void;
  initialCapitalUsdc: string;
  copyMode: 'fixed_amount' | 'proportional';
  fixedMarginUsdc: string;
  proportionalRatio: string;
  maxLeverage: string;
  stopLossPct: string;
  takeProfitPct: string;
  dailyMaxLossPct: string;
  riskPreference: CopyBacktestRiskPreference;
  /** 实盘表单当前是否使用决策模型（仅用于决定是否展示「弃用」按钮及「从上方拉取」） */
  liveDecisionEnabled: boolean;
  /** 用户点击「弃用决策模型」后把实盘表单改为盲跟；回测开关本身不联动实盘 */
  onAbandonDecisionModel: () => void;
  /** 用户点击「同步为上方实盘配置」后将回测策略与风控参数回填至实盘表单 */
  onApplyStrategyToLive: (params: CopyBacktestStrategyParams) => void;
  /** 回测结论回传给实盘表单，用于提示是否弃用决策模型 */
  onVerdictChange: (verdict: CopyBacktestVerdict | null) => void;
}

export interface CopyBacktestVerdict {
  rangeLabel: string;
  blindReturnPct: number;
  /** 未启用决策模型时为 null */
  modelReturnPct: number | null;
  returnDiffPct: number | null;
}

const RANGE_OPTIONS: Array<{ key: CopyBacktestRangePreset; label: string }> = [
  { key: '7d', label: '最近 7 天' },
  { key: '30d', label: '最近 1 个月' },
  { key: '90d', label: '最近 3 个月' },
  { key: '180d', label: '最近 6 个月' },
  { key: 'custom', label: '自定义' },
];

const INTERVAL_OPTIONS: CopyBacktestCandleInterval[] = ['15m', '1h', '4h', '1d'];
const DELAY_OPTIONS = [5, 15, 30, 60];

const ACTION_META: Record<
  CopyBacktestAction,
  { label: string; tone: 'ok' | 'err' | 'warn' | 'info' | 'muted' }
> = {
  open_long: { label: '开多', tone: 'ok' },
  open_short: { label: '开空', tone: 'err' },
  add_long: { label: '加多', tone: 'ok' },
  add_short: { label: '加空', tone: 'err' },
  reduce_long: { label: '减多', tone: 'info' },
  reduce_short: { label: '减空', tone: 'info' },
  close_long: { label: '平多', tone: 'info' },
  close_short: { label: '平空', tone: 'info' },
  stop_loss: { label: '止损', tone: 'err' },
  take_profit: { label: '止盈', tone: 'ok' },
  liquidation: { label: '强平', tone: 'err' },
  skipped: { label: '拦截/跳过', tone: 'muted' },
};

type DecisionEngine = NonNullable<CopyBacktestDecisionEffect['decisionEngine']>;

const DECISION_ENGINE_LABEL: Record<DecisionEngine, string> = {
  'gemini-decision-2': 'gemini-decision-2 模型',
  rule_engine: '规则引擎（非模型）',
  none: '未启用决策模型（盲跟）',
};

const TRACE_SOURCE_META: Record<
  CopyBacktestDecisionTrace['modelSource'],
  { button: string; tone: 'purple' | 'info' | 'err' | 'warn' | 'muted' }
> = {
  'gemini-decision-2': { button: '模型评估 · 提示词/反馈', tone: 'purple' },
  rule_engine: { button: '规则引擎（非模型）· 详情', tone: 'info' },
  model_error: { button: '模型报错跳过 · 详情', tone: 'err' },
  not_evaluated: { button: '未经模型评估 · 详情', tone: 'warn' },
  exempt_close: { button: '减/平仓豁免 · 详情', tone: 'muted' },
};

function defaultDateStr(offsetDays: number): string {
  return new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

function signedPct(v: number, suffix = '%'): string {
  return `${v >= 0 ? '+' : ''}${v.toFixed(2)}${suffix}`;
}

function CompareCard(props: {
  title: string;
  accent: string;
  returnPct: number | null;
  returnSuffix?: string;
  rows: Array<[string, ReactNode]>;
  placeholder?: string;
}) {
  const { title, accent, returnPct, returnSuffix = '%', rows, placeholder } = props;
  return (
    <div className="stat-card" style={{ borderTop: `3px solid ${accent}`, gap: 8 }}>
      <span className="stat-label" style={{ color: accent, fontWeight: 700 }}>
        {title}
      </span>
      {returnPct === null ? (
        <span className="stat-value text-muted" style={{ fontSize: 22 }}>
          未启用
        </span>
      ) : (
        <span
          className={`stat-value mono ${pnlClassName(returnPct)}`}
          style={{ fontSize: 30, lineHeight: 1.1 }}
        >
          {signedPct(returnPct, returnSuffix)}
        </span>
      )}
      {placeholder ? (
        <span className="stat-meta">{placeholder}</span>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '3px 12px', fontSize: 12 }}>
          {rows.map(([label, value]) => (
            <Fragment key={label}>
              <span className="text-muted">{label}</span>
              <span className="mono" style={{ textAlign: 'right' }}>
                {value}
              </span>
            </Fragment>
          ))}
        </div>
      )}
    </div>
  );
}

function buildMarker(op: CopyBacktestOperation): SeriesMarker<UTCTimestamp> {
  const time = op.candleTimeSec as UTCTimestamp;
  const pct = op.allocatedRatio < 1 ? `${Math.round(op.allocatedRatio * 100)}%` : '';
  if (op.action === 'open_long' || op.action === 'add_long') {
    return {
      time,
      position: 'belowBar',
      color: '#10b981',
      shape: 'arrowUp',
      text: `${op.action === 'open_long' ? '开多' : '加多'}${pct ? ` ${pct}` : ''}`,
    };
  }
  if (op.action === 'open_short' || op.action === 'add_short') {
    return {
      time,
      position: 'aboveBar',
      color: '#ef4444',
      shape: 'arrowDown',
      text: `${op.action === 'open_short' ? '开空' : '加空'}${pct ? ` ${pct}` : ''}`,
    };
  }
  const pnlText =
    op.realizedPnlUsdc !== null
      ? ` ${op.realizedPnlUsdc >= 0 ? '+' : ''}${op.realizedPnlUsdc.toFixed(1)}`
      : '';
  const isPositive = (op.realizedPnlUsdc ?? 0) >= 0;
  if (op.action === 'stop_loss' || op.action === 'liquidation') {
    return {
      time,
      position: op.side === 'long' ? 'belowBar' : 'aboveBar',
      color: '#f97316',
      shape: 'square',
      text: `${op.action === 'stop_loss' ? '止损' : '强平'}${pnlText}`,
    };
  }
  if (op.action === 'take_profit') {
    return {
      time,
      position: op.side === 'long' ? 'aboveBar' : 'belowBar',
      color: '#22c55e',
      shape: 'circle',
      text: `止盈${pnlText}`,
    };
  }
  return {
    time,
    position: op.side === 'long' ? 'aboveBar' : 'belowBar',
    color: isPositive ? '#38bdf8' : '#f59e0b',
    shape: 'circle',
    text: `${ACTION_META[op.action].label}${pnlText}`,
  };
}

export function CopyBacktestBoard(props: CopyBacktestBoardProps) {
  const {
    koiPool,
    selectedKoi,
    onSelectedKoiChange,
    initialCapitalUsdc,
    copyMode,
    fixedMarginUsdc,
    proportionalRatio,
    maxLeverage,
    stopLossPct,
    takeProfitPct,
    dailyMaxLossPct,
    riskPreference,
    liveDecisionEnabled,
    onAbandonDecisionModel,
    onApplyStrategyToLive,
    onVerdictChange,
  } = props;

  const [rangePreset, setRangePreset] = useState<CopyBacktestRangePreset>('30d');
  const [customStart, setCustomStart] = useState<string>(() => defaultDateStr(-30));
  const [customEnd, setCustomEnd] = useState<string>(() => defaultDateStr(0));
  const [delaySec, setDelaySec] = useState<number>(15);
  const [candleInterval, setCandleInterval] = useState<CopyBacktestCandleInterval | undefined>(
    undefined,
  );
  const [simCapital, setSimCapital] = useState<string>(() =>
    Number(initialCapitalUsdc) >= 10 ? initialCapitalUsdc : '100',
  );
  // 独立的回测策略与风控参数（默认从上方实盘表单取初值，调试不影响实盘配置）
  const [simCopyMode, setSimCopyMode] = useState<'fixed_amount' | 'proportional'>(copyMode);
  const [simFixedMargin, setSimFixedMargin] = useState<string>(fixedMarginUsdc);
  const [simProportionalRatio, setSimProportionalRatio] = useState<string>(proportionalRatio);
  const [simMaxLeverage, setSimMaxLeverage] = useState<string>(maxLeverage);
  const [simStopLossPct, setSimStopLossPct] = useState<string>(stopLossPct);
  const [simTakeProfitPct, setSimTakeProfitPct] = useState<string>(takeProfitPct);
  const [simDailyMaxLossPct, setSimDailyMaxLossPct] = useState<string>(dailyMaxLossPct);
  const [simRiskPreference, setSimRiskPreference] =
    useState<CopyBacktestRiskPreference>(riskPreference);
  // 回测用的决策模型开关（独立于实盘表单，关闭 = 只跑盲跟）；开启时一律调用真实 gemini-decision-2
  const [useDecisionModel, setUseDecisionModel] = useState(true);
  const [manualAddr, setManualAddr] = useState('');

  const [result, setResult] = useState<CopyBacktestResponse | null>(null);
  const [jobStatus, setJobStatus] = useState<'idle' | 'running' | 'paused'>('idle');
  const [jobActionBusy, setJobActionBusy] = useState<'pausing' | 'resuming' | null>(null);
  const isJobActive = jobStatus !== 'idle';
  const [error, setError] = useState<string | null>(null);
  const [liveOps, setLiveOps] = useState<CopyBacktestLiveOperation[]>([]);
  const [liveProgress, setLiveProgress] = useState<CopyBacktestJobState['progress'] | null>(null);
  const [liveSummary, setLiveSummary] = useState<CopyBacktestLiveSummary | null>(null);
  const [loadingTraceOpId, setLoadingTraceOpId] = useState<number | null>(null);
  const activeJobRef = useRef<{ jobId: string | null; token: number }>({ jobId: null, token: 0 });
  const traceCacheRef = useRef<Map<string, CopyBacktestDecisionTrace>>(new Map());
  const pollWakeRef = useRef<(() => void) | null>(null);

  const [onlyCurrentCoin, setOnlyCurrentCoin] = useState(false);
  const [hideSkipped, setHideSkipped] = useState(false);
  const [focusedOpId, setFocusedOpId] = useState<number | null>(null);
  const [inspectTrace, setInspectTrace] = useState<{
    op: {
      id: number;
      coin: string;
      whaleAddress: string;
      timeMs: number;
      action: CopyBacktestAction;
      execPx: number;
    };
    trace: CopyBacktestDecisionTrace;
  } | null>(null);
  const [hoverCandle, setHoverCandle] = useState<CopyBacktestCandle | null>(null);
  const [hoverEquity, setHoverEquity] = useState<{
    time: number;
    equityUsdc: number;
    cumPnlUsdc: number;
    baselineEquity?: number;
  } | null>(null);

  const candleContainerRef = useRef<HTMLDivElement | null>(null);
  const equityContainerRef = useRef<HTMLDivElement | null>(null);
  const candleChartRef = useRef<IChartApi | null>(null);
  const pendingFocusSecRef = useRef<number | null>(null);

  const pullFromLiveConfig = useCallback(() => {
    const cap = Number(initialCapitalUsdc);
    if (Number.isFinite(cap) && cap >= 10) setSimCapital(initialCapitalUsdc);
    setSimCopyMode(copyMode);
    setSimFixedMargin(fixedMarginUsdc);
    setSimProportionalRatio(proportionalRatio);
    setSimMaxLeverage(maxLeverage);
    setSimStopLossPct(stopLossPct);
    setSimTakeProfitPct(takeProfitPct);
    setSimDailyMaxLossPct(dailyMaxLossPct);
    setSimRiskPreference(riskPreference);
    setUseDecisionModel(liveDecisionEnabled);
  }, [
    initialCapitalUsdc,
    copyMode,
    fixedMarginUsdc,
    proportionalRatio,
    maxLeverage,
    stopLossPct,
    takeProfitPct,
    dailyMaxLossPct,
    riskPreference,
    liveDecisionEnabled,
  ]);

  const applyToLiveConfig = useCallback(() => {
    onApplyStrategyToLive({
      copyMode: simCopyMode,
      fixedMarginUsdc: simFixedMargin,
      proportionalRatio: simProportionalRatio,
      maxLeverage: simMaxLeverage,
      stopLossPct: simStopLossPct,
      takeProfitPct: simTakeProfitPct,
      dailyMaxLossPct: simDailyMaxLossPct,
      riskPreference: simRiskPreference,
      decisionEnabled: useDecisionModel,
    });
    document.getElementById('quick-copy-card')?.scrollIntoView({ behavior: 'smooth' });
  }, [
    onApplyStrategyToLive,
    simCopyMode,
    simFixedMargin,
    simProportionalRatio,
    simMaxLeverage,
    simStopLossPct,
    simTakeProfitPct,
    simDailyMaxLossPct,
    simRiskPreference,
    useDecisionModel,
  ]);

  // 选择器只列活跃锦鲤；koiPool 含休眠账号，用于标记已选中的休眠锦鲤
  const sortedKoi = useMemo(
    () => sortKoiByQuality(koiPool.filter((k) => k.isActive !== false)),
    [koiPool],
  );
  const dormantKoiMap = useMemo(
    () =>
      new Map(
        koiPool
          .filter((k) => k.isActive === false)
          .map((k) => [k.address.toLowerCase(), k.inactiveReason ?? '长期未交易']),
      ),
    [koiPool],
  );

  const runBacktest = useCallback(
    async (overrides?: {
      whaleAddresses?: string[];
      rangePreset?: CopyBacktestRangePreset;
      coin?: string;
      candleInterval?: CopyBacktestCandleInterval;
    }) => {
      const targetList = Array.from(
        new Set(
          (overrides?.whaleAddresses ?? selectedKoi)
            .map((a) => a.trim().toLowerCase())
            .filter((a) => /^0x[a-f0-9]{40}$/.test(a)),
        ),
      );
      if (targetList.length === 0) {
        setError('请至少选择 1 位锦鲤后再运行多锦鲤组合历史回测');
        return;
      }
      if (overrides?.whaleAddresses) {
        setFocusedOpId(null);
      }

      const activeRange = overrides?.rangePreset ?? rangePreset;
      const capNum = Math.max(10, Number(simCapital) || Number(initialCapitalUsdc) || 100);
      const startMs =
        activeRange === 'custom' ? new Date(`${customStart}T00:00:00Z`).getTime() : undefined;
      const endMs =
        activeRange === 'custom' ? new Date(`${customEnd}T23:59:59Z`).getTime() : undefined;

      setJobStatus('running');
      setJobActionBusy(null);
      setError(null);
      setLiveOps([]);
      setLiveProgress(null);
      setLiveSummary(null);
      traceCacheRef.current.clear();
      const token = activeJobRef.current.token + 1;
      activeJobRef.current = { jobId: null, token };
      const isStale = () => activeJobRef.current.token !== token;
      const sleepOrWake = (ms: number) =>
        new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            if (pollWakeRef.current === wake) pollWakeRef.current = null;
            resolve();
          }, ms);
          const wake = () => {
            clearTimeout(timer);
            if (pollWakeRef.current === wake) pollWakeRef.current = null;
            resolve();
          };
          pollWakeRef.current = wake;
        });
      try {
        const { jobId } = await researchApi.startCopyBacktestJob({
          whaleAddresses: targetList,
          rangePreset: activeRange,
          startTimeMs: startMs,
          endTimeMs: endMs,
          initialCapitalUsdc: capNum,
          copyMode: simCopyMode,
          fixedMarginUsdc: Math.max(1, Number(simFixedMargin) || 20),
          proportionalRatio: Number(simProportionalRatio) || 1,
          maxLeverage: Math.min(50, Math.max(1, Math.round(Number(simMaxLeverage) || 5))),
          stopLossPct: Math.min(0.9, Math.max(0.005, (Number(simStopLossPct) || 8) / 100)),
          takeProfitPct: simTakeProfitPct.trim()
            ? Math.min(5, Math.max(0.005, Number(simTakeProfitPct) / 100))
            : null,
          dailyMaxLossPct: Math.min(1, Math.max(0.01, (Number(simDailyMaxLossPct) || 10) / 100)),
          delaySec,
          riskPreference: simRiskPreference,
          useDecisionModel,
          useRealGemini: useDecisionModel,
          useLocalClickHouse: true,
          decisionVersion: 'v2',
          coin: overrides?.coin,
          candleInterval: overrides?.candleInterval ?? candleInterval,
        });
        if (isStale()) return;
        activeJobRef.current.jobId = jobId;

        let sinceOp = 0;
        // 轮询任务进度、实时对比汇总与增量交易记录，直到完成 / 失败 / 取消
        while (!isStale()) {
          const job = await researchApi.getCopyBacktestJob(jobId, sinceOp);
          if (isStale()) return;
          setLiveProgress(job.progress);
          if (job.liveSummary) setLiveSummary(job.liveSummary);
          if (job.operations.length > 0) {
            sinceOp = job.operationsTotal;
            setLiveOps((prev) => [...prev, ...job.operations]);
          }
          if (job.status === 'paused') {
            setJobStatus('paused');
          } else if (job.status === 'running') {
            setJobStatus('running');
          }
          if (job.status === 'completed' && job.result) {
            const res = job.result;
            setResult(res);
            setHoverCandle(res.candles[res.candles.length - 1] ?? null);
            const lastEq = res.equityCurve[res.equityCurve.length - 1] ?? null;
            const lastBase = res.baselineEquityCurve[res.baselineEquityCurve.length - 1] ?? null;
            setHoverEquity(lastEq ? { ...lastEq, baselineEquity: lastBase?.equityUsdc } : null);
            break;
          }
          if (job.status === 'failed') {
            setError(job.error ?? '多锦鲤组合回测失败');
            break;
          }
          if (job.status === 'cancelled') {
            setError('回测已取消');
            break;
          }
          await sleepOrWake(job.status === 'paused' ? 2_500 : 1_000);
        }
      } catch (err) {
        if (isStale()) return;
        if (err instanceof ServiceApiError && err.status === 404) {
          setError(
            '后端 ai-research-service 尚未加载最新回测任务接口（HTTP 404），请在运行 yarn dev:all 的终端按 Ctrl+C 重新启动 yarn dev:all 后重试。',
          );
        } else {
          setError(err instanceof Error ? err.message : '多锦鲤组合回测失败');
        }
      } finally {
        if (!isStale()) {
          pollWakeRef.current = null;
          activeJobRef.current.jobId = null;
          setJobStatus('idle');
          setJobActionBusy(null);
        }
      }
    },
    [
      selectedKoi,
      rangePreset,
      simCapital,
      initialCapitalUsdc,
      customStart,
      customEnd,
      simCopyMode,
      simFixedMargin,
      simProportionalRatio,
      simMaxLeverage,
      simStopLossPct,
      simTakeProfitPct,
      simDailyMaxLossPct,
      delaySec,
      simRiskPreference,
      useDecisionModel,
      candleInterval,
    ],
  );

  const pauseBacktest = useCallback(async () => {
    const jobId = activeJobRef.current.jobId;
    if (!jobId || jobActionBusy) return;
    setJobActionBusy('pausing');
    try {
      const res = await researchApi.pauseCopyBacktestJob(jobId);
      if (res.paused || res.status === 'paused') {
        setJobStatus('paused');
        pollWakeRef.current?.();
      }
    } catch (err) {
      setError(
        err instanceof ServiceApiError && err.status === 404
          ? '后端尚未加载暂停回测接口（HTTP 404），请重启 yarn dev:all 后重试。'
          : err instanceof Error
            ? err.message
            : '暂停回测失败',
      );
    } finally {
      setJobActionBusy(null);
    }
  }, [jobActionBusy]);

  const resumeBacktest = useCallback(async () => {
    const jobId = activeJobRef.current.jobId;
    if (!jobId || jobActionBusy) return;
    setJobActionBusy('resuming');
    try {
      const res = await researchApi.resumeCopyBacktestJob(jobId);
      if (res.resumed || res.status === 'running') {
        setJobStatus('running');
        pollWakeRef.current?.();
      }
    } catch (err) {
      setError(
        err instanceof ServiceApiError && err.status === 404
          ? '后端尚未加载恢复回测接口（HTTP 404），请重启 yarn dev:all 后重试。'
          : err instanceof Error
            ? err.message
            : '继续回测失败',
      );
    } finally {
      setJobActionBusy(null);
    }
  }, [jobActionBusy]);

  const cancelBacktest = useCallback(() => {
    const { jobId, token } = activeJobRef.current;
    activeJobRef.current = { jobId: null, token: token + 1 };
    pollWakeRef.current?.();
    pollWakeRef.current = null;
    setJobStatus('idle');
    setJobActionBusy(null);
    setError('回测已取消');
    if (jobId) void researchApi.cancelCopyBacktestJob(jobId).catch(() => undefined);
  }, []);

  const handleInspectLiveOp = useCallback(async (op: CopyBacktestLiveOperation) => {
    const jobId = activeJobRef.current.jobId;
    if (!jobId) {
      setError('当前回测任务已结束，无法拉取该笔实时详情');
      return;
    }
    const cacheKey = `${jobId}:${op.id}`;
    const cached = traceCacheRef.current.get(cacheKey);
    if (cached) {
      setInspectTrace({ op, trace: cached });
      return;
    }
    setLoadingTraceOpId(op.id);
    try {
      const { trace } = await researchApi.getCopyBacktestJobOpTrace(jobId, op.id);
      traceCacheRef.current.set(cacheKey, trace);
      setInspectTrace({ op, trace });
    } catch (err) {
      setError(
        err instanceof ServiceApiError && err.status === 404
          ? '未找到该笔决策详情，或后端尚未加载详情接口（HTTP 404），请重启 yarn dev:all 后重试。'
          : err instanceof Error
            ? err.message
            : '加载模型决策详情失败',
      );
    } finally {
      setLoadingTraceOpId(null);
    }
  }, []);

  // 组件卸载时取消仍在运行的回测任务
  useEffect(
    () => () => {
      const { jobId } = activeJobRef.current;
      activeJobRef.current = { jobId: null, token: activeJobRef.current.token + 1 };
      pollWakeRef.current?.();
      pollWakeRef.current = null;
      if (jobId) void researchApi.cancelCopyBacktestJob(jobId).catch(() => undefined);
    },
    [],
  );

  // 「盲跟 vs 带决策模型」并排对比（以后端正式字段为准，旧版后端回退到 summary/baseline 字段）
  const comparison = useMemo(() => {
    if (!result) return null;
    const de = result.decisionEffect;
    const modelOn = de.useDecisionModel;
    const blind = {
      finalEquityUsdc: de.blindFinalEquityUsdc ?? de.baselineFinalEquityUsdc,
      returnPct: de.blindReturnPct ?? de.baselineReturnPct,
      maxDrawdownPct: de.blindMaxDrawdownPct ?? de.baselineMaxDrawdownPct,
      closedTrades: de.blindClosedTrades ?? (modelOn ? null : result.summary.closedTrades),
    };
    const model = modelOn
      ? {
          finalEquityUsdc: de.modelFinalEquityUsdc ?? result.summary.finalEquityUsdc,
          returnPct: de.modelReturnPct ?? result.summary.returnPct,
          maxDrawdownPct: de.modelMaxDrawdownPct ?? result.summary.maxDrawdownPct,
          closedTrades: de.modelClosedTrades ?? result.summary.closedTrades,
          skippedSignals: de.skippedByModelSignals,
          reducedSignals: de.reducedSignals,
        }
      : null;
    const returnDiffPct = model
      ? (de.returnDiffPct ?? Math.round((model.returnPct - blind.returnPct) * 100) / 100)
      : null;
    return { blind, model, returnDiffPct, alphaPnlUsdc: model ? de.alphaPnlUsdc : null };
  }, [result]);

  const resultRangeLabel = result
    ? `${new Date(result.requestedStartMs).toISOString().slice(0, 10)} ~ ${new Date(result.requestedEndMs).toISOString().slice(0, 10)}`
    : '';

  const decisionEngine: DecisionEngine = !result
    ? 'none'
    : (result.decisionEffect.decisionEngine ??
      (!result.decisionEffect.useDecisionModel
        ? 'none'
        : result.decisionEffect.geminiRealCallCount > 0
          ? 'gemini-decision-2'
          : 'rule_engine'));

  useEffect(() => {
    onVerdictChange(
      comparison
        ? {
            rangeLabel: resultRangeLabel,
            blindReturnPct: comparison.blind.returnPct,
            modelReturnPct: comparison.model?.returnPct ?? null,
            returnDiffPct: comparison.returnDiffPct,
          }
        : null,
    );
  }, [comparison, resultRangeLabel, onVerdictChange]);

  // 只渲染后端按实际口径生成的说明；旧版引擎不提供时前端不代为做无前视声明
  const realismNotes = result?.dataCoverage.realismNotes ?? [];

  const currentCoinOps = useMemo(() => {
    if (!result) return [];
    return result.operations.filter(
      (op) => op.coin === result.selectedCoin && op.action !== 'skipped',
    );
  }, [result]);

  const opsByCandleSec = useMemo(() => {
    const map = new Map<number, CopyBacktestOperation[]>();
    for (const op of currentCoinOps) {
      const list = map.get(op.candleTimeSec) ?? [];
      list.push(op);
      map.set(op.candleTimeSec, list);
    }
    return map;
  }, [currentCoinOps]);

  const tableOps = useMemo(() => {
    if (!result) return [];
    return result.operations.filter((op) => {
      if (onlyCurrentCoin && op.coin !== result.selectedCoin) return false;
      if (hideSkipped && op.action === 'skipped') return false;
      return true;
    });
  }, [result, onlyCurrentCoin, hideSkipped]);

  // 主 K 线图
  useEffect(() => {
    const container = candleContainerRef.current;
    if (!container || !result || result.candles.length === 0) return;

    const chart = createChart(container, {
      width: container.clientWidth || 720,
      height: 360,
      layout: {
        background: { type: ColorType.Solid, color: '#0d1117' },
        textColor: '#9ca3af',
        fontSize: 11,
      },
      grid: {
        vertLines: { color: 'rgba(148, 163, 184, 0.08)' },
        horzLines: { color: 'rgba(148, 163, 184, 0.08)' },
      },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: 'rgba(148, 163, 184, 0.16)' },
      timeScale: {
        borderColor: 'rgba(148, 163, 184, 0.16)',
        timeVisible: true,
        secondsVisible: false,
      },
    });
    candleChartRef.current = chart;

    const candleSeries = chart.addSeries(CandlestickSeries, {
      upColor: '#10b981',
      downColor: '#ef4444',
      borderVisible: false,
      wickUpColor: '#10b981',
      wickDownColor: '#ef4444',
    });

    const volumeSeries = chart.addSeries(HistogramSeries, {
      priceFormat: { type: 'volume' },
      priceScaleId: '',
    });
    volumeSeries.priceScale().applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });

    candleSeries.setData(
      result.candles.map((c) => ({
        time: c.time as UTCTimestamp,
        open: c.open,
        high: c.high,
        low: c.low,
        close: c.close,
      })),
    );
    volumeSeries.setData(
      result.candles.map((c) => ({
        time: c.time as UTCTimestamp,
        value: c.volume,
        color: c.close >= c.open ? 'rgba(16, 185, 129, 0.25)' : 'rgba(239, 68, 68, 0.25)',
      })),
    );

    const markers = currentCoinOps
      .map(buildMarker)
      .sort((a, b) => Number(a.time) - Number(b.time));
    const markerPlugin = createSeriesMarkers(candleSeries, markers);

    const candleByTime = new Map(result.candles.map((c) => [c.time, c]));
    chart.subscribeCrosshairMove((param) => {
      if (!param.time) return;
      const found = candleByTime.get(Number(param.time));
      if (found) setHoverCandle(found);
    });

    if (pendingFocusSecRef.current !== null) {
      const targetSec = pendingFocusSecRef.current;
      pendingFocusSecRef.current = null;
      const idx = result.candles.findIndex((c) => c.time >= targetSec);
      if (idx >= 0) {
        chart.timeScale().setVisibleLogicalRange({
          from: Math.max(0, idx - 30),
          to: Math.min(result.candles.length - 1, idx + 30),
        });
      } else {
        chart.timeScale().fitContent();
      }
    } else {
      chart.timeScale().fitContent();
    }

    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (width && width > 0) chart.applyOptions({ width: Math.floor(width) });
    });
    observer.observe(container);

    return () => {
      markerPlugin.detach();
      observer.disconnect();
      chart.remove();
      candleChartRef.current = null;
    };
  }, [result, currentCoinOps]);

  // 副图：决策模型净值曲线（实线） vs 无模型盲跟基线（虚线）
  useEffect(() => {
    const container = equityContainerRef.current;
    if (!container || !result || result.equityCurve.length === 0) return;

    const chart = createChart(container, {
      width: container.clientWidth || 720,
      height: 185,
      layout: {
        background: { type: ColorType.Solid, color: '#0d1117' },
        textColor: '#9ca3af',
        fontSize: 11,
      },
      grid: {
        vertLines: { color: 'rgba(148, 163, 184, 0.08)' },
        horzLines: { color: 'rgba(148, 163, 184, 0.08)' },
      },
      crosshair: { mode: CrosshairMode.Normal },
      rightPriceScale: { borderColor: 'rgba(148, 163, 184, 0.16)' },
      timeScale: {
        borderColor: 'rgba(148, 163, 184, 0.16)',
        timeVisible: true,
        secondsVisible: false,
      },
    });

    const baselineSeries = chart.addSeries(BaselineSeries, {
      baseValue: { type: 'price', price: result.summary.initialCapitalUsdc },
      topLineColor: '#10b981',
      topFillColor1: 'rgba(16, 185, 129, 0.28)',
      topFillColor2: 'rgba(16, 185, 129, 0.02)',
      bottomLineColor: '#ef4444',
      bottomFillColor1: 'rgba(239, 68, 68, 0.04)',
      bottomFillColor2: 'rgba(239, 68, 68, 0.28)',
      lineWidth: 2,
    });
    baselineSeries.setData(
      result.equityCurve.map((pt) => ({
        time: pt.time as UTCTimestamp,
        value: pt.equityUsdc,
      })),
    );

    if (result.decisionEffect.useDecisionModel && result.baselineEquityCurve.length > 0) {
      const blindLine = chart.addSeries(LineSeries, {
        color: '#94a3b8',
        lineWidth: 1,
        lineStyle: LineStyle.Dashed,
      });
      blindLine.setData(
        result.baselineEquityCurve.map((pt) => ({
          time: pt.time as UTCTimestamp,
          value: pt.equityUsdc,
        })),
      );
    }

    chart.timeScale().fitContent();

    const eqByTime = new Map(result.equityCurve.map((pt) => [pt.time, pt]));
    const baseByTime = new Map(result.baselineEquityCurve.map((pt) => [pt.time, pt]));
    chart.subscribeCrosshairMove((param) => {
      if (!param.time) return;
      const t = Number(param.time);
      const found = eqByTime.get(t);
      if (found) {
        setHoverEquity({
          ...found,
          baselineEquity: baseByTime.get(t)?.equityUsdc,
        });
      }
    });

    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width;
      if (width && width > 0) chart.applyOptions({ width: Math.floor(width) });
    });
    observer.observe(container);

    return () => {
      observer.disconnect();
      chart.remove();
    };
  }, [result]);

  const handleFocusOperation = (op: CopyBacktestOperation) => {
    setFocusedOpId(op.id);
    if (!result) return;
    if (op.coin !== result.selectedCoin) {
      pendingFocusSecRef.current = op.candleTimeSec;
      void runBacktest({ coin: op.coin });
      return;
    }
    const idx = result.candles.findIndex((c) => c.time >= op.candleTimeSec);
    if (idx >= 0 && candleChartRef.current) {
      candleChartRef.current.timeScale().setVisibleLogicalRange({
        from: Math.max(0, idx - 30),
        to: Math.min(result.candles.length - 1, idx + 30),
      });
      setHoverCandle(result.candles[idx] ?? null);
    }
  };

  const addKoiToPortfolio = (addr: string) => {
    const clean = addr.trim().toLowerCase();
    if (!/^0x[a-f0-9]{40}$/.test(clean)) return;
    if (selectedKoi.map((a) => a.toLowerCase()).includes(clean) || selectedKoi.length >= 8) return;
    onSelectedKoiChange([...selectedKoi, clean]);
  };

  const removeKoiFromPortfolio = (addr: string) => {
    const clean = addr.toLowerCase();
    onSelectedKoiChange(selectedKoi.filter((a) => a.toLowerCase() !== clean));
  };

  const hoverOps = hoverCandle ? (opsByCandleSec.get(hoverCandle.time) ?? []) : [];

  return (
    <section className="card" id="copy-backtest-board">
      <div className="card-header">
        <div>
          <h2 className="card-title">多锦鲤组合历史回测 · 快速决策模型效果看板</h2>
          <p className="card-subtitle">
            从锦鲤池选择多位锦鲤，对比「快速决策模型动态分配仓位」与「无模型盲跟」的真实历史收益、回撤与每笔提示词/模型反馈。
          </p>
        </div>
        <div className="row-gap" style={{ flexWrap: 'wrap' }}>
          {result && !isJobActive && (
            <button
              type="button"
              className="btn"
              onClick={() => {
                document.getElementById('quick-copy-card')?.scrollIntoView({ behavior: 'smooth' });
              }}
            >
              用此组合去跟单 ↑
            </button>
          )}
          {jobStatus === 'idle' && (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void runBacktest()}
            >
              {result
                ? `重新运行组合回测 (${selectedKoi.length} 位锦鲤)`
                : `开始组合回测 (${selectedKoi.length} 位锦鲤)`}
            </button>
          )}
          {jobStatus === 'running' && (
            <>
              <button type="button" className="btn btn-primary" disabled>
                回测进行中…
              </button>
              <button
                type="button"
                className="btn"
                disabled={jobActionBusy !== null}
                onClick={() => void pauseBacktest()}
              >
                {jobActionBusy === 'pausing' ? '暂停中…' : '暂停回测'}
              </button>
              <button type="button" className="btn" onClick={cancelBacktest}>
                取消回测
              </button>
            </>
          )}
          {jobStatus === 'paused' && (
            <>
              <button
                type="button"
                className="btn btn-primary"
                disabled={jobActionBusy !== null}
                onClick={() => void resumeBacktest()}
              >
                {jobActionBusy === 'resuming' ? '恢复中…' : '继续回测'}
              </button>
              <button type="button" className="btn" onClick={cancelBacktest}>
                取消回测
              </button>
            </>
          )}
        </div>
      </div>

      {/* 回测锦鲤组合选择区 */}
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          padding: '10px 12px',
          borderRadius: 'var(--radius-md)',
          border: '1px solid var(--border-subtle)',
          background: 'var(--bg-input)',
        }}
      >
        <div className="row-gap" style={{ flexWrap: 'wrap' }}>
          <span className="bt-label">已选回测锦鲤（{selectedKoi.length} / 8）</span>
          {selectedKoi.length === 0 ? (
            <span className="text-muted" style={{ fontSize: 12 }}>
              暂未选择，请在右侧添加或到「3. 锦鲤」页勾选
            </span>
          ) : (
            selectedKoi.map((addr) => (
              <span
                key={addr}
                className="bt-coin-tab active"
                style={{ cursor: 'default' }}
              >
                <span className="mono">{shortenAddress(addr)}</span>
                {dormantKoiMap.has(addr.toLowerCase()) && (
                  <span
                    title={dormantKoiMap.get(addr.toLowerCase())}
                    style={{ fontSize: 10, color: '#fbbf24' }}
                  >
                    休眠（{dormantKoiMap.get(addr.toLowerCase())}）
                  </span>
                )}
                <button
                  type="button"
                  disabled={isJobActive}
                  aria-label={`移除锦鲤 ${shortenAddress(addr)}`}
                  style={{
                    background: 'none',
                    border: 'none',
                    color: '#94a3b8',
                    cursor: isJobActive ? 'not-allowed' : 'pointer',
                    padding: 0,
                    fontSize: 13,
                  }}
                  onClick={() => removeKoiFromPortfolio(addr)}
                >
                  ×
                </button>
              </span>
            ))
          )}
        </div>

        <div className="row-gap" style={{ flexWrap: 'wrap' }}>
          <select
            id="bt-koi-add-select"
            className="select"
            style={{ width: 290 }}
            value=""
            disabled={isJobActive}
            onChange={(e) => {
              if (e.target.value) addKoiToPortfolio(e.target.value);
            }}
          >
            <option value="">+ 从锦鲤池添加进回测组合...</option>
            {sortedKoi.map((k) => (
              <option key={k.address} value={k.address}>
                [{k.tier}] {shortenAddress(k.address)} ({formatWhaleMetricsBrief(k)})
              </option>
            ))}
          </select>
          <input
            id="bt-koi-add-input"
            className="input mono"
            style={{ width: 240 }}
            value={manualAddr}
            disabled={isJobActive}
            onChange={(e) => setManualAddr(e.target.value)}
            placeholder="或粘贴 0x 地址添加"
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                addKoiToPortfolio(manualAddr);
                setManualAddr('');
              }
            }}
          />
          <button
            type="button"
            className="btn btn-sm"
            disabled={isJobActive}
            onClick={() => {
              addKoiToPortfolio(manualAddr);
              setManualAddr('');
            }}
          >
            + 添加
          </button>
        </div>

        <div className="row-gap" style={{ flexWrap: 'wrap', gap: 16 }}>
          <label className="checkbox-row" style={{ fontWeight: 600, color: 'var(--text-primary)' }}>
            <input
              type="checkbox"
              checked={useDecisionModel}
              disabled={isJobActive}
              onChange={(e) => setUseDecisionModel(e.target.checked)}
            />
            启用快速决策模型（关闭 = 只跑无模型盲跟；仅影响回测，不改实盘设置）
          </label>
          <span className="text-muted" style={{ fontSize: 11.5 }}>
            {!useDecisionModel
              ? '当前仅回测盲跟：完全照搬锦鲤开仓，不经任何模型裁决。'
              : '每个开仓/加仓信号都调用真实 gemini-decision-2，与实盘同一套 Skill、组合状态逐笔传递；相同提示词走本地缓存，模型报错按你的限制保守跳过。'}
          </span>
        </div>
      </div>

      {/* 时间阶段与参数工具栏 */}
      <div className="backtest-toolbar">
        <div className="bt-group">
          <span className="bt-label">历史阶段</span>
          <div className="bt-pills">
            {RANGE_OPTIONS.map((opt) => (
              <button
                key={opt.key}
                type="button"
                className={`bt-pill ${rangePreset === opt.key ? 'active' : ''}`}
                disabled={isJobActive}
                onClick={() => {
                  setRangePreset(opt.key);
                  setCandleInterval(undefined);
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>

        {rangePreset === 'custom' && (
          <div className="bt-group">
            <input
              type="date"
              className="input mono"
              style={{ width: 140 }}
              value={customStart}
              disabled={isJobActive}
              onChange={(e) => setCustomStart(e.target.value)}
            />
            <span className="text-muted">至</span>
            <input
              type="date"
              className="input mono"
              style={{ width: 140 }}
              value={customEnd}
              disabled={isJobActive}
              onChange={(e) => setCustomEnd(e.target.value)}
            />
          </div>
        )}

        <div className="bt-group">
          <label className="bt-label" htmlFor="bt-capital">
            模拟本金
          </label>
          <input
            id="bt-capital"
            className="input mono"
            style={{ width: 90 }}
            value={simCapital}
            disabled={isJobActive}
            onChange={(e) => setSimCapital(e.target.value)}
          />
        </div>

        <div className="bt-group">
          <label className="bt-label" htmlFor="bt-delay">
            跟单延迟
          </label>
          <select
            id="bt-delay"
            className="select"
            style={{ width: 84 }}
            value={delaySec}
            disabled={isJobActive}
            onChange={(e) => setDelaySec(Number(e.target.value))}
          >
            {DELAY_OPTIONS.map((sec) => (
              <option key={sec} value={sec}>
                {sec}s
              </option>
            ))}
          </select>
        </div>

        <div className="bt-group">
          <span className="bt-label">K 线周期</span>
          <div className="bt-pills">
            {INTERVAL_OPTIONS.map((iv) => {
              const active = (candleInterval ?? result?.candleInterval) === iv;
              return (
                <button
                  key={iv}
                  type="button"
                  className={`bt-pill ${active ? 'active' : ''}`}
                  disabled={isJobActive}
                  onClick={() => {
                    setCandleInterval(iv);
                  }}
                >
                  {iv}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* 回测独立策略与风控参数区 */}
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
          padding: '10px 12px',
          borderRadius: 'var(--radius-md)',
          border: '1px solid var(--border-subtle)',
          background: 'var(--bg-input)',
        }}
      >
        <div className="row-between" style={{ gap: 8, flexWrap: 'wrap' }}>
          <div className="row-gap" style={{ flexWrap: 'wrap' }}>
            <span className="bt-label" style={{ fontWeight: 700, color: 'var(--text-primary)' }}>
              回测策略与风控参数
            </span>
            <span className="text-muted" style={{ fontSize: 11.5 }}>
              独立调试，不影响上方实盘配置
            </span>
          </div>
          <div className="row-gap" style={{ flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-sm"
              disabled={isJobActive}
              onClick={pullFromLiveConfig}
            >
              从上方拉取 ↓
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={isJobActive}
              title="同步策略与风控参数到上方实盘表单，不改实盘投入资金"
              onClick={applyToLiveConfig}
            >
              同步为上方实盘配置 ↑
            </button>
          </div>
        </div>

        <div className="form-grid">
          <div className="field">
            <label className="field-label" htmlFor="bt-fixed-margin">
              {simCopyMode === 'proportional' ? '基准保证金 (USDC)' : '单笔开仓保证金 (USDC)'}
            </label>
            <input
              id="bt-fixed-margin"
              className="input mono"
              value={simFixedMargin}
              disabled={isJobActive}
              onChange={(e) => setSimFixedMargin(e.target.value)}
            />
            {simCopyMode === 'proportional' && (
              <span className="text-muted" style={{ fontSize: 11 }}>
                历史无锦鲤权益快照，按 基准 × 比例系数 近似
              </span>
            )}
          </div>

          <div className="field">
            <label className="field-label" htmlFor="bt-max-leverage">
              最大杠杆倍数 (1–50x)
            </label>
            <input
              id="bt-max-leverage"
              type="number"
              min={1}
              max={50}
              className="input mono"
              value={simMaxLeverage}
              disabled={isJobActive}
              onChange={(e) => setSimMaxLeverage(e.target.value)}
            />
          </div>

          <div className="field">
            <label className="field-label" htmlFor="bt-stop-loss">
              自动触发止损 (%)
            </label>
            <input
              id="bt-stop-loss"
              type="number"
              step="0.5"
              min={0.5}
              max={90}
              className="input mono"
              value={simStopLossPct}
              disabled={isJobActive}
              onChange={(e) => setSimStopLossPct(e.target.value)}
            />
          </div>

          <div className="field">
            <label className="field-label" htmlFor="bt-take-profit">
              止盈比例 (%，可留空)
            </label>
            <input
              id="bt-take-profit"
              type="number"
              step="0.5"
              className="input mono"
              value={simTakeProfitPct}
              disabled={isJobActive}
              onChange={(e) => setSimTakeProfitPct(e.target.value)}
              placeholder="可选"
            />
          </div>

          <div className="field">
            <label className="field-label" htmlFor="bt-daily-loss">
              单日熔断上限 (%)
            </label>
            <input
              id="bt-daily-loss"
              type="number"
              step="1"
              min={1}
              max={100}
              className="input mono"
              value={simDailyMaxLossPct}
              disabled={isJobActive}
              onChange={(e) => setSimDailyMaxLossPct(e.target.value)}
            />
          </div>

          <div className="field">
            <label className="field-label" htmlFor="bt-risk-pref">
              决策风险偏好
            </label>
            <select
              id="bt-risk-pref"
              className="select"
              value={simRiskPreference}
              disabled={isJobActive}
              onChange={(e) =>
                setSimRiskPreference(e.target.value as CopyBacktestRiskPreference)
              }
            >
              <option value="conservative">保守 (conservative)</option>
              <option value="balanced">均衡 (balanced)</option>
              <option value="aggressive">激进 (aggressive)</option>
            </select>
          </div>

          <div className="field">
            <label className="field-label" htmlFor="bt-copy-mode">
              仓位模式
            </label>
            <select
              id="bt-copy-mode"
              className="select"
              value={simCopyMode}
              disabled={isJobActive}
              onChange={(e) =>
                setSimCopyMode(e.target.value as 'fixed_amount' | 'proportional')
              }
            >
              <option value="fixed_amount">固定保证金 (fixed_amount)</option>
              <option value="proportional">按比例跟随 (proportional)</option>
            </select>
          </div>

          {simCopyMode === 'proportional' && (
            <div className="field">
              <label className="field-label" htmlFor="bt-prop-ratio">
                按比例系数 (0.1 ~ 10)
              </label>
              <input
                id="bt-prop-ratio"
                className="input mono"
                value={simProportionalRatio}
                disabled={isJobActive}
                onChange={(e) => setSimProportionalRatio(e.target.value)}
              />
            </div>
          )}
        </div>
      </div>

      {error && (
        <div className="alert alert-err" role="alert">
          <span>{error}</span>
          <button type="button" className="btn btn-sm" onClick={() => setError(null)}>
            关闭
          </button>
        </div>
      )}

      {isJobActive && (
        <LiveBacktestPanel
          status={jobStatus === 'paused' ? 'paused' : 'running'}
          progress={liveProgress}
          liveSummary={liveSummary}
          operations={liveOps}
          useDecisionModel={useDecisionModel}
          loadingTraceOpId={loadingTraceOpId}
          onInspectOp={(op) => void handleInspectLiveOp(op)}
        />
      )}

      {!result && !isJobActive && !error && (
        <div className="empty-box">
          已选 {selectedKoi.length} 位锦鲤，请确认历史阶段、模拟本金与模型开关后，点击右上角「开始组合回测」按钮启动回测。
        </div>
      )}

      {result && !isJobActive && (
        <>
          {result.dataSource && <DataSourceNotice dataSource={result.dataSource} />}
          <div className={`alert ${result.dataCoverage.hitHl10kLimit ? 'alert-warn' : 'alert-info'}`}>
            <span>
              {result.dataCoverage.note}（原始成交 {result.dataCoverage.rawFillCount} 笔 → 聚合信号{' '}
              {result.dataCoverage.aggregatedSignalCount} 次
              {result.dataCoverage.hitHl10kLimit &&
                result.dataCoverage.effectiveDays !== undefined &&
                `；有效 ${result.dataCoverage.effectiveDays.toFixed(1)} 天` +
                  `${(result.dataCoverage.truncatedHeadDays ?? 0) > 0 ? `，前缺 ${result.dataCoverage.truncatedHeadDays!.toFixed(1)} 天` : ''}` +
                  `${(result.dataCoverage.truncatedTailDays ?? 0) > 0 ? `，后缺 ${result.dataCoverage.truncatedTailDays!.toFixed(1)} 天` : ''}`}
              {(result.dataCoverage.skippedNoCandleSignals ?? 0) > 0
                ? `；缺 K 线跳过 ${result.dataCoverage.skippedNoCandleSignals} 笔`
                : ''}
              {result.dataCoverage.usedRealFundingHistory !== undefined
                ? `；${result.dataCoverage.usedRealFundingHistory ? '真实资金费' : '估算资金费'}`
                : ''}
              ）
            </span>
          </div>

          {/* 跟单总结：盲跟 vs 带决策模型 并排对比 */}
          {comparison && (
            <div
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
                padding: '12px 14px',
                borderRadius: 'var(--radius-lg)',
                border: '1px solid var(--border-strong)',
                background: 'var(--bg-elevated)',
              }}
            >
              <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
                <div className="row-gap" style={{ flexWrap: 'wrap' }}>
                  <h3 className="card-title" style={{ fontSize: 15 }}>
                    跟单总结 · 最终收益率对比（{resultRangeLabel}）
                  </h3>
                  {result.dataCoverage.inSampleOverlap === true && (
                    <StatusBadge tone="err">样本内区间（含近 30 天，收益可能偏高）</StatusBadge>
                  )}
                  {result.dataCoverage.inSampleOverlap === false && (
                    <StatusBadge tone="ok">样本外区间</StatusBadge>
                  )}
                </div>
                <span className="text-muted" style={{ fontSize: 11.5 }}>
                  初始资金 {formatNumber(result.summary.initialCapitalUsdc, 2)} USDC · 收益率 =（期末权益 −
                  初始资金）/ 初始资金
                </span>
              </div>

              {result.dataCoverage.inSampleOverlap === true && (
                <div className="alert alert-err" style={{ padding: '7px 11px', fontSize: 12 }}>
                  <span>
                    样本内选择提示：回测区间与锦鲤近 30 天打分窗口重叠，历史收益率可能明显偏高；建议点「自定义」切到 60–30 天前做样本外对照。
                  </span>
                </div>
              )}

              <div
                style={{
                  display: 'grid',
                  gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))',
                  gap: 10,
                }}
              >
                <CompareCard
                  title="无模型盲跟（完全照搬锦鲤开仓）"
                  accent="#94a3b8"
                  returnPct={comparison.blind.returnPct}
                  rows={[
                    ['期末权益', `${formatNumber(comparison.blind.finalEquityUsdc, 2)} USDC`],
                    ['最大回撤', `-${comparison.blind.maxDrawdownPct.toFixed(2)}%`],
                    [
                      '平仓笔数',
                      comparison.blind.closedTrades === null ? '-' : `${comparison.blind.closedTrades} 笔`,
                    ],
                    ['被拦截次数', '0（不拦截）'],
                  ]}
                />
                {comparison.model ? (
                  <CompareCard
                    title="带快速决策模型（动态分配仓位）"
                    accent="#38bdf8"
                    returnPct={comparison.model.returnPct}
                    rows={[
                      ['期末权益', `${formatNumber(comparison.model.finalEquityUsdc, 2)} USDC`],
                      ['最大回撤', `-${comparison.model.maxDrawdownPct.toFixed(2)}%`],
                      ['平仓笔数', `${comparison.model.closedTrades} 笔`],
                      [
                        '被拦截 / 减仓',
                        `${comparison.model.skippedSignals} 次 / ${comparison.model.reducedSignals} 次`,
                      ],
                    ]}
                  />
                ) : (
                  <CompareCard
                    title="带快速决策模型"
                    accent="#38bdf8"
                    returnPct={null}
                    rows={[]}
                    placeholder="本次回测已弃用决策模型。勾选「启用快速决策模型」后重新回测即可并排对比。"
                  />
                )}
                {comparison.model && comparison.returnDiffPct !== null ? (
                  <CompareCard
                    title="收益差 Alpha（模型 − 盲跟）"
                    accent={comparison.returnDiffPct >= 0 ? '#10b981' : '#f59e0b'}
                    returnPct={comparison.returnDiffPct}
                    returnSuffix=" 个百分点"
                    rows={[
                      [
                        '收益差金额',
                        <span className={pnlClassName(comparison.alphaPnlUsdc ?? 0)}>
                          {signedPct(comparison.alphaPnlUsdc ?? 0, ' USDC')}
                        </span>,
                      ],
                      [
                        '最大回撤变化',
                        result.decisionEffect.drawdownReductionPct >= 0
                          ? `降低 ${result.decisionEffect.drawdownReductionPct.toFixed(2)}%`
                          : `增加 ${Math.abs(result.decisionEffect.drawdownReductionPct).toFixed(2)}%`,
                      ],
                    ]}
                  />
                ) : (
                  <CompareCard
                    title="收益差 Alpha（模型 − 盲跟）"
                    accent="#687a90"
                    returnPct={null}
                    rows={[]}
                    placeholder="未启用决策模型，无法计算收益差。"
                  />
                )}
              </div>

              {comparison.model && comparison.returnDiffPct !== null ? (
                <div className={`alert ${comparison.returnDiffPct > 0 ? 'alert-info' : 'alert-warn'}`}>
                  <span>
                    {comparison.returnDiffPct > 0
                      ? `本区间带决策模型比盲跟多赚 ${comparison.returnDiffPct.toFixed(2)} 个百分点，可继续使用快速决策模型。`
                      : `本区间带决策模型未跑赢盲跟（${signedPct(comparison.returnDiffPct, ' 个百分点')}），可考虑弃用决策模型，改为盲跟。`}
                    单一区间结论仅供参考，建议切换多个历史阶段对比后再决定。
                  </span>
                  {comparison.returnDiffPct <= 0 && liveDecisionEnabled && (
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => {
                        onAbandonDecisionModel();
                        document
                          .getElementById('quick-copy-card')
                          ?.scrollIntoView({ behavior: 'smooth' });
                      }}
                    >
                      弃用决策模型（实盘改为盲跟）↑
                    </button>
                  )}
                </div>
              ) : (
                <div className="alert alert-info">
                  <span>
                    本次为盲跟回测，最终收益率 {signedPct(comparison.blind.returnPct)}。如需判断决策模型是否值得保留，请勾选「启用快速决策模型」后重新回测。
                  </span>
                </div>
              )}

              <div style={{ fontSize: 11.5, color: 'var(--text-muted)', lineHeight: 1.6 }}>
                <div style={{ fontWeight: 600, color: 'var(--text-secondary)' }}>回测真实性说明</div>
                {realismNotes.length > 0 ? (
                  <ul style={{ margin: '2px 0 0', paddingLeft: 18 }}>
                    {realismNotes.map((line) => (
                      <li key={line}>{line}</li>
                    ))}
                  </ul>
                ) : (
                  <div style={{ color: 'var(--accent-amber)' }}>
                    后端版本未提供真实性校验说明（旧版引擎，结果可能含前视偏差，仅供参考）。
                  </div>
                )}
              </div>
            </div>
          )}

          <div className="bt-summary-grid">
            <div className="stat-card">
              <span className="stat-label">
                胜率 / 综合盈亏比（{result.decisionEffect.useDecisionModel ? '带模型' : '盲跟'}）
              </span>
              <span className="stat-value mono">
                {result.summary.winRatePct.toFixed(1)}% ·{' '}
                <span
                  className={
                    result.decisionEffect.modelProfitFactor === null
                      ? ''
                      : result.decisionEffect.modelProfitFactor >= 1.5
                        ? 'text-pos'
                        : result.decisionEffect.modelProfitFactor < 1
                          ? 'text-neg'
                          : ''
                  }
                >
                  {formatProfitFactor(result.decisionEffect.modelProfitFactor)}
                </span>
              </span>
              <span className="stat-meta">
                盲跟盈亏比 {formatProfitFactor(result.decisionEffect.baselineProfitFactor)} · 共{' '}
                {result.summary.closedTrades} 笔平仓
              </span>
            </div>
            <div className="stat-card">
              <span className="stat-label">
                裁决分布 · {DECISION_ENGINE_LABEL[decisionEngine]}
              </span>
              {decisionEngine === 'none' ? (
                <>
                  <span className="stat-value mono" style={{ fontSize: 16 }}>
                    全部照搬
                  </span>
                  <span className="stat-meta">
                    {result.dataCoverage.aggregatedSignalCount} 个信号均按盲跟执行，不经任何模型
                  </span>
                </>
              ) : (
                <>
                  <span className="stat-value mono" style={{ fontSize: 16 }}>
                    跟 {result.decisionEffect.followedSignals} / 减 {result.decisionEffect.reducedSignals} / 拦{' '}
                    {result.decisionEffect.skippedByModelSignals}
                  </span>
                  <span className="stat-meta">
                    {decisionEngine === 'gemini-decision-2' ? (
                      <>
                        模型评估 {result.decisionEffect.modelEvaluatedSignals ?? result.decisionEffect.geminiRealCallCount}
                        {' · '}
                        <span
                          className={
                            (result.decisionEffect.modelErrorSkippedSignals ?? 0) > 0 ? 'text-neg' : undefined
                          }
                        >
                          模型报错跳过 {result.decisionEffect.modelErrorSkippedSignals ?? 0}
                        </span>
                        {' · '}
                        <span
                          style={
                            (result.decisionEffect.notModelEvaluatedSignals ?? 0) > 0
                              ? { color: 'var(--accent-amber)' }
                              : undefined
                          }
                        >
                          未经模型评估 {result.decisionEffect.notModelEvaluatedSignals ?? 0}
                        </span>
                      </>
                    ) : (
                      <>
                        规则引擎（非模型）裁决{' '}
                        {result.decisionEffect.ruleEngineSignals ?? result.decisionEffect.ruleFallbackCount}
                      </>
                    )}
                  </span>
                </>
              )}
            </div>
            <div className="stat-card">
              <span className="stat-label">累计手续费摩擦</span>
              <span className="stat-value mono">
                {formatNumber(result.summary.totalFeesUsdc, 2)} USDC
              </span>
              <span className="stat-meta">
                止损 {result.summary.stopLossCount} · 止盈 {result.summary.takeProfitCount}
              </span>
            </div>
          </div>

          {/* 模拟跟单操作明细表（含模型分配与提示词/反馈查看） */}
          <div className="row-between" style={{ marginTop: 4, flexWrap: 'wrap', gap: 8 }}>
            <h3 className="card-title" style={{ fontSize: 14 }}>
              模拟操作与决策审计明细（共 {tableOps.length} 条，点行定位 K 线，点按钮查提示词与反馈）
            </h3>
            <div className="row-gap">
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={onlyCurrentCoin}
                  onChange={(e) => setOnlyCurrentCoin(e.target.checked)}
                />
                仅看当前币种 ({result.selectedCoin})
              </label>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={hideSkipped}
                  onChange={(e) => setHideSkipped(e.target.checked)}
                />
                隐藏拦截/跳过 ({result.summary.skippedCount})
              </label>
            </div>
          </div>

          <div className="table-wrap" style={{ maxHeight: 380, overflowY: 'auto' }}>
            <table className="table">
              <thead>
                <tr>
                  <th>时间</th>
                  <th>来源锦鲤</th>
                  <th>币种</th>
                  <th>操作</th>
                  <th>模型仓位</th>
                  <th>锦鲤价 / 成交价</th>
                  <th>本笔盈亏</th>
                  <th>操作后权益</th>
                  <th>决策详情 / 提示词反馈</th>
                </tr>
              </thead>
              <tbody>
                {tableOps.length === 0 ? (
                  <tr>
                    <td colSpan={9} className="empty-box">
                      当前筛选条件下无操作记录
                    </td>
                  </tr>
                ) : (
                  tableOps.slice(0, 300).map((op) => {
                    const meta = ACTION_META[op.action];
                    return (
                      <tr
                        key={op.id}
                        className={focusedOpId === op.id ? 'bt-row-active' : undefined}
                        style={{ cursor: 'pointer' }}
                        onClick={() => handleFocusOperation(op)}
                      >
                        <td className="mono">{formatTime(new Date(op.timeMs).toISOString())}</td>
                        <td className="mono">{shortenAddress(op.whaleAddress)}</td>
                        <td className="mono" style={{ fontWeight: 700 }}>
                          {op.coin}
                        </td>
                        <td>
                          <StatusBadge tone={meta.tone}>{meta.label}</StatusBadge>
                        </td>
                        <td className="mono">{Math.round(op.allocatedRatio * 100)}%</td>
                        <td className="mono">
                          {formatNumber(op.whalePx, 4)} / {formatNumber(op.execPx, 4)}
                        </td>
                        <td className={`mono ${pnlClassName(op.realizedPnlUsdc ?? 0)}`}>
                          {op.realizedPnlUsdc === null
                            ? '-'
                            : `${op.realizedPnlUsdc >= 0 ? '+' : ''}${formatNumber(op.realizedPnlUsdc, 2)}`}
                        </td>
                        <td className="mono">{formatNumber(op.equityAfterUsdc, 2)}</td>
                        <td onClick={(e) => e.stopPropagation()}>
                          {op.decisionTrace ? (
                            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxWidth: 340 }}>
                              <span style={{ fontSize: 11.5, color: 'var(--text-secondary)', lineHeight: 1.4 }}>
                                {op.decisionTrace.summaryText}
                              </span>
                              <div>
                                <button
                                  type="button"
                                  className="btn btn-sm"
                                  onClick={() =>
                                    setInspectTrace({ op, trace: op.decisionTrace! })
                                  }
                                >
                                  查看详情
                                </button>
                              </div>
                            </div>
                          ) : (
                            <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                              {op.reason}
                            </span>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          {/* 各锦鲤决策分配贡献表 */}
          {result.whaleContributions.length > 0 && (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>组合锦鲤</th>
                    <th>频率 / 画像</th>
                    <th>历史胜率 / 盈亏比</th>
                    <th>总信号</th>
                    <th>全跟 / 减仓 / 模型拦截</th>
                    <th>平均分配仓位</th>
                    <th>模拟平仓胜率</th>
                    <th>模拟净盈亏</th>
                  </tr>
                </thead>
                <tbody>
                  {result.whaleContributions.map((wc) => (
                    <tr key={wc.whaleAddress}>
                      <td className="mono">{shortenAddress(wc.whaleAddress)}</td>
                      <td>
                        <span className="mono">{formatWhaleFreq(wc.tradesPerDay)}</span>{' '}
                        <StatusBadge tone="muted">{wc.freqLabel}</StatusBadge>
                      </td>
                      <td className="mono">
                        {formatPct(wc.winRate)} / {formatProfitFactor(wc.profitFactor)}
                      </td>
                      <td className="mono">{wc.totalSignals}</td>
                      <td className="mono">
                        {wc.followedCount} / {wc.reducedCount} / {wc.skippedByModelCount}
                      </td>
                      <td className="mono">{Math.round(wc.avgAllocatedRatio * 100)}%</td>
                      <td className="mono">
                        {wc.closedTrades > 0 ? `${wc.simWinRatePct.toFixed(1)}% (${wc.closedTrades})` : '-'}
                      </td>
                      <td className={`mono ${pnlClassName(wc.netPnlUsdc)}`}>
                        {wc.netPnlUsdc >= 0 ? '+' : ''}
                        {wc.netPnlUsdc.toFixed(2)} USDC
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* 币种切换标签 */}
          {result.coins.length > 0 && (
            <div className="bt-coins-bar">
              {result.coins.map((c) => (
                <button
                  key={c.coin}
                  type="button"
                  className={`bt-coin-tab ${c.coin === result.selectedCoin ? 'active' : ''}`}
                  disabled={isJobActive}
                  onClick={() => void runBacktest({ coin: c.coin })}
                >
                  <span className="mono" style={{ fontWeight: 700 }}>
                    {c.coin}
                  </span>
                  <span className={`mono ${pnlClassName(c.netPnlUsdc)}`} style={{ fontSize: 11 }}>
                    {c.netPnlUsdc >= 0 ? '+' : ''}
                    {c.netPnlUsdc.toFixed(2)}
                  </span>
                  <span className="text-muted" style={{ fontSize: 11 }}>
                    {c.closedTrades}平
                  </span>
                </button>
              ))}
            </div>
          )}

          {/* 主 K 线图 */}
          <div className="chart-panel">
            <div className="chart-legend">
              <span className="mono" style={{ fontWeight: 700, color: '#e5e7eb' }}>
                {result.selectedCoin} · {result.candleInterval}
              </span>
              {hoverCandle && (
                <>
                  <span className="mono text-muted">
                    {new Date(hoverCandle.time * 1000).toLocaleString('zh-CN', { hour12: false })}
                  </span>
                  <span className="mono">
                    开 {formatNumber(hoverCandle.open, 4)} · 高 {formatNumber(hoverCandle.high, 4)}{' '}
                    · 低 {formatNumber(hoverCandle.low, 4)} · 收{' '}
                    {formatNumber(hoverCandle.close, 4)}
                  </span>
                </>
              )}
              {hoverOps.length > 0 && (
                <span style={{ color: '#38bdf8' }}>
                  该 K 线操作：
                  {hoverOps
                    .map(
                      (o) =>
                        `${ACTION_META[o.action].label}@${formatNumber(o.execPx, 4)}(${Math.round(o.allocatedRatio * 100)}%)${
                          o.realizedPnlUsdc !== null
                            ? `[${o.realizedPnlUsdc >= 0 ? '+' : ''}${o.realizedPnlUsdc.toFixed(2)}]`
                            : ''
                        }`,
                    )
                    .join('，')}
                </span>
              )}
            </div>
            {result.candles.length === 0 ? (
              <div className="empty-box" style={{ height: 360 }}>
                未能拉取到 {result.selectedCoin} 的历史 K 线，请切换其他币种查看。
              </div>
            ) : (
              <div ref={candleContainerRef} className="chart-canvas" style={{ height: 360 }} />
            )}
          </div>

          {/* 副图：决策模型净值曲线 vs 无模型盲跟基线 */}
          <div className="chart-panel">
            <div className="chart-legend">
              <span style={{ fontWeight: 600, color: '#e5e7eb' }}>
                {result.decisionEffect.useDecisionModel
                  ? '净值对比曲线：实线=快速决策模型 · 虚线=无模型盲跟'
                  : '净值曲线：无模型盲跟（未启用决策模型）'}
              </span>
              {hoverEquity && (
                <span className="mono">
                  {new Date(hoverEquity.time * 1000).toLocaleString('zh-CN', { hour12: false })} ·
                  {result.decisionEffect.useDecisionModel ? '模型' : '盲跟'}{' '}
                  {formatNumber(hoverEquity.equityUsdc, 2)} USDC
                  {result.decisionEffect.useDecisionModel && hoverEquity.baselineEquity !== undefined
                    ? ` · 盲跟 ${formatNumber(hoverEquity.baselineEquity, 2)} USDC`
                    : ''}{' '}
                  · 累计{' '}
                  <span className={pnlClassName(hoverEquity.cumPnlUsdc)}>
                    {hoverEquity.cumPnlUsdc >= 0 ? '+' : ''}
                    {formatNumber(hoverEquity.cumPnlUsdc, 2)}
                  </span>
                </span>
              )}
            </div>
            <div ref={equityContainerRef} className="chart-canvas" style={{ height: 185 }} />
          </div>

        </>
      )}

      {/* 决策模型提示词与反馈审查弹窗 */}
      {inspectTrace && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="决策模型提示词与反馈详情"
        >
          <div className="modal-panel" style={{ maxWidth: 920, width: '92vw' }}>
            <div className="card-header">
              <div>
                <h2 className="card-title">
                  决策模型审计 · {inspectTrace.op.coin}（{shortenAddress(inspectTrace.op.whaleAddress)}）
                </h2>
                <div className="card-subtitle">
                  {inspectTrace.trace.summaryText} · 耗时 {inspectTrace.trace.latencyMs}ms
                  {Boolean(inspectTrace.trace.modelFeedback?.cacheHit) ? ' · 命中本地缓存' : ''}
                  {inspectTrace.trace.matchedSkillIds && inspectTrace.trace.matchedSkillIds.length > 0
                    ? ` · 命中 Skill：${inspectTrace.trace.matchedSkillIds.join(', ')}`
                    : ''}
                </div>
              </div>
              <StatusBadge
                tone={TRACE_SOURCE_META[inspectTrace.trace.modelSource]?.tone ?? 'info'}
              >
                {inspectTrace.trace.modelSource}
              </StatusBadge>
            </div>

            {(inspectTrace.trace.hardVetoReasons?.length ?? 0) > 0 && (
              <div className="alert alert-warn" style={{ padding: '7px 11px', fontSize: 12 }}>
                <span>硬风控否决原因：{inspectTrace.trace.hardVetoReasons!.join('；')}</span>
              </div>
            )}
            {inspectTrace.trace.errorMessage && (
              <div className="alert alert-err" style={{ padding: '7px 11px', fontSize: 12 }}>
                <span>模型异常信息：{inspectTrace.trace.errorMessage}</span>
              </div>
            )}

            <div className="grid-2" style={{ gap: 12 }}>
              <div>
                <div className="field-label" style={{ marginBottom: 6 }}>
                  模型收到的提示词（Prompt Input & 评估问题）
                </div>
                <pre
                  className="code-box"
                  style={{ maxHeight: 360, overflow: 'auto', whiteSpace: 'pre-wrap' }}
                >
                  {inspectTrace.trace.promptInput || '（无提示词记录）'}
                </pre>
              </div>
              <div>
                <div className="field-label" style={{ marginBottom: 6 }}>
                  模型反馈（概率分布、风险分、建议仓位与结构化结果）
                </div>
                <pre
                  className="code-box"
                  style={{ maxHeight: 360, overflow: 'auto', whiteSpace: 'pre-wrap' }}
                >
                  {JSON.stringify(inspectTrace.trace.modelFeedback, null, 2)}
                </pre>
              </div>
            </div>

            {inspectTrace.trace.rawResponseJson && (
              <details
                style={{
                  padding: '8px 12px',
                  border: '1px solid var(--border-subtle)',
                  borderRadius: 'var(--radius-md)',
                  background: 'var(--bg-input)',
                }}
              >
                <summary style={{ cursor: 'pointer', color: 'var(--text-secondary)', fontSize: 12 }}>
                  展开模型原始返回 JSON（rawResponseJson）
                </summary>
                <pre
                  className="code-box"
                  style={{ maxHeight: 240, overflow: 'auto', whiteSpace: 'pre-wrap', marginTop: 8 }}
                >
                  {inspectTrace.trace.rawResponseJson}
                </pre>
              </details>
            )}

            <div className="row-between">
              <span className="text-muted" style={{ fontSize: 12 }}>
                跟随概率：
                {inspectTrace.trace.followProbability !== null
                  ? `${(inspectTrace.trace.followProbability * 100).toFixed(1)}%`
                  : '-'}{' '}
                · 风险等级：L{inspectTrace.trace.riskLevel} · 市场状态：
                {inspectTrace.trace.marketRegime ?? '-'} · 分配仓位：
                {Math.round(inspectTrace.trace.allocatedRatio * 100)}%
              </span>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => setInspectTrace(null)}
              >
                关闭
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

function formatElapsed(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** 回测进行中 / 已暂停：进度条 + 实时盲跟/模型对比汇总 + 逐笔增加的交易记录（最新在最上方） */
function LiveBacktestPanel(props: {
  status: 'running' | 'paused';
  progress: CopyBacktestJobState['progress'] | null;
  liveSummary: CopyBacktestLiveSummary | null;
  operations: CopyBacktestLiveOperation[];
  useDecisionModel: boolean;
  loadingTraceOpId: number | null;
  onInspectOp: (op: CopyBacktestLiveOperation) => void;
}) {
  const { status, progress, liveSummary, operations, useDecisionModel, loadingTraceOpId, onInspectOp } = props;
  const pct =
    progress && progress.totalEvents > 0
      ? Math.min(100, (progress.processedEvents / progress.totalEvents) * 100)
      : 0;
  const lastEquity = operations.length > 0 ? operations[operations.length - 1]!.equityAfterUsdc : null;
  const realized = operations.reduce((sum, op) => sum + (op.realizedPnlUsdc ?? 0), 0);
  const newestFirst = operations.slice(-300).reverse();
  const isPaused = status === 'paused';
  const simTimeLabel =
    liveSummary?.currentTimeMs != null
      ? formatTime(new Date(liveSummary.currentTimeMs).toISOString())
      : null;

  return (
    <div
      style={{
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        padding: '12px 14px',
        borderRadius: 'var(--radius-lg)',
        border: '1px solid var(--border-strong)',
        background: 'var(--bg-elevated)',
      }}
    >
      <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
        <div className="row-gap" style={{ flexWrap: 'wrap' }}>
          <h3 className="card-title" style={{ fontSize: 15 }}>
            {isPaused ? '回测已暂停' : '回测进行中'} · {progress?.stageLabel ?? '启动任务'}
          </h3>
          <StatusBadge tone={isPaused ? 'warn' : 'info'}>
            {isPaused
              ? '已暂停（可查看阶段对比与决策详情）'
              : useDecisionModel
                ? '真实 gemini-decision-2 逐笔决策'
                : '无模型盲跟'}
          </StatusBadge>
        </div>
        <span className="mono text-muted" style={{ fontSize: 12 }}>
          已用 {formatElapsed(progress?.elapsedMs ?? 0)}
        </span>
      </div>

      <div
        style={{
          height: 8,
          borderRadius: 999,
          background: 'var(--bg-input)',
          overflow: 'hidden',
        }}
        role="progressbar"
        aria-valuenow={Math.round(pct)}
        aria-valuemin={0}
        aria-valuemax={100}
      >
        <div
          style={{
            width: `${pct}%`,
            height: '100%',
            background: isPaused ? 'var(--accent-amber, #f59e0b)' : 'var(--accent-cyan)',
            transition: 'width 400ms ease',
          }}
        />
      </div>

      <div className="row-gap mono" style={{ flexWrap: 'wrap', gap: 18, fontSize: 12.5 }}>
        <span>
          信号进度 {progress?.processedEvents ?? 0} / {progress?.totalEvents || '-'}
        </span>
        {useDecisionModel && (
          <span>
            模型调用 {progress?.modelCalls ?? 0} · 缓存命中 {progress?.cacheHits ?? 0}
          </span>
        )}
        <span>已产生交易 {operations.length} 笔</span>
        <span className={pnlClassName(realized)}>
          已实现盈亏 {realized >= 0 ? '+' : ''}
          {formatNumber(realized, 2)} USDC
        </span>
        {lastEquity !== null && <span>当前权益 {formatNumber(lastEquity, 2)} USDC</span>}
      </div>

      {/* 进行中 / 暂停中：实时盲跟 vs 决策模型汇总对比卡片 */}
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          padding: '10px 12px',
          borderRadius: 'var(--radius-md)',
          border: '1px solid var(--border-subtle)',
          background: 'var(--bg-input)',
        }}
      >
        <div className="row-between" style={{ flexWrap: 'wrap', gap: 8 }}>
          <div className="row-gap" style={{ flexWrap: 'wrap' }}>
            <span style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--text-primary)' }}>
              跟单总结 · {isPaused ? '已暂停阶段收益率对比' : '实时收益率对比'}
              {simTimeLabel ? `（截至 ${simTimeLabel}）` : ''}
            </span>
            {liveSummary && (
              liveSummary.inSampleOverlap ? (
                <StatusBadge tone="err">样本内区间</StatusBadge>
              ) : (
                <StatusBadge tone="ok">样本外区间</StatusBadge>
              )
            )}
          </div>
          {liveSummary && (
            <span className="text-muted" style={{ fontSize: 11.5 }}>
              初始资金 {formatNumber(liveSummary.initialCapitalUsdc, 2)} USDC · 含未平仓净估值与应计资金费
            </span>
          )}
        </div>

        {!liveSummary ? (
          <div className="text-muted" style={{ fontSize: 12, padding: '6px 0' }}>
            数据准备完成后，这里将实时展示盲跟与决策模型的汇总对比。
          </div>
        ) : (
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(230px, 1fr))',
              gap: 10,
            }}
          >
            <CompareCard
              title="无模型盲跟（完全照搬锦鲤开仓）"
              accent="#94a3b8"
              returnPct={liveSummary.blind.returnPct}
              rows={[
                ['当前权益', `${formatNumber(liveSummary.blind.equityUsdc, 2)} USDC`],
                ['最大回撤', `-${liveSummary.blind.maxDrawdownPct.toFixed(2)}%`],
                [
                  '平仓笔数 / 胜率',
                  `${liveSummary.blind.closedTrades} 笔 · ${liveSummary.blind.winRatePct.toFixed(1)}%`,
                ],
                ['被拦截次数', '0（不拦截）'],
              ]}
            />
            {liveSummary.model ? (
              <CompareCard
                title="带快速决策模型（动态分配仓位）"
                accent="#38bdf8"
                returnPct={liveSummary.model.returnPct}
                rows={[
                  ['当前权益', `${formatNumber(liveSummary.model.equityUsdc, 2)} USDC`],
                  ['最大回撤', `-${liveSummary.model.maxDrawdownPct.toFixed(2)}%`],
                  [
                    '平仓笔数 / 胜率',
                    `${liveSummary.model.closedTrades} 笔 · ${liveSummary.model.winRatePct.toFixed(1)}%`,
                  ],
                  [
                    '被拦截 / 减仓',
                    `${liveSummary.model.skippedByModelSignals} 次 / ${liveSummary.model.reducedSignals} 次`,
                  ],
                ]}
              />
            ) : (
              <CompareCard
                title="带快速决策模型"
                accent="#38bdf8"
                returnPct={null}
                rows={[]}
                placeholder="本次为无模型盲跟回测，仅实时统计盲跟侧收益。"
              />
            )}
            {liveSummary.model && liveSummary.returnDiffPct !== null ? (
              <CompareCard
                title="收益差 Alpha（模型 − 盲跟）"
                accent={liveSummary.returnDiffPct >= 0 ? '#10b981' : '#f59e0b'}
                returnPct={liveSummary.returnDiffPct}
                returnSuffix=" 个百分点"
                rows={[
                  [
                    '收益差金额',
                    <span className={pnlClassName(liveSummary.alphaPnlUsdc ?? 0)}>
                      {signedPct(liveSummary.alphaPnlUsdc ?? 0, ' USDC')}
                    </span>,
                  ],
                  [
                    '最大回撤变化',
                    (liveSummary.drawdownReductionPct ?? 0) >= 0
                      ? `降低 ${(liveSummary.drawdownReductionPct ?? 0).toFixed(2)}%`
                      : `增加 ${Math.abs(liveSummary.drawdownReductionPct ?? 0).toFixed(2)}%`,
                  ],
                  [
                    '裁决分布（跟/减/拦）',
                    `${liveSummary.model.followedSignals} / ${liveSummary.model.reducedSignals} / ${liveSummary.model.skippedByModelSignals}`,
                  ],
                ]}
              />
            ) : (
              <CompareCard
                title="收益差 Alpha（模型 − 盲跟）"
                accent="#687a90"
                returnPct={null}
                rows={[]}
                placeholder="未启用决策模型，无法计算收益差。"
              />
            )}
          </div>
        )}
      </div>

      <div className="table-wrap" style={{ maxHeight: 420, overflowY: 'auto' }}>
        <table className="table">
          <thead>
            <tr>
              <th>时间</th>
              <th>来源锦鲤</th>
              <th>币种</th>
              <th>操作</th>
              <th>模型仓位</th>
              <th>成交价</th>
              <th>本笔盈亏</th>
              <th>操作后权益</th>
              <th>模型决策</th>
            </tr>
          </thead>
          <tbody>
            {newestFirst.length === 0 ? (
              <tr>
                <td colSpan={9} className="empty-box">
                  {progress?.stage === 'decision' ? '等待第一笔交易…' : '准备数据中，交易记录会在这里逐笔出现'}
                </td>
              </tr>
            ) : (
              newestFirst.map((op, idx) => {
                const meta = ACTION_META[op.action];
                return (
                  <tr key={op.id} className={idx === 0 ? 'bt-row-active' : undefined}>
                    <td className="mono">{formatTime(new Date(op.timeMs).toISOString())}</td>
                    <td className="mono">{shortenAddress(op.whaleAddress)}</td>
                    <td className="mono" style={{ fontWeight: 700 }}>
                      {op.coin}
                    </td>
                    <td>
                      <StatusBadge tone={meta.tone}>{meta.label}</StatusBadge>
                    </td>
                    <td className="mono">{Math.round(op.allocatedRatio * 100)}%</td>
                    <td className="mono">{formatNumber(op.execPx, 4)}</td>
                    <td className={`mono ${pnlClassName(op.realizedPnlUsdc ?? 0)}`}>
                      {op.realizedPnlUsdc === null
                        ? '-'
                        : `${op.realizedPnlUsdc >= 0 ? '+' : ''}${formatNumber(op.realizedPnlUsdc, 2)}`}
                    </td>
                    <td className="mono">{formatNumber(op.equityAfterUsdc, 2)}</td>
                    <td style={{ fontSize: 11.5, color: 'var(--text-secondary)', maxWidth: 360 }}>
                      {op.decision ? (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                          <span style={{ lineHeight: 1.4 }}>{op.decision.summaryText}</span>
                          <div>
                            <button
                              type="button"
                              className="btn btn-sm"
                              disabled={loadingTraceOpId === op.id}
                              onClick={() => onInspectOp(op)}
                            >
                              {loadingTraceOpId === op.id ? '加载中…' : '查看详情'}
                            </button>
                          </div>
                        </div>
                      ) : (
                        op.reason
                      )}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

const TRADER_COVERAGE_LABEL: Record<CopyBacktestDataSource['traders'][number]['status'], string> = {
  local_hit: '命中本地',
  backfilled: '本次补齐已入库',
  incremental: '增量追平已入库',
  failed: '补齐失败',
};

/** 本次回测的数据来源说明 */
function DataSourceNotice(props: { dataSource: CopyBacktestDataSource }) {
  const ds = props.dataSource;
  const counts = new Map<string, number>();
  for (const t of ds.traders) counts.set(t.status, (counts.get(t.status) ?? 0) + 1);
  const parts = [...counts.entries()].map(
    ([status, n]) => `${n} 位${TRADER_COVERAGE_LABEL[status as keyof typeof TRADER_COVERAGE_LABEL] ?? status}`,
  );
  if (ds.coinsBackfilled > 0) parts.push(`${ds.coinsBackfilled} 个币种 K 线已补齐入库`);
  return (
    <div className={`alert ${ds.mode === 'local' ? 'alert-ok' : 'alert-warn'}`}>
      <span>
        数据来源：{ds.mode === 'local' ? '本地数据库' : '在线拉取（未入库）'}
        {parts.length > 0 ? `（${parts.join('，')}）` : ''}
        {ds.notes.length > 0 ? `；${ds.notes.join('；')}` : ''}
      </span>
    </div>
  );
}
