import { Card, StatusBadge } from "@echelonfi/ui";
import {
  Activity,
  AlertOctagon,
  ArrowRight,
  Coins,
  Layers,
  Radar,
  Server,
  Users,
} from "lucide-react";
import {
  formatPipelineUnit,
  formatServiceName,
  isInfraService,
} from "../lib/adminLabels.js";
import type {
  AdminModuleId,
  AlertEventView,
  BusinessOverviewView,
  LiveTaskView,
  RadarFunnelView,
  RuntimeActivityView,
  ServiceStatusView,
} from "../lib/adminTypes.js";
import {
  formatNumber,
  formatTimestamp,
  serviceHealthLabel,
  serviceHealthToTone,
  shortenHash,
} from "../lib/adminUtils.js";
import { ProgressTrack } from "./ProgressTrack.js";
import { PulseDot, type PulseState } from "./PulseDot.js";

export interface OverviewModuleProps {
  readonly services: readonly ServiceStatusView[];
  readonly businessOverview: BusinessOverviewView | null;
  readonly runtimeActivity: RuntimeActivityView | null;
  readonly radarFunnel: RadarFunnelView | null;
  readonly alerts: readonly AlertEventView[];
  readonly observedAtMs: number;
  readonly onNavigate?: (moduleId: AdminModuleId) => void;
}

function liveStateToPulse(svcStatus: ServiceStatusView["status"], hb?: LiveTaskView): PulseState {
  if (svcStatus === "unavailable") return "error";
  if (svcStatus === "degraded") return "backoff";
  if (hb) {
    const s = hb.state.toLowerCase();
    if (s === "error" || s === "failed" || s === "degraded") return "error";
    if (s === "backoff" || s === "throttled") return "backoff";
    if (s === "running") return "running";
  }
  return svcStatus === "healthy" ? "ok" : "idle";
}

export function OverviewModule({
  services,
  businessOverview,
  runtimeActivity,
  radarFunnel,
  alerts,
  observedAtMs,
  onNavigate,
}: OverviewModuleProps) {
  const mainnet = businessOverview?.mainnet ?? null;
  const testnet = businessOverview?.testnet ?? null;
  const healthyCount = services.filter((s) => s.status === "healthy").length;
  const liveByService = new Map<string, LiveTaskView>();
  for (const lt of runtimeActivity?.liveTasks ?? []) {
    if (!liveByService.has(lt.service)) {
      liveByService.set(lt.service, lt);
    }
  }

  const firingAlerts = alerts.filter((a) => a.status === "firing");
  const p0p1Alerts = firingAlerts.filter((a) => a.severity === "P0" || a.severity === "P1");
  const orphanConsumers = (runtimeActivity?.natsStreams ?? []).reduce(
    (sum, s) => sum + s.consumers.filter((c) => c.isOrphan).length,
    0,
  );
  const totalNatsPending = (runtimeActivity?.natsStreams ?? []).reduce(
    (sum, s) => sum + s.consumers.reduce((cs, c) => cs + c.numPending, 0),
    0,
  );
  const outbox = runtimeActivity?.outboxSummary ?? null;
  const activeBacktests = (runtimeActivity?.backtestJobs ?? []).filter(
    (j) => j.status === "running" || j.status === "pending" || j.status === "queued",
  );
  const topPipelines = (runtimeActivity?.pipelines ?? []).slice(0, 4);

  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        <button
          type="button"
          onClick={() => onNavigate?.("revenue")}
          className="rounded-lg border border-ops-border bg-ops-panel p-4 text-left hover:border-ops-teal/45 transition-colors cursor-pointer space-y-1.5"
        >
          <div className="flex items-center justify-between text-xs text-terminal-muted">
            <span>主网服务费收益</span>
            <Coins className="h-4 w-4 text-ops-teal" />
          </div>
          <div className="font-mono text-xl font-semibold ops-tabular text-terminal-text">
            {mainnet ? `${mainnet.totalBuilderFeeUsdc} USDC` : "待接入"}
          </div>
          <div className="flex items-center justify-between text-[11px] text-terminal-muted">
            <span>
              {mainnet
                ? mainnet.executionCount === 0
                  ? "成交回报暂无记录"
                  : `链上实收 ${mainnet.chainBuilderRewardsUsdc} USDC`
                : "登录后查看"}
            </span>
            <span className={mainnet?.builderFeeConfig?.enabled ? "text-ops-ok" : "text-ops-p1"}>
              {mainnet?.builderFeeConfig?.enabled ? "收费中" : "未开启"}
            </span>
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate?.("copytrade")}
          className="rounded-lg border border-ops-border bg-ops-panel p-4 text-left hover:border-ops-p1/45 transition-colors cursor-pointer space-y-1.5"
        >
          <div className="flex items-center justify-between text-xs text-terminal-muted">
            <span>测试网联调与活跃跟单</span>
            <Users className="h-4 w-4 text-ops-p1" />
          </div>
          <div className="font-mono text-xl font-semibold ops-tabular text-terminal-text">
            {testnet ? `${testnet.activeSubscriptions} 订阅 / ${testnet.uniqueActiveAccounts} 户` : "待接入"}
          </div>
          <div className="flex items-center justify-between text-[11px] text-terminal-muted">
            <span>
              {testnet
                ? testnet.executionCount === 0
                  ? "成交回报暂无记录"
                  : `${testnet.executionCount} 笔成交`
                : "登录后查看"}
            </span>
            <span className={testnet?.builderFeeConfig?.enabled ? "text-ops-ok" : "text-terminal-muted"}>
              {testnet?.builderFeeConfig?.enabled
                ? `费率 ${((testnet.builderFeeConfig.feeTenthsBps ?? 50) / 1000).toFixed(3)}%`
                : "未开启"}
            </span>
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate?.("radar")}
          className="rounded-lg border border-ops-border bg-ops-panel p-4 text-left hover:border-ops-teal/45 transition-colors cursor-pointer space-y-1.5"
        >
          <div className="flex items-center justify-between text-xs text-terminal-muted">
            <span>当前入选交易员名单</span>
            <Radar className="h-4 w-4 text-ops-ok" />
          </div>
          <div className="font-mono text-xl font-semibold ops-tabular text-ops-ok">
            {radarFunnel ? `${formatNumber(radarFunnel.whitelistedTotal)} 位` : "待接入"}
          </div>
          <div className="text-[11px] ops-tabular text-terminal-muted">
            {radarFunnel
              ? `锦鲤 ${formatNumber(radarFunnel.forwardKoi)} · 明灯 ${formatNumber(radarFunnel.reverseBeacon)} · 待初筛 ${formatNumber(radarFunnel.discovered)}`
              : "登录后实时统计"}
          </div>
        </button>

        <button
          type="button"
          onClick={() => onNavigate?.("ops")}
          className="rounded-lg border border-ops-border bg-ops-panel p-4 text-left hover:border-ops-p0/45 transition-colors cursor-pointer space-y-1.5"
        >
          <div className="flex items-center justify-between text-xs text-terminal-muted">
            <span>服务健康与待处理告警</span>
            <Server className="h-4 w-4 text-ops-p2" />
          </div>
          {services.length === 0 ? (
            <>
              <div className="font-mono text-xl font-semibold ops-tabular text-terminal-text">
                待接入
              </div>
              <div className="text-[11px] text-terminal-muted">登录后查看</div>
            </>
          ) : (
            <>
              <div className="flex items-baseline gap-2 font-mono text-xl font-semibold ops-tabular">
                <span className="text-terminal-text">
                  {healthyCount}/{services.length}
                </span>
                <span className="text-xs font-normal text-terminal-muted">正常</span>
              </div>
              <div className="text-[11px] ops-tabular">
                {p0p1Alerts.length > 0 ? (
                  <span className="text-ops-p0">
                    紧急告警 {p0p1Alerts.length} 条 · 异常订阅 {orphanConsumers}
                  </span>
                ) : (
                  <span className="text-ops-ok">
                    无紧急告警 · 异常订阅 {orphanConsumers}
                  </span>
                )}
              </div>
            </>
          )}
        </button>
      </div>

      <Card
        title="核心服务运行状态矩阵"
        action={
          <span className="font-mono text-[11px] ops-tabular text-terminal-muted">
            观测时间：{formatTimestamp(observedAtMs)}
          </span>
        }
        className="border-ops-border bg-ops-panel"
      >
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
          {services.length === 0 && (
            <p className="col-span-full py-6 text-center text-xs text-terminal-muted">
              暂无服务健康实例数据。
            </p>
          )}
          {services.map((svc) => {
            const hb = liveByService.get(svc.serviceName);
            const infra = isInfraService(svc.serviceName);
            const hbAgeSec =
              hb && hb.lastHeartbeatMs > 0
                ? Math.max(0, Math.round((observedAtMs - hb.lastHeartbeatMs) / 1000))
                : null;
            return (
              <div
                key={`${svc.serviceName}-${svc.instanceId}`}
                className="rounded-lg border border-ops-border bg-ops-canvas p-3 space-y-2"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <PulseDot state={liveStateToPulse(svc.status, hb)} />
                    <span className="text-xs font-semibold text-terminal-text truncate">
                      {formatServiceName(svc.serviceName)}
                    </span>
                  </div>
                  <StatusBadge
                    tone={serviceHealthToTone(svc.status)}
                    label={serviceHealthLabel(svc.status)}
                  />
                </div>
                <dl className="space-y-1 text-[11px] ops-tabular">
                  <div className="flex justify-between gap-2">
                    <dt className="shrink-0 whitespace-nowrap text-terminal-muted">运行节点</dt>
                    <dd className="font-mono text-terminal-text truncate">
                      {svc.instanceId && svc.instanceId !== "—"
                        ? svc.instanceId
                        : infra
                          ? "本地主节点"
                          : "—"}
                    </dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="shrink-0 whitespace-nowrap text-terminal-muted">构建版本</dt>
                    <dd className="font-mono text-ops-teal">{shortenHash(svc.buildSha, 7, 4)}</dd>
                  </div>
                  <div className="flex justify-between gap-2">
                    <dt className="shrink-0 whitespace-nowrap text-terminal-muted">最近活跃</dt>
                    <dd className="text-terminal-text">
                      {hbAgeSec !== null
                        ? `${hbAgeSec} 秒前`
                        : infra
                          ? "常驻基础服务"
                          : "等待上报"}
                    </dd>
                  </div>
                  {hb?.currentBatch && (
                    <div className="truncate text-[10px] text-ops-p2">
                      正在处理：{hb.currentBatch}
                    </div>
                  )}
                </dl>
              </div>
            );
          })}
        </div>
      </Card>

      <div className="grid gap-4 xl:grid-cols-3">
        <Card
          title="数据采集与雷达进度速览"
          action={
            onNavigate ? (
              <button
                type="button"
                onClick={() => onNavigate("pipeline")}
                className="inline-flex items-center gap-1 text-[11px] text-ops-teal hover:underline cursor-pointer"
              >
                查看全部采集任务
                <ArrowRight className="h-3 w-3" />
              </button>
            ) : (
              <Activity className="h-4 w-4 text-ops-teal" />
            )
          }
          className="xl:col-span-2 border-ops-border bg-ops-panel"
        >
          <div className="space-y-2.5">
            {topPipelines.length === 0 ? (
              <p className="py-6 text-center text-xs text-terminal-muted">
                暂无采集进度数据，登录后将展示各任务真实完成进度与速度。
              </p>
            ) : (
              topPipelines.map((p) => (
                <ProgressTrack
                  key={p.pipelineKey}
                  label={p.label}
                  subtitle={formatServiceName(p.serviceName)}
                  completed={p.completed}
                  denominator={p.denominator}
                  hasDenominator={p.hasDenominator}
                  unit={formatPipelineUnit(p.unit)}
                  status={p.status}
                  ratePerMin={p.ratePerMin}
                  etaSeconds={p.etaSeconds}
                  hasEta={p.hasEta}
                  truncatedCount={p.truncatedCount}
                  failedCount={p.failedCount}
                  lastError={p.lastError}
                  compact
                  nowMs={observedAtMs}
                />
              ))
            )}
          </div>
        </Card>

        <Card
          title="后台任务与告警态势"
          action={<Layers className="h-4 w-4 text-ops-p2" />}
          className="border-ops-border bg-ops-panel flex flex-col gap-3"
        >
          <div className="grid grid-cols-2 gap-2 text-xs ops-tabular">
            <div className="rounded border border-ops-border bg-ops-canvas p-2.5">
              <div className="text-[10px] text-terminal-muted">待发消息</div>
              <div className="mt-1 font-mono text-lg font-semibold text-terminal-text">
                {outbox ? formatNumber(outbox.pendingCount) : "—"}
              </div>
            </div>
            <div className="rounded border border-ops-border bg-ops-canvas p-2.5">
              <div className="text-[10px] text-terminal-muted">投递失败</div>
              <div
                className={`mt-1 font-mono text-lg font-semibold ${
                  outbox && outbox.deadCount > 0 ? "text-ops-p0" : "text-ops-ok"
                }`}
              >
                {outbox ? formatNumber(outbox.deadCount) : "—"}
              </div>
            </div>
            <div className="rounded border border-ops-border bg-ops-canvas p-2.5">
              <div className="text-[10px] text-terminal-muted">排队中消息</div>
              <div className="mt-1 font-mono text-lg font-semibold text-terminal-text">
                {runtimeActivity ? formatNumber(totalNatsPending) : "—"}
              </div>
            </div>
            <button
              type="button"
              onClick={() => onNavigate?.("backtest")}
              className="rounded border border-ops-border bg-ops-canvas p-2.5 text-left hover:border-ops-teal/45 transition-colors cursor-pointer"
            >
              <div className="text-[10px] text-terminal-muted">运行中回测</div>
              <div className="mt-1 font-mono text-lg font-semibold text-ops-teal">
                {runtimeActivity ? activeBacktests.length : "—"}
              </div>
            </button>
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between text-[11px] font-medium text-terminal-muted">
              <span className="inline-flex items-center gap-1">
                <AlertOctagon className="h-3.5 w-3.5 text-ops-p1" />
                未处理告警摘要
              </span>
              {onNavigate && (
                <button
                  type="button"
                  onClick={() => onNavigate("ops")}
                  className="text-ops-teal hover:underline cursor-pointer"
                >
                  前往处理
                </button>
              )}
            </div>
            {!runtimeActivity ? (
              <div className="rounded border border-ops-border bg-ops-canvas px-3 py-4 text-center text-xs text-terminal-muted">
                登录后查看
              </div>
            ) : firingAlerts.length === 0 ? (
              <div className="rounded border border-ops-border bg-ops-canvas px-3 py-4 text-center text-xs text-ops-ok">
                当前无待处理告警
              </div>
            ) : (
              <ul className="space-y-1.5">
                {firingAlerts.slice(0, 4).map((a) => (
                  <li
                    key={a.alertId}
                    className="rounded border border-ops-border bg-ops-canvas px-2.5 py-2 text-xs"
                  >
                    <div className="flex items-center gap-1.5 text-[10px]">
                      <span
                        className={
                          a.severity === "P0"
                            ? "text-ops-p0 font-semibold"
                            : a.severity === "P1"
                              ? "text-ops-p1 font-semibold"
                              : "text-ops-p2"
                        }
                      >
                        {a.severity === "P0" ? "紧急" : a.severity === "P1" ? "重要" : "提示"}
                      </span>
                      <span className="text-terminal-muted truncate">
                        {formatServiceName(a.sourceService)}
                      </span>
                    </div>
                    <div className="mt-0.5 truncate text-terminal-text">{a.title}</div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </Card>
      </div>
    </div>
  );
}
