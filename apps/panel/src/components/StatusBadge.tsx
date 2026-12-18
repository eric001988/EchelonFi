import type { ReactNode } from 'react';

export type BadgeTone = 'ok' | 'warn' | 'err' | 'info' | 'purple' | 'muted';

export function StatusBadge({ tone, children }: { tone: BadgeTone; children: ReactNode }) {
  return <span className={`badge badge-${tone}`}>{children}</span>;
}

/** 根据通用业务状态文本自动匹配徽章色调 */
export function resolveTone(status: string): BadgeTone {
  switch (status) {
    case 'ok':
    case 'active':
    case 'whitelisted':
    case 'filled':
    case 'confirmed':
    case 'completed':
    case 'approved':
    case 'follow':
    case 'S':
      return 'ok';
    case 'degraded':
    case 'paused':
    case 'candidate':
    case 'partial':
    case 'pending':
    case 'pending_review':
    case 'running':
    case 'reduce':
    case 'shadow':
    case 'A':
    case 'elevated':
      return 'warn';
    case 'error':
    case 'down':
    case 'stopped':
    case 'circuit_broken':
    case 'demoted':
    case 'eliminated':
    case 'rejected':
    case 'failed':
    case 'canceled':
    case 'revoked':
    case 'expired':
    case 'skip':
    case 'extreme':
      return 'err';
    case 'B':
    case 'submitted':
    case 'resting':
    case 'draft':
    case 'open':
    case 'add':
      return 'info';
    case 'rolled_back':
    case 'flip':
      return 'purple';
    default:
      return 'muted';
  }
}
