import { Component, type ErrorInfo, type ReactNode } from "react";

export interface ErrorBoundaryProps {
  readonly children: ReactNode;
  readonly fallbackTitle?: string;
}

interface ErrorBoundaryState {
  readonly hasError: boolean;
  readonly message: string;
}

/** 通用错误边界，防止单个图表或表格异常拖垮整页渲染。 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, message: "" };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      message: error?.message || "页面模块渲染出现异常",
    };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // 保持静默降级，避免污染用户控制台敏感上下文。
  }

  private handleReset = (): void => {
    this.setState({ hasError: false, message: "" });
  };

  override render(): ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }
    return (
      <div
        role="alert"
        className="rounded-lg border border-rose-500/40 bg-rose-950/20 p-5 text-sm text-rose-200"
      >
        <div className="font-semibold text-rose-100">
          {this.props.fallbackTitle ?? "模块暂时无法显示"}
        </div>
        <div className="mt-1.5 text-xs text-rose-300/90 break-all">{this.state.message}</div>
        <button
          type="button"
          onClick={this.handleReset}
          className="mt-3 rounded border border-rose-400/50 bg-rose-500/15 px-3 py-1 text-xs font-medium text-rose-100 hover:bg-rose-500/25"
        >
          重试渲染
        </button>
      </div>
    );
  }
}
