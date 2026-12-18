import { performance } from 'node:perf_hooks';
import WebSocket, { type RawData } from 'ws';
import type {
  ReconnectEvent,
  WsIncomingMessage,
  WsSubscription,
} from './types.js';

const HL_WS_URL = 'wss://api.hyperliquid.xyz/ws';
const PING_INTERVAL_MS = 25_000;
const BASE_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;

export interface WsClientHooks {
  onMessage: (msg: WsIncomingMessage, receivedAtMs: number) => void;
  onLog: (line: string) => void;
  onResubscribed?: (event: ReconnectEvent | null) => void;
}

export interface DowntimeWindow {
  reason: 'manual-test' | 'unexpected';
  startMs: number;
  endMs: number;
}

export class ReconnectingWsClient {
  public readonly name: string;
  private readonly subscriptions: WsSubscription[];
  private readonly hooks: WsClientHooks;

  private ws: WebSocket | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private closedPermanently = false;
  private attempt = 0;

  private pendingDisconnectReason: 'manual-test' | 'unexpected' = 'unexpected';
  private activeDisconnectStartMs: number | null = null;
  private activeBackoffMs = 0;
  private activeAttemptCount = 0;
  private activeReconnectedAtMs: number | null = null;
  private confirmedSubCount = 0;
  private hasConnectedOnce = false;

  public totalMessages = 0;
  public readonly parseDurationsMs: number[] = [];
  public readonly reconnectEvents: ReconnectEvent[] = [];
  public readonly downtimeWindows: DowntimeWindow[] = [];

  constructor(
    name: string,
    subscriptions: WsSubscription[],
    hooks: WsClientHooks,
  ) {
    this.name = name;
    this.subscriptions = subscriptions;
    this.hooks = hooks;
  }

  public connect(): void {
    if (this.closedPermanently) return;
    this.clearTimers();

    const ws = new WebSocket(HL_WS_URL);
    this.ws = ws;

    ws.on('open', () => {
      const now = Date.now();
      this.confirmedSubCount = 0;
      if (this.hasConnectedOnce && this.activeDisconnectStartMs !== null) {
        this.activeReconnectedAtMs = now;
        this.hooks.onLog(
          `[${this.name}] 重连成功 (attempt=${this.attempt}, backoff=${this.activeBackoffMs}ms)，开始重新发送 ${this.subscriptions.length} 条订阅`,
        );
      } else {
        this.hooks.onLog(
          `[${this.name}] 首次建连成功，发送 ${this.subscriptions.length} 条订阅`,
        );
      }
      this.hasConnectedOnce = true;
      this.attempt = 0;

      for (const sub of this.subscriptions) {
        ws.send(JSON.stringify({ method: 'subscribe', subscription: sub }));
      }

      this.pingTimer = setInterval(() => {
        if (this.ws && this.ws.readyState === WebSocket.OPEN) {
          this.ws.send(JSON.stringify({ method: 'ping' }));
        }
      }, PING_INTERVAL_MS);
    });

    ws.on('message', (data: RawData) => {
      const receivedAtMs = Date.now();
      const raw = typeof data === 'string' ? data : data.toString('utf8');
      this.totalMessages += 1;

      const t0 = performance.now();
      let parsed: WsIncomingMessage;
      try {
        parsed = JSON.parse(raw) as WsIncomingMessage;
      } catch (err) {
        this.hooks.onLog(
          `[${this.name}] JSON 解析失败: ${err instanceof Error ? err.message : String(err)}`,
        );
        return;
      }
      const parseMs = performance.now() - t0;
      this.parseDurationsMs.push(parseMs);

      if (parsed.channel === 'subscriptionResponse') {
        this.confirmedSubCount += 1;
        if (this.confirmedSubCount === this.subscriptions.length) {
          if (
            this.activeDisconnectStartMs !== null &&
            this.activeReconnectedAtMs !== null
          ) {
            const resubscribedAt = Date.now();
            const ev: ReconnectEvent = {
              clientName: this.name,
              reason: this.pendingDisconnectReason,
              attempt: Math.max(1, this.activeAttemptCount),
              backoffMs: this.activeBackoffMs,
              disconnectedAt: this.activeDisconnectStartMs,
              reconnectedAt: this.activeReconnectedAtMs,
              resubscribedAt,
              totalDowntimeMs: resubscribedAt - this.activeDisconnectStartMs,
            };
            this.reconnectEvents.push(ev);
            this.downtimeWindows.push({
              reason: this.pendingDisconnectReason,
              startMs: this.activeDisconnectStartMs,
              endMs: resubscribedAt,
            });
            this.activeDisconnectStartMs = null;
            this.activeReconnectedAtMs = null;
            this.activeAttemptCount = 0;
            this.pendingDisconnectReason = 'unexpected';
            this.hooks.onLog(
              `[${this.name}] 全部 ${this.subscriptions.length} 条订阅已恢复确认，总中断耗时 ${ev.totalDowntimeMs}ms`,
            );
            this.hooks.onResubscribed?.(ev);
          } else {
            this.hooks.onLog(
              `[${this.name}] 初始 ${this.subscriptions.length} 条订阅全部确认就绪`,
            );
            this.hooks.onResubscribed?.(null);
          }
        }
      }

      this.hooks.onMessage(parsed, receivedAtMs);
    });

    ws.on('error', (err) => {
      this.hooks.onLog(`[${this.name}] WS 错误: ${err.message}`);
    });

    ws.on('close', (code, reason) => {
      this.clearPingTimer();
      this.ws = null;
      if (this.closedPermanently) return;

      const disconnectedAt = Date.now();
      if (this.activeDisconnectStartMs === null) {
        this.activeDisconnectStartMs = disconnectedAt;
      }

      const backoffMs = Math.min(
        BASE_BACKOFF_MS * 2 ** this.attempt,
        MAX_BACKOFF_MS,
      );
      this.activeBackoffMs = backoffMs;
      const currentAttempt = this.attempt + 1;
      this.attempt += 1;
      this.activeAttemptCount += 1;

      const reasonStr = reason.length > 0 ? reason.toString('utf8') : 'none';
      this.hooks.onLog(
        `[${this.name}] 连接断开 (reason=${this.pendingDisconnectReason}, code=${code}, msg=${reasonStr})，将按指数退避 ${backoffMs}ms 后执行第 ${currentAttempt} 次重连`,
      );

      this.reconnectTimer = setTimeout(() => {
        this.connect();
      }, backoffMs);
    });
  }

  public simulateDisconnect(): boolean {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return false;
    }
    this.pendingDisconnectReason = 'manual-test';
    this.activeDisconnectStartMs = Date.now();
    this.hooks.onLog(`[${this.name}] >>> 人为触发断线 (ws.terminate) <<<`);
    this.ws.terminate();
    return true;
  }

  public isInDowntime(tsMs: number): boolean {
    for (const w of this.downtimeWindows) {
      // 前后宽容 500ms 覆盖在途数据包边界
      if (tsMs >= w.startMs - 500 && tsMs <= w.endMs + 500) {
        return true;
      }
    }
    return false;
  }

  public closePermanently(): void {
    this.closedPermanently = true;
    this.clearTimers();
    if (this.ws) {
      this.ws.removeAllListeners();
      if (
        this.ws.readyState === WebSocket.OPEN ||
        this.ws.readyState === WebSocket.CONNECTING
      ) {
        this.ws.terminate();
      }
      this.ws = null;
    }
  }

  private clearPingTimer(): void {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private clearTimers(): void {
    this.clearPingTimer();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
