import { cn } from "cn";
import {
  AlertTriangleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  Loader2Icon,
  RefreshCwIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ClickHouseIcon } from "@/components/source-icons";
import { CodeBlock } from "@/components/code-editor";
import { CopyButton, Panel } from "@/components/kit";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { fullTime } from "@/lib/format";
import { useI18n } from "@/lib/i18n";
import { useIncidentClickHouse } from "@/lib/queries";
import { useApi } from "@/lib/session";
import type { ClickHouseColumn, ClickHouseIncidentContextResponse, Incident } from "@/lib/types";

const NUMERIC_CELL = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;

function isNumericCell(value: string): boolean {
  const trimmed = value.trim();
  return trimmed !== "" && NUMERIC_CELL.test(trimmed);
}

function tableColumns(columns: ClickHouseColumn[], rows: string[][]): ClickHouseColumn[] {
  const count = Math.max(columns.length, ...rows.map((row) => row.length), 0);
  return Array.from({ length: count }, (_, index) => columns[index] ?? { name: `#${index + 1}`, type: "" });
}

function ClickHouseResultTable({ columns, rows }: { columns: ClickHouseColumn[]; rows: string[][] }) {
  const headers = tableColumns(columns, rows);
  return (
    <div className="max-h-[28rem] overflow-auto">
      <table data-clickhouse-table className="w-full border-separate border-spacing-0 text-left text-sm">
        <thead>
          <tr>
            {headers.map((column, index) => (
              <th
                key={`${column.name}:${index}`}
                scope="col"
                className="sticky top-0 z-10 border-b bg-muted/80 px-4 py-2 align-bottom backdrop-blur"
              >
                <span className="block font-mono text-[11px] font-semibold text-foreground">
                  {column.name || `#${index + 1}`}
                </span>
                {column.type && (
                  <span className="block font-mono text-[10px] font-normal text-muted-foreground">{column.type}</span>
                )}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((row, rowIndex) => (
            <tr key={rowIndex} className="transition-colors hover:bg-muted/30">
              {headers.map((_, cellIndex) => {
                const value = row[cellIndex] ?? "";
                const numeric = isNumericCell(value);
                return (
                  <td
                    key={cellIndex}
                    title={value}
                    className={cn(
                      "border-t border-border px-4 py-2 align-top font-mono text-xs",
                      numeric ? "text-right tabular-nums" : "text-left",
                    )}
                  >
                    {value.trim() === "" ? (
                      <span className="text-muted-foreground">—</span>
                    ) : (
                      <span className="inline-block max-w-[28rem] truncate align-bottom">{value}</span>
                    )}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export interface IncidentClickHouseCardViewProps {
  data: ClickHouseIncidentContextResponse;
  onRefresh: () => void;
  refreshing?: boolean;
  error?: string | null;
}

/** Presentational ClickHouse incident context card. Free of data hooks so every state can be rendered in tests. */
export function IncidentClickHouseCardView({
  data,
  onRefresh,
  refreshing = false,
  error = null,
}: IncidentClickHouseCardViewProps) {
  const { locale, t } = useI18n();
  const [sqlOpen, setSqlOpen] = useState(false);
  const sql = data.sql.trim();
  const isLive = data.mode === "live";
  const queryName = data.query_name.trim() || t("clickhouse.contextTitle");
  const database = data.database.trim();
  const failureMessage = (error ?? "").trim() || data.error.trim();
  const hasRows = data.rows.length > 0;

  return (
    <Panel data-clickhouse-card data-mode={data.mode} className="overflow-hidden">
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2 border-b px-4 py-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <span
            className="grid size-8 shrink-0 place-items-center rounded-md bg-muted text-muted-foreground"
            aria-hidden="true"
          >
            <ClickHouseIcon className="size-4" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-sm font-semibold">{queryName}</h2>
              {database && (
                <Badge variant="outline" className="font-mono text-[10px] text-muted-foreground">
                  {database}
                </Badge>
              )}
              <Badge
                variant="outline"
                data-clickhouse-mode={data.mode}
                className={cn(
                  "gap-1.5 font-mono text-[10px] tracking-wide uppercase",
                  isLive ? "border-primary/30 text-primary" : "text-muted-foreground",
                )}
              >
                <span
                  className={cn("size-1.5 rounded-full", isLive ? "bg-primary" : "bg-muted-foreground/60")}
                  aria-hidden="true"
                />
                {isLive ? t("clickhouse.contextLiveBadge") : t("clickhouse.contextSnapshotBadge")}
              </Badge>
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
              <span>{t("clickhouse.contextRowCount", { count: data.row_count })}</span>
              <span className="inline-flex items-center gap-1">
                <ClockIcon className="size-3" aria-hidden="true" />
                {t("clickhouse.contextDuration")}:{" "}
                <span className="font-mono tabular-nums">{Math.max(0, Math.round(data.duration_ms))} ms</span>
              </span>
              {data.fetched_at_ms > 0 && (
                <span>
                  {t("clickhouse.contextFetchedAt")}{" "}
                  <time dateTime={new Date(data.fetched_at_ms).toISOString()} className="font-mono tabular-nums">
                    {fullTime(data.fetched_at_ms, locale)}
                  </time>
                </span>
              )}
            </div>
          </div>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="h-8 shrink-0"
          disabled={refreshing}
          aria-busy={refreshing}
          onClick={onRefresh}
        >
          {refreshing ? (
            <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" />
          ) : (
            <RefreshCwIcon className="size-3.5" aria-hidden="true" />
          )}
          {refreshing ? t("clickhouse.contextRefreshing") : t("clickhouse.contextRefresh")}
        </Button>
      </div>

      {sql && (
        <div className="border-b">
          <div className="flex items-center justify-between gap-2 px-4 py-2">
            <button
              type="button"
              onClick={() => setSqlOpen((open) => !open)}
              aria-expanded={sqlOpen}
              className="flex items-center gap-1.5 text-left text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
            >
              {sqlOpen ? (
                <ChevronDownIcon className="size-3.5" aria-hidden="true" />
              ) : (
                <ChevronRightIcon className="size-3.5" aria-hidden="true" />
              )}
              {sqlOpen ? t("clickhouse.contextHideSql") : t("clickhouse.contextShowSql")}
            </button>
            <CopyButton text={data.sql} label={t("clickhouse.contextCopySql")} />
          </div>
          {sqlOpen && (
            <CodeBlock
              data-clickhouse-sql
              code={data.sql}
              language="sql"
              className="border-t"
            />
          )}
        </div>
      )}

      {data.truncated && (
        <div
          role="status"
          className="flex flex-wrap items-center gap-2 border-b border-warning/20 bg-warning/8 px-4 py-2 text-xs text-foreground/80"
        >
          <Badge variant="warning" className="text-[10px] tracking-wide uppercase">
            {t("clickhouse.contextTruncatedShort")}
          </Badge>
          <span>{t("clickhouse.contextTruncated", { count: data.rows.length })}</span>
        </div>
      )}

      {failureMessage && (
        <div
          role="alert"
          className="mx-4 my-4 flex items-start gap-2.5 rounded-lg border border-destructive/25 bg-destructive/5 p-3 text-sm"
        >
          <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden="true" />
          <div className="min-w-0">
            <p className="font-medium text-foreground">{t("clickhouse.contextErrorTitle")}</p>
            <p className="break-words text-muted-foreground">{failureMessage}</p>
          </div>
        </div>
      )}

      {hasRows ? (
        <ClickHouseResultTable columns={data.columns} rows={data.rows} />
      ) : (
        !failureMessage && (
          <p role="status" className="px-4 py-6 text-center text-sm text-muted-foreground">
            {t("clickhouse.contextEmpty")}
          </p>
        )
      )}
    </Panel>
  );
}

/** Incident ClickHouse context card: shows the persisted snapshot and can run the query live on demand. */
export function IncidentClickHouseCard({ incident }: { incident: Incident }) {
  const { t } = useI18n();
  const { client } = useApi();
  const query = useIncidentClickHouse(incident.id, false, true);
  const [liveResult, setLiveResult] = useState<ClickHouseIncidentContextResponse | null>(null);
  const [livePending, setLivePending] = useState(false);
  const [liveError, setLiveError] = useState<string | null>(null);
  const liveRequestId = useRef(0);

  useEffect(() => {
    liveRequestId.current += 1;
    setLiveResult(null);
    setLivePending(false);
    setLiveError(null);
    return () => {
      liveRequestId.current += 1;
    };
  }, [incident.id]);

  const snapshotError =
    query.isError || query.error ? (query.error?.message ?? t("clickhouse.contextError")) : null;
  // A live result stays visible until the next manual refresh or a different incident.
  const data = liveResult ?? query.data;
  const error = liveError ?? (liveResult ? null : snapshotError);

  const refresh = () => {
    if (livePending) return;
    liveRequestId.current += 1;
    const requestId = liveRequestId.current;
    setLivePending(true);
    setLiveError(null);
    void client
      .query<ClickHouseIncidentContextResponse>(
        `/api/incidents/${encodeURIComponent(incident.id)}/clickhouse?refresh=1`,
      )
      .then((result) => {
        if (liveRequestId.current !== requestId) return;
        setLiveResult(result);
        setLivePending(false);
      })
      .catch((reason: unknown) => {
        if (liveRequestId.current !== requestId) return;
        const message =
          reason instanceof Error && reason.message.trim() ? reason.message : t("clickhouse.contextError");
        setLiveError(message);
        setLivePending(false);
      });
  };

  if (data === undefined) {
    if (snapshotError) {
      return (
        <Panel role="alert" data-clickhouse-card className="flex flex-col gap-2.5 p-4">
          <div className="flex items-center gap-2">
            <AlertTriangleIcon className="size-4 text-destructive" aria-hidden="true" />
            <p className="text-sm font-medium">{t("clickhouse.contextError")}</p>
          </div>
          <p className="text-xs text-muted-foreground">{snapshotError}</p>
          <div>
            <Button type="button" variant="outline" size="sm" onClick={() => void query.refetch()}>
              <RefreshCwIcon data-icon="inline-start" />
              {t("common.tryAgain")}
            </Button>
          </div>
        </Panel>
      );
    }
    return (
      <Panel aria-busy="true" data-clickhouse-card className="overflow-hidden">
        <div className="flex items-center gap-3 border-b px-4 py-3">
          <Skeleton className="size-8 rounded-md" />
          <div className="flex flex-col gap-1.5">
            <Skeleton className="h-4 w-36" />
            <Skeleton className="h-3 w-48" />
          </div>
        </div>
        <div className="flex flex-col gap-2 p-4">
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-5/6" />
          <Skeleton className="h-4 w-2/3" />
        </div>
      </Panel>
    );
  }

  return (
    <IncidentClickHouseCardView
      data={data}
      error={error}
      onRefresh={refresh}
      refreshing={livePending}
    />
  );
}
