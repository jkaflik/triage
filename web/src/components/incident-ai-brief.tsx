import { cn } from "cn";
import {
  AlertTriangleIcon,
  FileTextIcon,
  Loader2Icon,
  RefreshCwIcon,
  ScanSearchIcon,
  SparklesIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { duration, fullTime, time } from "@/lib/format";
import { useI18n, type Locale } from "@/lib/i18n";
import {
  useAnalyzeIncidentSnapshot,
  useGenerateIncidentPostmortem,
  useIncidentAiBrief,
  useRefreshIncidentAiBrief,
} from "@/lib/queries";
import { useCan } from "@/lib/session";
import type { AiArtifact, Incident } from "@/lib/types";

// ---------------------------------------------------------------------------
// Safe markdown and structured artifact helpers
// ---------------------------------------------------------------------------

type MarkdownBlock =
  | { type: "heading"; level: 1 | 2 | 3 | 4; text: string }
  | { type: "paragraph"; text: string }
  | { type: "list"; ordered: boolean; items: string[] }
  | { type: "code"; text: string };

function stripInlineMarkdown(value: string): string {
  return value
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/`([^`]+)`/g, "$1");
}

/** Small, dependency-free markdown block parser. Text stays escaped React nodes, never raw HTML. */
export function parseAiMarkdown(content: string): MarkdownBlock[] {
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (!line.trim()) {
      i++;
      continue;
    }
    if (/^```/.test(line)) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !/^```/.test(lines[i] ?? "")) {
        code.push(lines[i] ?? "");
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: "code", text: code.join("\n") });
      continue;
    }
    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      blocks.push({
        type: "heading",
        level: (heading[1]?.length ?? 1) as 1 | 2 | 3 | 4,
        text: stripInlineMarkdown((heading[2] ?? "").trim()),
      });
      i++;
      continue;
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length) {
        const match = /^\s*[-*+]\s+(.*)$/.exec(lines[i] ?? "");
        if (!match) break;
        items.push(stripInlineMarkdown((match[1] ?? "").trim()));
        i++;
      }
      blocks.push({ type: "list", ordered: false, items });
      continue;
    }
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length) {
        const match = /^\s*\d+[.)]\s+(.*)$/.exec(lines[i] ?? "");
        if (!match) break;
        items.push(stripInlineMarkdown((match[1] ?? "").trim()));
        i++;
      }
      blocks.push({ type: "list", ordered: true, items });
      continue;
    }
    const paragraph: string[] = [line];
    i++;
    while (i < lines.length) {
      const next = lines[i] ?? "";
      if (
        !next.trim() ||
        /^#{1,4}\s+/.test(next) ||
        /^\s*[-*+]\s+/.test(next) ||
        /^\s*\d+[.)]\s+/.test(next) ||
        /^```/.test(next)
      ) {
        break;
      }
      paragraph.push(next);
      i++;
    }
    blocks.push({ type: "paragraph", text: stripInlineMarkdown(paragraph.join("\n").trim()) });
  }
  return blocks;
}

/** Escaped, formatted rendering for AI markdown with a clean pre-wrapped prose fallback. */
export function AiMarkdown({ content, className }: { content: string; className?: string }) {
  const blocks = parseAiMarkdown(content);
  if (blocks.length === 0) return null;
  return (
    <div data-ai-markdown className={cn("flex flex-col gap-2 text-sm/6 text-foreground/90", className)}>
      {blocks.map((block, index) => {
        switch (block.type) {
          case "heading": {
            const Tag = block.level === 1 ? "h3" : "h4";
            return (
              <Tag
                key={index}
                className={cn(
                  "font-semibold tracking-[-0.01em] text-foreground",
                  block.level <= 2 ? "text-sm" : "text-xs tracking-wide text-muted-foreground uppercase",
                )}
              >
                {block.text}
              </Tag>
            );
          }
          case "list":
            return block.ordered ? (
              <ol key={index} className="flex list-decimal flex-col gap-1 pl-5">
                {block.items.map((item, itemIndex) => (
                  <li key={itemIndex}>{item}</li>
                ))}
              </ol>
            ) : (
              <ul key={index} className="flex list-disc flex-col gap-1 pl-5">
                {block.items.map((item, itemIndex) => (
                  <li key={itemIndex}>{item}</li>
                ))}
              </ul>
            );
          case "code":
            return (
              <pre
                key={index}
                className="overflow-x-auto rounded-md bg-muted/60 px-3 py-2 font-mono text-xs whitespace-pre-wrap text-foreground/90"
              >
                {block.text}
              </pre>
            );
          default:
            return (
              <p key={index} className="whitespace-pre-wrap">
                {block.text}
              </p>
            );
        }
      })}
    </div>
  );
}

function asRecord(json: string): Record<string, unknown> | null {
  const trimmed = json?.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function stringValue(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function textValue(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    return (
      stringValue(obj.summary) ||
      stringValue(obj.text) ||
      stringValue(obj.description) ||
      stringValue(obj.cause) ||
      stringValue(obj.title)
    );
  }
  return "";
}

function listItems(value: unknown): string[] {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string") {
      const trimmed = item.trim();
      if (trimmed) out.push(trimmed);
    } else if (typeof item === "number" && Number.isFinite(item)) {
      out.push(String(item));
    } else if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const primary =
        stringValue(obj.title) ||
        stringValue(obj.label) ||
        stringValue(obj.source) ||
        stringValue(obj.text) ||
        stringValue(obj.description) ||
        stringValue(obj.summary) ||
        stringValue(obj.step) ||
        stringValue(obj.event) ||
        stringValue(obj.message);
      const secondary =
        stringValue(obj.detail) ||
        stringValue(obj.details) ||
        stringValue(obj.reason) ||
        stringValue(obj.note);
      const text = primary && secondary ? `${primary}: ${secondary}` : primary || secondary;
      if (text) {
        out.push(text);
      } else {
        try {
          out.push(JSON.stringify(item));
        } catch {
          // Ignore unserializable structured entries.
        }
      }
    }
  }
  return out;
}

interface BriefStructured {
  probableCause: string;
  evidence: string[];
  nextSteps: string[];
}

function parseBriefStructured(json: string): BriefStructured | null {
  const obj = asRecord(json);
  if (!obj) return null;
  const probableCause = textValue(obj.probable_cause) || textValue(obj.probableCause);
  const evidence = listItems(obj.evidence);
  const nextSteps = listItems(obj.next_steps).length ? listItems(obj.next_steps) : listItems(obj.nextSteps);
  if (!probableCause && evidence.length === 0 && nextSteps.length === 0) return null;
  return { probableCause, evidence, nextSteps };
}

interface SnapshotStructured {
  summary: string;
  findings: string[];
  nextSteps: string[];
}

function parseSnapshotStructured(json: string): SnapshotStructured | null {
  const obj = asRecord(json);
  if (!obj) return null;
  const summary = textValue(obj.summary) || textValue(obj.analysis) || textValue(obj.overview);
  const findings = listItems(obj.findings ?? obj.observations ?? obj.anomalies ?? obj.details);
  const nextSteps = listItems(obj.next_steps ?? obj.nextSteps ?? obj.recommended_actions);
  if (!summary && findings.length === 0 && nextSteps.length === 0) return null;
  return { summary, findings, nextSteps };
}

interface PostmortemStructured {
  mtta: string;
  mttr: string;
  rootCause: string;
  timeline: string[];
  followUps: string[];
}

function durationValue(value: unknown, locale: Locale): string {
  if (typeof value === "number" && Number.isFinite(value)) return duration(value, locale);
  if (typeof value === "string") return value.trim();
  return "";
}

function formatTimelineItem(item: unknown, locale: Locale): string {
  if (typeof item === "string") return item.trim();
  if (!item || typeof item !== "object" || Array.isArray(item)) return "";
  const obj = item as Record<string, unknown>;
  const rawTime = obj.at_ms ?? obj.time_ms ?? obj.timestamp_ms ?? obj.created_at_ms;
  const when =
    typeof rawTime === "number" && Number.isFinite(rawTime)
      ? fullTime(rawTime, locale)
      : stringValue(obj.time) || stringValue(obj.at);
  const text =
    stringValue(obj.text) ||
    stringValue(obj.description) ||
    stringValue(obj.event) ||
    stringValue(obj.title) ||
    stringValue(obj.message) ||
    stringValue(obj.summary);
  if (when && text) return `${when} — ${text}`;
  return when || text;
}

function parsePostmortemStructured(json: string, locale: Locale): PostmortemStructured | null {
  const obj = asRecord(json);
  if (!obj) return null;
  const mtta = durationValue(obj.mtta_ms ?? obj.mtta, locale);
  const mttr = durationValue(obj.mttr_ms ?? obj.mttr, locale);
  const rootCause =
    textValue(obj.root_cause) || textValue(obj.rootCause) || textValue(obj.probable_cause) || textValue(obj.summary);
  const rawTimeline = obj.timeline ?? obj.events;
  const timeline = Array.isArray(rawTimeline)
    ? rawTimeline.map((item) => formatTimelineItem(item, locale)).filter(Boolean)
    : listItems(rawTimeline);
  const followUps = listItems(obj.follow_ups ?? obj.followUps ?? obj.followups ?? obj.action_items);
  if (!mtta && !mttr && !rootCause && timeline.length === 0 && followUps.length === 0) return null;
  return { mtta, mttr, rootCause, timeline, followUps };
}

// ---------------------------------------------------------------------------
// Shared card chrome
// ---------------------------------------------------------------------------

function ArtifactStatusPill({ artifact }: { artifact: AiArtifact }) {
  const { locale } = useI18n();
  if (artifact.status === "Pending" || artifact.status === "Running") {
    return (
      <Badge variant="outline" data-ai-status={artifact.status} className="gap-1.5 border-primary/25 text-primary">
        <Loader2Icon className="size-3 animate-spin" aria-hidden="true" />
        {artifact.status}
      </Badge>
    );
  }
  if (artifact.status === "Failed") {
    return (
      <Badge variant="warning" data-ai-status="Failed" className="gap-1.5">
        <AlertTriangleIcon className="size-3" aria-hidden="true" />
        Failed
      </Badge>
    );
  }
  return (
    <Badge
      variant="outline"
      data-ai-status="Ready"
      className="gap-1.5 font-mono text-[10px] tracking-wide text-muted-foreground uppercase"
    >
      <span className="size-1.5 rounded-full bg-ok" aria-hidden="true" />
      <span>Ready</span>
      <time
        dateTime={new Date(artifact.updated_at_ms).toISOString()}
        title={fullTime(artifact.updated_at_ms, locale)}
        className="tabular-nums normal-case"
      >
        {time(artifact.updated_at_ms, locale)}
      </time>
    </Badge>
  );
}

function InlineError({ message }: { message: string }) {
  if (!message) return null;
  return (
    <p
      role="alert"
      className="rounded-md border border-destructive/20 bg-destructive/5 px-3 py-2 text-xs text-destructive/90"
    >
      {message}
    </p>
  );
}

function SectionBlock({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <h3 className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">{title}</h3>
      {children}
    </div>
  );
}

function CardHeader({
  icon,
  title,
  artifact,
  actions,
}: {
  icon: ReactNode;
  title: string;
  artifact?: AiArtifact;
  actions?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
      <div className="flex min-w-0 items-center gap-2.5">
        <span className="grid size-8 shrink-0 place-items-center rounded-md bg-primary/8 text-primary" aria-hidden="true">
          {icon}
        </span>
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="text-sm font-semibold">{title}</h2>
          {artifact && <ArtifactStatusPill artifact={artifact} />}
        </div>
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Artifact bodies
// ---------------------------------------------------------------------------

function RunningArtifact({ label }: { label: string }) {
  return (
    <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
      <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" />
      {label}
    </p>
  );
}

function FailedArtifact({ error, fallback }: { error: string; fallback: string }) {
  return (
    <p className="flex items-start gap-2 text-sm text-muted-foreground">
      <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
      <span>{error || fallback}</span>
    </p>
  );
}

function BriefArtifactBody({ artifact }: { artifact: AiArtifact }) {
  if (artifact.status === "Pending" || artifact.status === "Running") {
    return <RunningArtifact label={artifact.status === "Pending" ? "Brief queued…" : "Writing brief…"} />;
  }
  if (artifact.status === "Failed") {
    return <FailedArtifact error={artifact.error} fallback="The brief could not be generated." />;
  }
  const structured = parseBriefStructured(artifact.structured_json);
  const markdown = artifact.content_markdown.trim();
  return (
    <div className="flex flex-col gap-4">
      {structured && (
        <div className="flex flex-col gap-3">
          {structured.probableCause && (
            <SectionBlock title="Probable cause">
              <p className="text-sm/6 whitespace-pre-wrap text-foreground/90">{structured.probableCause}</p>
            </SectionBlock>
          )}
          {structured.evidence.length > 0 && (
            <SectionBlock title="Evidence">
              <ul className="flex list-disc flex-col gap-1 pl-5 text-sm/6 text-foreground/90">
                {structured.evidence.map((item, index) => (
                  <li key={index}>{item}</li>
                ))}
              </ul>
            </SectionBlock>
          )}
          {structured.nextSteps.length > 0 && (
            <SectionBlock title="Next steps">
              <ol className="flex list-decimal flex-col gap-1 pl-5 text-sm/6 text-foreground/90">
                {structured.nextSteps.map((item, index) => (
                  <li key={index}>{item}</li>
                ))}
              </ol>
            </SectionBlock>
          )}
        </div>
      )}
      {markdown && <AiMarkdown content={artifact.content_markdown} />}
      {!structured && !markdown && <p className="text-sm text-muted-foreground">No brief content yet.</p>}
    </div>
  );
}

function SnapshotArtifactBody({ artifact }: { artifact: AiArtifact }) {
  if (artifact.status === "Pending" || artifact.status === "Running") {
    return <RunningArtifact label={artifact.status === "Pending" ? "Analyze queued…" : "Analyzing snapshot…"} />;
  }
  if (artifact.status === "Failed") {
    return <FailedArtifact error={artifact.error} fallback="The snapshot could not be analyzed." />;
  }
  const structured = parseSnapshotStructured(artifact.structured_json);
  const markdown = artifact.content_markdown.trim();
  return (
    <div className="flex flex-col gap-4">
      {structured && (
        <div className="flex flex-col gap-3">
          {structured.summary && (
            <SectionBlock title="Summary">
              <p className="text-sm/6 whitespace-pre-wrap text-foreground/90">{structured.summary}</p>
            </SectionBlock>
          )}
          {structured.findings.length > 0 && (
            <SectionBlock title="Observations">
              <ul className="flex list-disc flex-col gap-1 pl-5 text-sm/6 text-foreground/90">
                {structured.findings.map((item, index) => (
                  <li key={index}>{item}</li>
                ))}
              </ul>
            </SectionBlock>
          )}
          {structured.nextSteps.length > 0 && (
            <SectionBlock title="Next steps">
              <ol className="flex list-decimal flex-col gap-1 pl-5 text-sm/6 text-foreground/90">
                {structured.nextSteps.map((item, index) => (
                  <li key={index}>{item}</li>
                ))}
              </ol>
            </SectionBlock>
          )}
        </div>
      )}
      {markdown && <AiMarkdown content={artifact.content_markdown} />}
      {!structured && !markdown && <p className="text-sm text-muted-foreground">No snapshot analysis yet.</p>}
    </div>
  );
}

function PostmortemArtifactBody({ artifact }: { artifact: AiArtifact }) {
  const { locale } = useI18n();
  if (artifact.status === "Pending" || artifact.status === "Running") {
    return <RunningArtifact label={artifact.status === "Pending" ? "Postmortem queued…" : "Writing postmortem…"} />;
  }
  if (artifact.status === "Failed") {
    return <FailedArtifact error={artifact.error} fallback="The postmortem could not be generated." />;
  }
  const structured = parsePostmortemStructured(artifact.structured_json, locale);
  const markdown = artifact.content_markdown.trim();
  return (
    <div className="flex flex-col gap-4">
      {structured && (
        <div className="flex flex-col gap-3">
          {(structured.mtta || structured.mttr) && (
            <dl className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
              {structured.mtta && (
                <div className="flex items-baseline gap-2">
                  <dt className="text-xs text-muted-foreground">MTTA</dt>
                  <dd className="font-medium tabular-nums">{structured.mtta}</dd>
                </div>
              )}
              {structured.mttr && (
                <div className="flex items-baseline gap-2">
                  <dt className="text-xs text-muted-foreground">MTTR</dt>
                  <dd className="font-medium tabular-nums">{structured.mttr}</dd>
                </div>
              )}
            </dl>
          )}
          {structured.rootCause && (
            <SectionBlock title="Root cause">
              <p className="text-sm/6 whitespace-pre-wrap text-foreground/90">{structured.rootCause}</p>
            </SectionBlock>
          )}
          {structured.timeline.length > 0 && (
            <SectionBlock title="Timeline">
              <ul className="flex flex-col gap-1.5 pl-1 text-sm/6 text-foreground/90">
                {structured.timeline.map((item, index) => (
                  <li key={index} className="border-l-2 border-border pl-3">
                    {item}
                  </li>
                ))}
              </ul>
            </SectionBlock>
          )}
          {structured.followUps.length > 0 && (
            <SectionBlock title="Follow-ups">
              <ul className="flex list-disc flex-col gap-1 pl-5 text-sm/6 text-foreground/90">
                {structured.followUps.map((item, index) => (
                  <li key={index}>{item}</li>
                ))}
              </ul>
            </SectionBlock>
          )}
        </div>
      )}
      {markdown && <AiMarkdown content={artifact.content_markdown} />}
      {!structured && !markdown && <p className="text-sm text-muted-foreground">No postmortem content yet.</p>}
    </div>
  );
}

function hasSnapshotEvidence(incident: Incident): boolean {
  return incident.evidence_refs.some(
    (ref) =>
      /snapshot/i.test(ref.kind) ||
      /snapshot/i.test(ref.id) ||
      /snapshot/i.test(ref.local_path ?? ""),
  );
}

// ---------------------------------------------------------------------------
// Incident AI Brief, Snapshot Analysis, and Postmortem surfaces
// ---------------------------------------------------------------------------

export function IncidentAiBrief({ incident }: { incident: Incident }) {
  const { t } = useI18n();
  const query = useIncidentAiBrief(incident.id);
  const refresh = useRefreshIncidentAiBrief(incident.id);
  const analyze = useAnalyzeIncidentSnapshot(incident.id);
  const postmortem = useGenerateIncidentPostmortem(incident.id);
  const canWrite = useCan("incidents:write");
  const noPermission = t("kit.noPermission", { scope: "incidents:write" });

  // AI is optional: unconfigured or offline servers degrade to nothing without error chrome.
  if (query.error || query.isError) return null;
  const data = query.data;
  if (!data) return null;

  const brief = data.brief ?? undefined;
  const snapshot = data.snapshot_analysis ?? undefined;
  const postmortemArtifact = data.postmortem ?? undefined;

  if (!data.enabled && !brief && !snapshot && !postmortemArtifact) return null;

  const showBrief = data.enabled || Boolean(brief);
  const showSnapshot = Boolean(snapshot) || (hasSnapshotEvidence(incident) && canWrite);
  const closed = incident.status === "Resolved" || incident.status === "FalseAlarm";
  const showPostmortem = Boolean(postmortemArtifact) || closed;

  if (!showBrief && !showSnapshot && !showPostmortem) return null;

  return (
    <div data-ai-brief className="flex flex-col gap-4">
      {showBrief && (
        <section data-ai-card="brief" className="rounded-lg border bg-card">
          <CardHeader
            icon={<SparklesIcon className="size-4" aria-hidden="true" />}
            title="AI Brief"
            artifact={brief}
            actions={
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!canWrite || refresh.isPending}
                title={canWrite ? undefined : noPermission}
                onClick={() => refresh.mutate({})}
              >
                <RefreshCwIcon
                  data-icon="inline-start"
                  className={cn(refresh.isPending && "animate-spin")}
                  aria-hidden="true"
                />
                Refresh
              </Button>
            }
          />
          <div className="flex flex-col gap-3 p-4">
            {brief ? (
              <BriefArtifactBody artifact={brief} />
            ) : (
              <p className="text-sm text-muted-foreground">
                {data.enabled
                  ? "No brief has been generated for this incident yet."
                  : "No brief content is available for this incident."}
              </p>
            )}
            {!canWrite && !brief && <p className="text-xs text-muted-foreground">{noPermission}</p>}
            {refresh.error && <InlineError message={refresh.error.message} />}
          </div>
        </section>
      )}

      {showSnapshot && (
        <section data-ai-card="snapshot" className="rounded-lg border bg-card">
          <CardHeader
            icon={<ScanSearchIcon className="size-4" aria-hidden="true" />}
            title="Snapshot Analysis"
            artifact={snapshot}
            actions={
              canWrite ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={analyze.isPending}
                  onClick={() => analyze.mutate({})}
                >
                  <ScanSearchIcon
                    data-icon="inline-start"
                    className={cn(analyze.isPending && "animate-pulse")}
                    aria-hidden="true"
                  />
                  Analyze Snapshot
                </Button>
              ) : null
            }
          />
          <div className="flex flex-col gap-3 p-4">
            {snapshot ? (
              <SnapshotArtifactBody artifact={snapshot} />
            ) : (
              <p className="text-sm text-muted-foreground">
                Optionally analyze the attached camera snapshot for visual context.
              </p>
            )}
            {analyze.error && <InlineError message={analyze.error.message} />}
          </div>
        </section>
      )}

      {showPostmortem && (
        <section data-ai-card="postmortem" className="rounded-lg border bg-card">
          <CardHeader
            icon={<FileTextIcon className="size-4" aria-hidden="true" />}
            title="Postmortem"
            artifact={postmortemArtifact}
            actions={
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!canWrite || postmortem.isPending}
                title={canWrite ? undefined : noPermission}
                onClick={() => postmortem.mutate({})}
              >
                <RefreshCwIcon
                  data-icon="inline-start"
                  className={cn(postmortem.isPending && "animate-spin")}
                  aria-hidden="true"
                />
                {postmortemArtifact ? "Regenerate" : "Generate Postmortem"}
              </Button>
            }
          />
          <div className="flex flex-col gap-3 p-4">
            {postmortemArtifact ? (
              <PostmortemArtifactBody artifact={postmortemArtifact} />
            ) : (
              <p className="text-sm text-muted-foreground">
                Generate a postmortem with MTTA/MTTR, timeline, root cause, and follow-ups.
              </p>
            )}
            {!canWrite && !postmortemArtifact && <p className="text-xs text-muted-foreground">{noPermission}</p>}
            {postmortem.error && <InlineError message={postmortem.error.message} />}
          </div>
        </section>
      )}
    </div>
  );
}
