import { Button } from "@echelonfi/ui";
import { AlertTriangle, ShieldAlert, ShieldCheck, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { ConfirmDialogRequest } from "../lib/adminTypes.js";
import { verifyExpectedDigest } from "../lib/adminUtils.js";

export interface ConfirmDialogProps {
  readonly request: ConfirmDialogRequest | null;
  readonly onClose: () => void;
}

export function ConfirmDialog({ request, onClose }: ConfirmDialogProps) {
  const [reason, setReason] = useState("");
  const [typedDigest, setTypedDigest] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!request) return;
    setReason(request.defaultReason ?? "");
    setTypedDigest("");
    setError(null);
    setSubmitting(false);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [request, onClose]);

  if (!request) return null;

  const needsDigest = Boolean(request.expectedDigest);
  const digestMatched =
    !needsDigest || verifyExpectedDigest(request.expectedDigest ?? "", typedDigest);
  const reasonOk = !request.requireReason || reason.trim().length > 0;
  const canConfirm = digestMatched && reasonOk && !submitting;

  const Icon =
    request.tone === "danger"
      ? ShieldAlert
      : request.tone === "warning"
        ? AlertTriangle
        : ShieldCheck;

  const toneBorder =
    request.tone === "danger"
      ? "border-ops-p0/50"
      : request.tone === "warning"
        ? "border-ops-p1/50"
        : "border-ops-teal/40";

  const iconTone =
    request.tone === "danger"
      ? "text-ops-p0 bg-ops-p0/15"
      : request.tone === "warning"
        ? "text-ops-p1 bg-ops-p1/15"
        : "text-ops-teal bg-ops-teal/15";

  const handleConfirm = async () => {
    if (!canConfirm) return;
    setSubmitting(true);
    setError(null);
    try {
      await request.onConfirm(reason.trim(), typedDigest.trim());
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : "操作执行失败");
      setSubmitting(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="confirm-dialog-title"
    >
      <div className={`w-full max-w-lg rounded-xl border bg-ops-panel shadow-2xl ${toneBorder}`}>
        <div className="flex items-start justify-between gap-3 border-b border-ops-border px-5 py-4">
          <div className="flex items-start gap-3">
            <span
              className={`mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${iconTone}`}
            >
              <Icon className="h-5 w-5" aria-hidden="true" />
            </span>
            <div>
              <h3 id="confirm-dialog-title" className="text-base font-semibold text-terminal-text">
                {request.title}
              </h3>
              <p className="mt-1 text-xs leading-relaxed text-terminal-muted">
                {request.description}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭弹窗"
            className="rounded p-1 text-terminal-muted transition-colors hover:bg-ops-panel-alt hover:text-terminal-text cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 px-5 py-4 text-xs">
          {request.summaryLines && request.summaryLines.length > 0 && (
            <dl className="space-y-2 rounded-lg border border-ops-border bg-ops-canvas p-3">
              {request.summaryLines.map((line) => (
                <div key={line.label} className="flex items-start justify-between gap-3">
                  <dt className="shrink-0 text-terminal-muted">{line.label}</dt>
                  <dd className="break-all text-right font-mono ops-tabular text-terminal-text">
                    {line.value}
                  </dd>
                </div>
              ))}
            </dl>
          )}

          {needsDigest && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <label htmlFor="confirm-expected-digest" className="font-medium text-terminal-text">
                  {request.digestLabel ?? "expected_digest 防篡改核验"}
                </label>
                <button
                  type="button"
                  onClick={() => setTypedDigest(request.expectedDigest ?? "")}
                  className="font-mono text-[11px] text-ops-teal hover:underline cursor-pointer"
                >
                  填入当前摘要
                </button>
              </div>
              <div className="rounded border border-ops-border bg-ops-canvas px-2.5 py-2 font-mono text-[11px] break-all text-terminal-muted select-all">
                {request.expectedDigest}
              </div>
              <input
                id="confirm-expected-digest"
                type="text"
                value={typedDigest}
                onChange={(e) => setTypedDigest(e.target.value)}
                placeholder="请粘贴或点击填入上方 expected_digest 以确认"
                className="w-full rounded-md border border-ops-border-strong bg-ops-canvas px-3 py-2 font-mono text-xs text-terminal-text placeholder:text-terminal-muted/60 focus:border-ops-teal focus:outline-none"
              />
              {typedDigest.length > 0 && !digestMatched && (
                <p className="text-[11px] text-ops-p0">摘要不匹配，已拦截提交以防并发篡改。</p>
              )}
            </div>
          )}

          {request.requireReason && (
            <div className="space-y-1.5">
              <label
                htmlFor="confirm-audit-reason"
                className="block font-medium text-terminal-text"
              >
                {request.reasonLabel ?? "审计备注（必填）"}
              </label>
              <textarea
                id="confirm-audit-reason"
                rows={3}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder={request.reasonPlaceholder ?? "说明本次操作依据、影响范围及核验结论…"}
                className="w-full rounded-md border border-ops-border-strong bg-ops-canvas px-3 py-2 text-xs text-terminal-text placeholder:text-terminal-muted/60 focus:border-ops-teal focus:outline-none"
              />
            </div>
          )}

          {error && (
            <div className="rounded-md border border-ops-p0/40 bg-ops-p0/10 px-3 py-2 text-ops-p0">
              {error}
            </div>
          )}
        </div>

        <div className="flex items-center justify-end gap-2 border-t border-ops-border px-5 py-3.5">
          <Button variant="ghost" onClick={onClose} disabled={submitting}>
            取消
          </Button>
          <Button
            variant={request.tone === "danger" ? "danger" : "primary"}
            onClick={handleConfirm}
            disabled={!canConfirm}
          >
            {submitting ? "执行中…" : request.confirmLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}
