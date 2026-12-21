import type { ReactNode } from "react";

export type DataTableAlign = "left" | "center" | "right";

export interface DataTableColumn<T> {
  /** 列唯一标识 */
  readonly key: string;
  /** 表头文案 */
  readonly header: ReactNode;
  /** 文本对齐方式；若 numeric 为 true 默认右对齐 */
  readonly align?: DataTableAlign;
  /** 数值列标记：自动右对齐并启用等宽 tabular-nums */
  readonly numeric?: boolean;
  /** 等宽字体标记 */
  readonly mono?: boolean;
  /** 固定或最小宽度（CSS class，如 `w-28`） */
  readonly widthClassName?: string;
  /** 单元格渲染函数 */
  readonly render: (row: T, index: number) => ReactNode;
}

export interface DataTableProps<T> {
  /** 类型安全列定义 */
  readonly columns: readonly DataTableColumn<T>[];
  /** 数据行 */
  readonly rows: readonly T[];
  /** 行唯一键提取函数 */
  readonly rowKey: (row: T, index: number) => string;
  /** 加载中状态 */
  readonly loading?: boolean;
  /** 加载骨架行数 */
  readonly skeletonRows?: number;
  /** 空态提示文案 */
  readonly emptyText?: string;
  /** 紧凑行高模式 */
  readonly dense?: boolean;
  /** 吸顶表头 */
  readonly stickyHeader?: boolean;
  /** 选中行键集合（用于高亮） */
  readonly selectedRowKeys?: ReadonlySet<string>;
  /** 行点击回调 */
  readonly onRowClick?: (row: T, index: number) => void;
  /** 外层容器额外样式 */
  readonly className?: string;
}

const ALIGN_CLASS: Record<DataTableAlign, string> = {
  left: "text-left",
  center: "text-center",
  right: "text-right",
};

export function DataTable<T>({
  columns,
  rows,
  rowKey,
  loading = false,
  skeletonRows = 4,
  emptyText = "暂无数据",
  dense = false,
  stickyHeader = false,
  selectedRowKeys,
  onRowClick,
  className = "",
}: DataTableProps<T>) {
  const cellPad = dense ? "px-3 py-2" : "px-3.5 py-2.5";

  return (
    <div
      className={`overflow-x-auto rounded-lg border border-terminal-border bg-terminal-surface ${className}`.trim()}
    >
      <table className="w-full border-collapse text-sm">
        <thead
          className={`bg-terminal-panel text-xs font-medium text-terminal-muted ${
            stickyHeader ? "sticky top-0 z-10" : ""
          }`.trim()}
        >
          <tr className="border-b border-terminal-border">
            {columns.map((col) => {
              const align = col.align ?? (col.numeric ? "right" : "left");
              return (
                <th
                  key={col.key}
                  scope="col"
                  className={`${cellPad} whitespace-nowrap font-medium ${ALIGN_CLASS[align]} ${
                    col.widthClassName ?? ""
                  }`.trim()}
                >
                  {col.header}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody className="divide-y divide-terminal-border-subtle">
          {loading ? (
            Array.from({ length: skeletonRows }, (_, n) => `sk-row-${n + 1}`).map((skKey) => (
              <tr key={skKey} className="animate-pulse">
                {columns.map((col) => (
                  <td key={col.key} className={cellPad}>
                    <div
                      className={`h-4 rounded bg-terminal-elevated ${
                        col.numeric ? "ml-auto w-16" : "w-24"
                      }`}
                    />
                  </td>
                ))}
              </tr>
            ))
          ) : rows.length === 0 ? (
            <tr>
              <td
                colSpan={columns.length}
                className="px-4 py-10 text-center text-xs text-terminal-muted"
              >
                {emptyText}
              </td>
            </tr>
          ) : (
            rows.map((row, index) => {
              const key = rowKey(row, index);
              const selected = selectedRowKeys?.has(key) ?? false;
              const clickable = Boolean(onRowClick);

              return (
                <tr
                  key={key}
                  onClick={onRowClick ? () => onRowClick(row, index) : undefined}
                  className={`transition-colors ${
                    selected ? "bg-terminal-accent/8" : "hover:bg-terminal-panel/70"
                  } ${clickable ? "cursor-pointer" : ""}`.trim()}
                >
                  {columns.map((col) => {
                    const align = col.align ?? (col.numeric ? "right" : "left");
                    const numericClasses = col.numeric ? "font-mono tabular-nums" : "";
                    const monoClasses = col.mono && !col.numeric ? "font-mono" : "";
                    return (
                      <td
                        key={col.key}
                        className={`${cellPad} whitespace-nowrap ${ALIGN_CLASS[align]} ${numericClasses} ${monoClasses} ${
                          col.widthClassName ?? ""
                        }`.trim()}
                      >
                        {col.render(row, index)}
                      </td>
                    );
                  })}
                </tr>
              );
            })
          )}
        </tbody>
      </table>
    </div>
  );
}
