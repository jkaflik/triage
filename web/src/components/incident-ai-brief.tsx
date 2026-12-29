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
import { Skeleton } from "@/components/ui/skeleton";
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
  | { type: "list"; ordered: boolean; start: number; items: string[] }
  | { type: "code"; text: string };

const FENCE = /^\s*```/;
const HEADING = /^(#{1,4})\s+(.*)$/;
const BULLET = /^\s*[-*+]\s+(.*)$/;
const NUMBERED = /^\s*(\d+)[.)]\s+(.*)$/;
/** A bold lead-in such as `**Likely root cause:** …`, or a line that is only bold text. */
const LEAD_LABEL = /^\*\*([^*\n]{1,60}?)\s*(?::\s*\*\*|\*\*\s*:|\*\*(?=\s*(?:\n|$)))\s*/;

/** Small, dependency-free markdown block parser. Block text keeps its inline markers for `AiInline`. */
export function parseAiMarkdown(content: string): MarkdownBlock[] {
  const lines = content.replace(/\r\n?/g, "\n").split("\n");
  const blocks: MarkdownBlock[] = [];
  let i = 0;

  /** Collects items across blank lines and joins indented continuation lines to their item. */
  const takeItems = (match: (line: string) => string | null): string[] => {
    const items: string[] = [];
    while (i < lines.length) {
      const line = lines[i] ?? "";
      const item = match(line);
      if (item !== null) {
        items.push(item.trim());
        i++;
        continue;
      }
      if (!line.trim()) {
        let next = i + 1;
        while (next < lines.length && !(lines[next] ?? "").trim()) next++;
        if (match(lines[next] ?? "") === null) break;
        i = next;
        continue;
      }
      if (!/^\s{2,}\S/.test(line) || BULLET.test(line) || NUMBERED.test(line) || FENCE.test(line)) break;
      items[items.length - 1] += ` ${line.trim()}`;
      i++;
    }
    return items;
  };

  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (!line.trim()) {
      i++;
      continue;
    }
    if (FENCE.test(line)) {
      const code: string[] = [];
      i++;
      while (i < lines.length && !FENCE.test(lines[i] ?? "")) {
        code.push(lines[i] ?? "");
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ type: "code", text: code.join("\n") });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({
        type: "heading",
        level: (heading[1]?.length ?? 1) as 1 | 2 | 3 | 4,
        text: (heading[2] ?? "").trim(),
      });
      i++;
      continue;
    }
    if (BULLET.test(line)) {
      blocks.push({ type: "list", ordered: false, start: 1, items: takeItems((l) => BULLET.exec(l)?.[1] ?? null) });
      continue;
    }
    const numbered = NUMBERED.exec(line);
    if (numbered) {
      blocks.push({
        type: "list",
        ordered: true,
        start: Number(numbered[1]),
        items: takeItems((l) => NUMBERED.exec(l)?.[2] ?? null),
      });
      continue;
    }
    const paragraph: string[] = [line];
    i++;
    while (i < lines.length) {
      const next = lines[i] ?? "";
      if (
        !next.trim() ||
        HEADING.test(next) ||
        BULLET.test(next) ||
        NUMBERED.test(next) ||
        FENCE.test(next) ||
        LEAD_LABEL.test(next)
      ) {
        break;
      }
      paragraph.push(next);
      i++;
    }
    blocks.push({ type: "paragraph", text: paragraph.join("\n").trim() });
  }
  return blocks;
}

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_]/.test(ch);
}

/**
 * Single-pass strictly linear-time O(n) inline Markdown scanner (code spans, bold, italic, non-clickable links).
 * Uses pre-indexed backtick runs and monotonic delimiter cursors so adversarial inputs (e.g. thousands of
 * unmatched brackets or distinct-length backtick runs) never degrade to quadratic scanning.
 * Underscore and single-star emphasis require word boundaries so identifiers like `pg_pool_timeout`
 * and globs like `*.log` remain intact.
 */
function renderInline(text: string, depth = 0): ReactNode[] {
  if (!text || depth > 8) return text ? [text] : [];
  const nodes: ReactNode[] = [];
  const len = text.length;
  let plainStart = 0;
  let i = 0;

  // Pre-index all backtick runs in one O(n) pass so every code-span lookup is O(1) amortized.
  let backtickRuns: Map<number, number[]> | null = null;
  let backtickCursors: Map<number, number> | null = null;
  if (text.includes("`")) {
    backtickRuns = new Map();
    backtickCursors = new Map();
    let p = 0;
    while (p < len) {
      if (text[p] === "`") {
        let q = p;
        while (q < len && text[q] === "`") q++;
        const runLen = q - p;
        let list = backtickRuns.get(runLen);
        if (!list) {
          list = [];
          backtickRuns.set(runLen, list);
          backtickCursors.set(runLen, 0);
        }
        list.push(p);
        p = q;
      } else {
        p++;
      }
    }
  }

  // Monotonic cursors guarantee each character is scanned at most once per delimiter type.
  let lineIndex = 0;
  let lineEnd = text.indexOf("\n");
  if (lineEnd === -1) lineEnd = len;
  let nextCloseBracket = -1;
  let nextCloseParen = -1;
  let failedDoubleStar = false;
  let failedDoubleUnder = false;
  let failedSingleStarLine = -1;
  let failedSingleUnderLine = -1;

  const advanceLineEnd = (pos: number) => {
    if (pos >= lineEnd && lineEnd < len) {
      const nextNl = text.indexOf("\n", pos);
      lineEnd = nextNl === -1 ? len : nextNl;
    }
  };

  const flushPlain = (end: number) => {
    if (end > plainStart) nodes.push(text.slice(plainStart, end));
  };

  while (i < len) {
    const ch = text[i];

    if (ch === "\n") {
      lineIndex++;
      i++;
      const nextNl = text.indexOf("\n", i);
      lineEnd = nextNl === -1 ? len : nextNl;
      continue;
    }

    // Inline code span: exact matching run of N backticks on the same line.
    if (ch === "`" && backtickRuns && backtickCursors) {
      let tickEnd = i;
      while (tickEnd < len && text[tickEnd] === "`") tickEnd++;
      const tickLen = tickEnd - i;
      const runs = backtickRuns.get(tickLen);
      if (runs) {
        let cursor = backtickCursors.get(tickLen) ?? 0;
        while (cursor < runs.length && runs[cursor]! <= i) cursor++;
        backtickCursors.set(tickLen, cursor);
        const closeStart = cursor < runs.length ? runs[cursor]! : -1;
        if (closeStart > tickEnd && closeStart < lineEnd) {
          const code = text.slice(tickEnd, closeStart);
          flushPlain(i);
          nodes.push(
            <code
              key={`c-${i}`}
              className="rounded-sm border border-border/70 bg-muted/70 box-decoration-clone px-1 py-px font-mono text-[0.84em] break-words [overflow-wrap:anywhere] text-foreground"
            >
              {code.trim()}
            </code>,
          );
          i = closeStart + tickLen;
          plainStart = i;
          continue;
        }
      }
      // Consume the entire unmatched backtick run at once.
      i = tickEnd;
      continue;
    }

    // Strong emphasis: **...**
    if (ch === "*" && text[i + 1] === "*" && !failedDoubleStar) {
      const next = text[i + 2];
      if (next && !/\s/.test(next)) {
        const close = text.indexOf("**", i + 2);
        if (close > i + 2) {
          flushPlain(i);
          nodes.push(
            <strong key={`bs-${i}`} className="font-semibold text-foreground">
              {renderInline(text.slice(i + 2, close), depth + 1)}
            </strong>,
          );
          i = close + 2;
          plainStart = i;
          advanceLineEnd(i);
          continue;
        }
        failedDoubleStar = true;
      }
    }

    // Strong emphasis: __...__ (word-boundary guarded so identifiers stay intact)
    if (ch === "_" && text[i + 1] === "_" && !failedDoubleUnder && !isWordChar(text[i - 1])) {
      const next = text[i + 2];
      if (next && !/\s/.test(next)) {
        let search = i + 2;
        let close = -1;
        while (search < len) {
          const candidate = text.indexOf("__", search);
          if (candidate === -1) break;
          if (!isWordChar(text[candidate + 2])) {
            close = candidate;
            break;
          }
          search = candidate + 2;
        }
        if (close > i + 2) {
          flushPlain(i);
          nodes.push(
            <strong key={`bu-${i}`} className="font-semibold text-foreground">
              {renderInline(text.slice(i + 2, close), depth + 1)}
            </strong>,
          );
          i = close + 2;
          plainStart = i;
          advanceLineEnd(i);
          continue;
        }
        failedDoubleUnder = true;
      }
    }

    // Italic emphasis: *...* (single line, word-boundary guarded)
    if (
      ch === "*" &&
      text[i + 1] !== "*" &&
      failedSingleStarLine !== lineIndex &&
      !isWordChar(text[i - 1]) &&
      text[i - 1] !== "*"
    ) {
      const next = text[i + 1];
      if (next && !/\s/.test(next) && next !== "*") {
        const searchEnd = lineEnd;
        let search = i + 1;
        let close = -1;
        while (search < searchEnd) {
          const candidate = text.indexOf("*", search);
          if (candidate === -1 || candidate >= searchEnd) break;
          const prevChar = text[candidate - 1];
          const afterChar = text[candidate + 1];
          if (prevChar && !/\s/.test(prevChar) && prevChar !== "*" && !isWordChar(afterChar) && afterChar !== "*") {
            close = candidate;
            break;
          }
          search = candidate + 1;
        }
        if (close > i + 1) {
          flushPlain(i);
          nodes.push(<em key={`es-${i}`}>{renderInline(text.slice(i + 1, close), depth + 1)}</em>);
          i = close + 1;
          plainStart = i;
          continue;
        }
        failedSingleStarLine = lineIndex;
      }
    }

    // Italic emphasis: _..._ (single line, word-boundary guarded so snake_case stays intact)
    if (
      ch === "_" &&
      text[i + 1] !== "_" &&
      failedSingleUnderLine !== lineIndex &&
      !isWordChar(text[i - 1])
    ) {
      const next = text[i + 1];
      if (next && !/\s/.test(next) && next !== "_") {
        const searchEnd = lineEnd;
        let search = i + 1;
        let close = -1;
        while (search < searchEnd) {
          const candidate = text.indexOf("_", search);
          if (candidate === -1 || candidate >= searchEnd) break;
          const prevChar = text[candidate - 1];
          const afterChar = text[candidate + 1];
          if (prevChar && !/\s/.test(prevChar) && prevChar !== "_" && !isWordChar(afterChar)) {
            close = candidate;
            break;
          }
          search = candidate + 1;
        }
        if (close > i + 1) {
          flushPlain(i);
          nodes.push(<em key={`eu-${i}`}>{renderInline(text.slice(i + 1, close), depth + 1)}</em>);
          i = close + 1;
          plainStart = i;
          continue;
        }
        failedSingleUnderLine = lineIndex;
      }
    }

    // Non-clickable link or image: [label](url) or ![label](url)
    if (ch === "[" || (ch === "!" && text[i + 1] === "[")) {
      const bracketStart = ch === "!" ? i + 1 : i;
      if (nextCloseBracket <= bracketStart) {
        const found = text.indexOf("]", bracketStart + 1);
        nextCloseBracket = found === -1 ? len : found;
      }
      const labelLimit = Math.min(lineEnd, bracketStart + 1 + 301);
      if (nextCloseBracket > bracketStart + 1 && nextCloseBracket < labelLimit && text[nextCloseBracket + 1] === "(") {
        const urlStart = nextCloseBracket + 2;
        if (nextCloseParen < urlStart) {
          const found = text.indexOf(")", urlStart);
          nextCloseParen = found === -1 ? len : found;
        }
        const urlLimit = Math.min(lineEnd, urlStart + 2001);
        if (nextCloseParen >= urlStart && nextCloseParen < urlLimit) {
          const linkLabel = text.slice(bracketStart + 1, nextCloseBracket);
          const linkUrl = text.slice(urlStart, nextCloseParen);
          flushPlain(i);
          // Model output is untrusted, so a link keeps its label, with the address on hover, and is never clickable.
          nodes.push(
            <span key={`l-${i}`} title={linkUrl}>
              {linkLabel}
            </span>,
          );
          i = nextCloseParen + 1;
          plainStart = i;
          continue;
        }
      }
    }

    i++;
  }

  flushPlain(len);
  return nodes;
}

function AiInline({ text }: { text: string }) {
  return <>{renderInline(text)}</>;
}

function AiList({ items, ordered = false, start = 1 }: { items: string[]; ordered?: boolean; start?: number }) {
  const rows = items.map((item, index) => (
    <li key={index} className="pl-1">
      <AiInline text={item} />
    </li>
  ));
  return ordered ? (
    <ol start={start} className="flex list-decimal flex-col gap-1.5 pl-5 marker:text-muted-foreground">
      {rows}
    </ol>
  ) : (
    <ul className="flex list-disc flex-col gap-1.5 pl-5 marker:text-muted-foreground/70">{rows}</ul>
  );
}

function AiBlocks({ blocks }: { blocks: MarkdownBlock[] }) {
  return blocks.map((block, index) => {
    switch (block.type) {
      case "heading": {
        const Tag = block.level === 1 ? "h3" : "h4";
        return (
          <Tag
            key={index}
            className={cn(
              "font-semibold tracking-[-0.01em] text-foreground not-first:mt-1.5",
              block.level === 1 ? "text-base/6" : "text-sm/6",
            )}
          >
            <AiInline text={block.text} />
          </Tag>
        );
      }
      case "list":
        return <AiList key={index} items={block.items} ordered={block.ordered} start={block.start} />;
      case "code":
        return (
          <pre
            key={index}
            className="overflow-x-auto rounded-md border bg-muted/50 px-3 py-2 font-mono text-xs/5 whitespace-pre-wrap text-foreground/90"
          >
            {block.text}
          </pre>
        );
      default:
        return (
          <p key={index} className="break-words [overflow-wrap:anywhere] whitespace-pre-wrap">
            <AiInline text={block.text} />
          </p>
        );
    }
  });
}

/** Formats AI markdown as escaped React nodes, never raw HTML. */
export function AiMarkdown({ content, className }: { content: string; className?: string }) {
  const blocks = parseAiMarkdown(content);
  if (blocks.length === 0) return null;
  return (
    <div
      data-ai-markdown
      className={cn("flex min-w-0 flex-col gap-2.5 text-sm/6 break-words [overflow-wrap:anywhere] text-foreground/90", className)}
    >
      <AiBlocks blocks={blocks} />
    </div>
  );
}

interface MarkdownSection {
  label: string;
  blocks: MarkdownBlock[];
}

/** Unwraps outer paired bold/code delimiters and trailing colons without mangling snake_case identifiers. */
function normalizeSectionHeading(raw: string): string {
  let text = raw.trim();
  for (const [open, close] of [
    ["**", "**"],
    ["__", "__"],
    ["`", "`"],
  ] as const) {
    if (text.length > open.length + close.length && text.startsWith(open) && text.endsWith(close)) {
      const inner = text.slice(open.length, -close.length);
      if (!inner.includes(open)) {
        text = inner.trim();
      }
    }
  }
  return text.replace(/:\s*$/, "").trim();
}

/** Splits a document at `## headings` and `**Lead labels:**`, so each part can be found at a glance. */
function groupSections(blocks: MarkdownBlock[]): MarkdownSection[] {
  const sections: MarkdownSection[] = [];
  for (const block of blocks) {
    if (block.type === "heading" && block.level === 2) {
      sections.push({ label: normalizeSectionHeading(block.text), blocks: [] });
      continue;
    }
    const lead = block.type === "paragraph" ? LEAD_LABEL.exec(block.text) : null;
    if (block.type === "paragraph" && lead) {
      const rest = block.text.slice(lead[0].length).trim();
      sections.push({ label: (lead[1] ?? "").trim(), blocks: rest ? [{ type: "paragraph", text: rest }] : [] });
      continue;
    }
    const current = sections[sections.length - 1];
    if (!current || (block.type === "heading" && block.level === 1)) sections.push({ label: "", blocks: [block] });
    else current.blocks.push(block);
  }
  return sections;
}

/** One labelled row of an artifact: label beside the text when there is room, above it when there is not. */
function SectionBlock({ title, children }: { title?: string; children: ReactNode }) {
  const body = (
    <div className="flex max-w-[75ch] min-w-0 flex-col gap-2.5 text-sm/6 break-words [overflow-wrap:anywhere] text-foreground/90">
      {children}
    </div>
  );
  if (!title) return <div className="py-4">{body}</div>;
  return (
    <div className="grid gap-x-6 gap-y-1 py-4 @2xl:grid-cols-[11rem_minmax(0,1fr)]">
      <h3 className="text-sm/6 font-medium break-words [overflow-wrap:anywhere] text-muted-foreground">
        <AiInline text={title} />
      </h3>
      {body}
    </div>
  );
}

function MarkdownSections({ content }: { content: string }) {
  return (
    <div data-ai-markdown className="divide-y">
      {groupSections(parseAiMarkdown(content)).map((section, index) => (
        <SectionBlock key={index} title={section.label}>
          <AiBlocks blocks={section.blocks} />
        </SectionBlock>
      ))}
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
  const { t } = useI18n();
  if (artifact.status === "Pending" || artifact.status === "Running") {
    return (
      <Badge variant="outline" data-ai-status={artifact.status} className="gap-1.5 text-muted-foreground">
        <Loader2Icon className="size-3 animate-spin" aria-hidden="true" />
        {artifact.status === "Pending" ? t("ai.brief.statusPending") : t("ai.brief.statusRunning")}
      </Badge>
    );
  }
  if (artifact.status === "Failed") {
    return (
      <Badge variant="warning" data-ai-status="Failed">
        <AlertTriangleIcon aria-hidden="true" />
        {t("ai.brief.statusFailed")}
      </Badge>
    );
  }
  return (
    <Badge variant="outline" data-ai-status="Ready" className="gap-1.5 text-muted-foreground">
      <span className="size-1.5 rounded-full bg-ok" aria-hidden="true" />
      <span>{t("ai.brief.statusReady")}</span>
    </Badge>
  );
}

function InlineError({ message }: { message: string }) {
  if (!message) return null;
  return (
    <p
      role="alert"
      className="mb-4 rounded-md border border-destructive/20 bg-destructive/5 px-3 py-2 text-xs text-destructive"
    >
      {message}
    </p>
  );
}

function CardHeader({
  icon,
  title,
  description,
  artifact,
  auto,
  actions,
}: {
  icon: ReactNode;
  title: string;
  /** Shown until there is a finished artifact with a time of its own. */
  description: string;
  artifact?: AiArtifact;
  auto?: boolean;
  actions?: ReactNode;
}) {
  const { locale, t } = useI18n();
  const finished = artifact && (artifact.status === "Ready" || artifact.status === "Failed");
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3 border-b px-5 py-3.5">
      <div className="flex min-w-0 items-center gap-3">
        <span
          className="grid size-9 shrink-0 place-items-center rounded-md bg-primary/12 text-ring"
          aria-hidden="true"
        >
          {icon}
        </span>
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h2 className="mr-0.5 text-sm font-semibold">{title}</h2>
            {artifact && <ArtifactStatusPill artifact={artifact} />}
            {auto && (
              <Badge
                variant="outline"
                title={t("ai.brief.autoBadgeTitle")}
                className="text-muted-foreground"
              >
                {t("ai.brief.autoBadge")}
              </Badge>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            {finished ? (
              <>
                {t("ai.brief.updatedPrefix")}
                <time
                  dateTime={new Date(artifact.updated_at_ms).toISOString()}
                  title={fullTime(artifact.updated_at_ms, locale)}
                >
                  {time(artifact.updated_at_ms, locale)}
                </time>
              </>
            ) : (
              description
            )}
          </p>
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
    <div className="flex flex-col gap-4 py-4">
      <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2Icon className="size-3.5 animate-spin" aria-hidden="true" />
        {label}
      </p>
      <div className="flex max-w-[75ch] flex-col gap-2.5" aria-hidden="true">
        <Skeleton className="h-3.5 w-full" />
        <Skeleton className="h-3.5 w-5/6" />
        <Skeleton className="h-3.5 w-2/3" />
      </div>
    </div>
  );
}

function FailedArtifact({ error, fallback }: { error: string; fallback: string }) {
  return (
    <p className="flex items-start gap-2 py-4 text-sm text-muted-foreground">
      <AlertTriangleIcon className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
      <span className="min-w-0 break-words">{error || fallback}</span>
    </p>
  );
}

function EmptyArtifact({ children }: { children: ReactNode }) {
  return <p className="py-4 text-sm text-muted-foreground">{children}</p>;
}

function BriefArtifactBody({ artifact }: { artifact: AiArtifact }) {
  const { t } = useI18n();
  if (artifact.status === "Pending" || artifact.status === "Running") {
    return (
      <RunningArtifact
        label={artifact.status === "Pending" ? t("ai.brief.queued") : t("ai.brief.writing")}
      />
    );
  }
  if (artifact.status === "Failed") {
    return <FailedArtifact error={artifact.error} fallback={t("ai.brief.failedFallback")} />;
  }
  const structured = parseBriefStructured(artifact.structured_json);
  const markdown = artifact.content_markdown.trim();
  return (
    <div className="divide-y">
      {structured && (
        <div className="divide-y">
          {structured.probableCause && (
            <SectionBlock title={t("ai.brief.sectionProbableCause")}>
              <p className="whitespace-pre-wrap">
                <AiInline text={structured.probableCause} />
              </p>
            </SectionBlock>
          )}
          {structured.evidence.length > 0 && (
            <SectionBlock title={t("ai.brief.sectionEvidence")}>
              <AiList items={structured.evidence} />
            </SectionBlock>
          )}
          {structured.nextSteps.length > 0 && (
            <SectionBlock title={t("ai.brief.sectionNextSteps")}>
              <AiList items={structured.nextSteps} ordered />
            </SectionBlock>
          )}
        </div>
      )}
      {markdown && <MarkdownSections content={artifact.content_markdown} />}
      {!structured && !markdown && <EmptyArtifact>{t("ai.brief.emptyContent")}</EmptyArtifact>}
    </div>
  );
}

function SnapshotArtifactBody({ artifact }: { artifact: AiArtifact }) {
  const { t } = useI18n();
  if (artifact.status === "Pending" || artifact.status === "Running") {
    return (
      <RunningArtifact
        label={artifact.status === "Pending" ? t("ai.snapshot.queued") : t("ai.snapshot.running")}
      />
    );
  }
  if (artifact.status === "Failed") {
    return <FailedArtifact error={artifact.error} fallback={t("ai.snapshot.failedFallback")} />;
  }
  const structured = parseSnapshotStructured(artifact.structured_json);
  const markdown = artifact.content_markdown.trim();
  return (
    <div className="divide-y">
      {structured && (
        <div className="divide-y">
          {structured.summary && (
            <SectionBlock title={t("ai.snapshot.sectionSummary")}>
              <p className="whitespace-pre-wrap">
                <AiInline text={structured.summary} />
              </p>
            </SectionBlock>
          )}
          {structured.findings.length > 0 && (
            <SectionBlock title={t("ai.snapshot.sectionObservations")}>
              <AiList items={structured.findings} />
            </SectionBlock>
          )}
          {structured.nextSteps.length > 0 && (
            <SectionBlock title={t("ai.snapshot.sectionNextSteps")}>
              <AiList items={structured.nextSteps} ordered />
            </SectionBlock>
          )}
        </div>
      )}
      {markdown && <MarkdownSections content={artifact.content_markdown} />}
      {!structured && !markdown && <EmptyArtifact>{t("ai.snapshot.emptyContent")}</EmptyArtifact>}
    </div>
  );
}

function PostmortemArtifactBody({ artifact }: { artifact: AiArtifact }) {
  const { locale, t } = useI18n();
  if (artifact.status === "Pending" || artifact.status === "Running") {
    return (
      <RunningArtifact
        label={artifact.status === "Pending" ? t("ai.postmortem.queued") : t("ai.postmortem.writing")}
      />
    );
  }
  if (artifact.status === "Failed") {
    return <FailedArtifact error={artifact.error} fallback={t("ai.postmortem.failedFallback")} />;
  }
  const structured = parsePostmortemStructured(artifact.structured_json, locale);
  const markdown = artifact.content_markdown.trim();
  return (
    <div className="divide-y">
      {structured && (
        <div className="divide-y">
          {(structured.mtta || structured.mttr) && (
            <dl className="flex flex-wrap gap-x-8 gap-y-2 py-4 text-sm">
              {structured.mtta && (
                <div className="flex items-baseline gap-2">
                  <dt className="text-xs text-muted-foreground">{t("ai.postmortem.mtta")}</dt>
                  <dd className="font-medium tabular-nums">{structured.mtta}</dd>
                </div>
              )}
              {structured.mttr && (
                <div className="flex items-baseline gap-2">
                  <dt className="text-xs text-muted-foreground">{t("ai.postmortem.mttr")}</dt>
                  <dd className="font-medium tabular-nums">{structured.mttr}</dd>
                </div>
              )}
            </dl>
          )}
          {structured.rootCause && (
            <SectionBlock title={t("ai.postmortem.sectionRootCause")}>
              <p className="whitespace-pre-wrap">
                <AiInline text={structured.rootCause} />
              </p>
            </SectionBlock>
          )}
          {structured.timeline.length > 0 && (
            <SectionBlock title={t("ai.postmortem.sectionTimeline")}>
              <ul className="flex flex-col gap-1.5">
                {structured.timeline.map((item, index) => (
                  <li key={index} className="border-l-2 border-border pl-3">
                    <AiInline text={item} />
                  </li>
                ))}
              </ul>
            </SectionBlock>
          )}
          {structured.followUps.length > 0 && (
            <SectionBlock title={t("ai.postmortem.sectionFollowUps")}>
              <AiList items={structured.followUps} />
            </SectionBlock>
          )}
        </div>
      )}
      {markdown && <MarkdownSections content={artifact.content_markdown} />}
      {!structured && !markdown && <EmptyArtifact>{t("ai.postmortem.emptyContent")}</EmptyArtifact>}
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
  // Keep stale data visible on transient background refetch errors so the page does not jump.
  const data = query.data;
  if (!data) return null;

  const brief = data.brief ?? undefined;
  const snapshot = data.snapshot_analysis ?? undefined;
  const postmortemArtifact = data.postmortem ?? undefined;

  if (!data.enabled && !brief && !snapshot && !postmortemArtifact) return null;

  const showBrief = data.enabled || Boolean(brief);
  const showSnapshot = Boolean(snapshot) || (Boolean(data.allow_media_evidence) && hasSnapshotEvidence(incident) && canWrite);
  const closed = incident.status === "Resolved" || incident.status === "FalseAlarm";
  const showPostmortem = Boolean(postmortemArtifact) || closed;

  if (!showBrief && !showSnapshot && !showPostmortem) return null;

  return (
    <div data-ai-brief className="flex flex-col gap-4">
      {showBrief && (
        <section data-ai-card="brief" className="@container overflow-hidden rounded-lg border bg-card">
          <CardHeader
            icon={<SparklesIcon className="size-4" aria-hidden="true" />}
            title={t("ai.brief.title")}
            description={t("ai.brief.description")}
            artifact={brief}
            auto={data.auto_investigate}
            actions={
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!canWrite || !data.enabled || refresh.isPending}
                title={canWrite ? undefined : noPermission}
                onClick={() => refresh.mutate({})}
              >
                <RefreshCwIcon
                  data-icon="inline-start"
                  className={cn(refresh.isPending && "animate-spin")}
                  aria-hidden="true"
                />
                {t("ai.brief.refresh")}
              </Button>
            }
          />
          <div className="px-5">
            {brief ? (
              <BriefArtifactBody artifact={brief} />
            ) : (
              <EmptyArtifact>
                {data.enabled ? t("ai.brief.emptyEnabled") : t("ai.brief.emptyDisabled")}
              </EmptyArtifact>
            )}
            {!canWrite && !brief && <p className="pb-4 text-xs text-muted-foreground">{noPermission}</p>}
            {refresh.error && <InlineError message={refresh.error.message} />}
          </div>
        </section>
      )}

      {showSnapshot && (
        <section data-ai-card="snapshot" className="@container overflow-hidden rounded-lg border bg-card">
          <CardHeader
            icon={<ScanSearchIcon className="size-4" aria-hidden="true" />}
            title={t("ai.snapshot.title")}
            description={t("ai.snapshot.description")}
            artifact={snapshot}
            actions={
              canWrite && data.enabled && data.allow_media_evidence ? (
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
                  {t("ai.snapshot.analyze")}
                </Button>
              ) : null
            }
          />
          <div className="px-5">
            {snapshot ? (
              <SnapshotArtifactBody artifact={snapshot} />
            ) : (
              <EmptyArtifact>{t("ai.snapshot.emptyPrompt")}</EmptyArtifact>
            )}
            {analyze.error && <InlineError message={analyze.error.message} />}
          </div>
        </section>
      )}

      {showPostmortem && (
        <section data-ai-card="postmortem" className="@container overflow-hidden rounded-lg border bg-card">
          <CardHeader
            icon={<FileTextIcon className="size-4" aria-hidden="true" />}
            title={t("ai.postmortem.title")}
            description={t("ai.postmortem.description")}
            artifact={postmortemArtifact}
            actions={
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={!canWrite || !data.enabled || postmortem.isPending}
                title={canWrite ? undefined : noPermission}
                onClick={() => postmortem.mutate({})}
              >
                <RefreshCwIcon
                  data-icon="inline-start"
                  className={cn(postmortem.isPending && "animate-spin")}
                  aria-hidden="true"
                />
                {postmortemArtifact ? t("ai.postmortem.regenerate") : t("ai.postmortem.generate")}
              </Button>
            }
          />
          <div className="px-5">
            {postmortemArtifact ? (
              <PostmortemArtifactBody artifact={postmortemArtifact} />
            ) : (
              <EmptyArtifact>{t("ai.postmortem.emptyPrompt")}</EmptyArtifact>
            )}
            {!canWrite && !postmortemArtifact && <p className="pb-4 text-xs text-muted-foreground">{noPermission}</p>}
            {postmortem.error && <InlineError message={postmortem.error.message} />}
          </div>
        </section>
      )}
    </div>
  );
}
