import { cn } from "cn";
import { Suspense, lazy, useMemo, useRef, type KeyboardEvent, type ReactNode, type UIEvent } from "react";

export type CodeLanguage = "sql";

export interface SqlSchemaColumn {
  name: string;
  type: string;
}

export interface SqlSchemaTable {
  name: string;
  engine?: string;
  columns: SqlSchemaColumn[];
}

export interface SqlCompletionSchema {
  database?: string;
  databases?: string[];
  tables?: SqlSchemaTable[];
  functions?: string[];
}

const LazySqlCodeMirrorEditor = lazy(() =>
  import("./sql-codemirror-editor").then((mod) => ({ default: mod.SqlCodeMirrorEditor })),
);

export type SqlTokenKind =
  | "comment"
  | "string"
  | "identifier"
  | "placeholder"
  | "keyword"
  | "function"
  | "number"
  | "operator"
  | "punctuation"
  | "plain";

export interface SqlToken {
  kind: SqlTokenKind;
  value: string;
}

const SQL_KEYWORDS = new Set([
  "SELECT",
  "FROM",
  "WHERE",
  "GROUP",
  "BY",
  "HAVING",
  "ORDER",
  "LIMIT",
  "OFFSET",
  "AS",
  "AND",
  "OR",
  "NOT",
  "IN",
  "IS",
  "NULL",
  "TRUE",
  "FALSE",
  "JOIN",
  "LEFT",
  "RIGHT",
  "INNER",
  "OUTER",
  "CROSS",
  "ON",
  "USING",
  "UNION",
  "ALL",
  "DISTINCT",
  "WITH",
  "CASE",
  "WHEN",
  "THEN",
  "ELSE",
  "END",
  "BETWEEN",
  "LIKE",
  "ILIKE",
  "INTERVAL",
  "DESC",
  "ASC",
  "FORMAT",
  "SETTINGS",
  "PREWHERE",
  "FINAL",
  "ARRAY",
  "CAST",
  "EXISTS",
]);

const SQL_FUNCTIONS = new Set([
  "count",
  "countif",
  "sum",
  "sumif",
  "avg",
  "min",
  "max",
  "quantile",
  "quantileexact",
  "now",
  "today",
  "tostartofminute",
  "tostartofhour",
  "datediff",
  "round",
  "coalesce",
  "ifnull",
  "multiif",
  "uniq",
  "uniqexact",
  "grouparray",
  "lower",
  "upper",
  "concat",
  "length",
  "abs",
]);

const TOKEN_CLASSES: Record<SqlTokenKind, string> = {
  comment: "italic text-muted-foreground/80",
  string: "text-emerald-700 dark:text-emerald-400",
  identifier: "text-teal-700 dark:text-teal-300",
  // Zero horizontal padding/border keeps caret alignment identical in the overlaid editor.
  placeholder:
    "rounded-[3px] bg-primary/10 text-primary ring-1 ring-inset ring-primary/20 dark:bg-primary/20 dark:text-rose-200 dark:ring-primary/35",
  keyword: "font-medium text-indigo-700 dark:text-indigo-300",
  function: "text-sky-700 dark:text-sky-300",
  number: "text-amber-700 dark:text-amber-300",
  operator: "text-muted-foreground",
  punctuation: "text-muted-foreground/85",
  plain: "text-foreground",
};

const CODE_TYPOGRAPHY = "font-mono text-[0.8125rem] leading-6";

function isIdentStart(ch: string): boolean {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "_";
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || (ch >= "0" && ch <= "9");
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function pushToken(tokens: SqlToken[], kind: SqlTokenKind, value: string) {
  if (!value) return;
  const last = tokens[tokens.length - 1];
  if (kind === "plain" && last?.kind === "plain") {
    last.value += value;
  } else {
    tokens.push({ kind, value });
  }
}

/**
 * Pure, zero-dependency SQL & ClickHouse tokenizer.
 * Invariant: `tokenizeSql(code).map((t) => t.value).join("") === code`.
 */
export function tokenizeSql(code: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  const len = code.length;
  let i = 0;

  while (i < len) {
    const ch = code[i]!;
    const next = code[i + 1];

    // Line comment: -- ...
    if (ch === "-" && next === "-") {
      let end = i + 2;
      while (end < len && code[end] !== "\n") end++;
      pushToken(tokens, "comment", code.slice(i, end));
      i = end;
      continue;
    }

    // Block comment: /* ... */
    if (ch === "/" && next === "*") {
      const close = code.indexOf("*/", i + 2);
      const end = close === -1 ? len : close + 2;
      pushToken(tokens, "comment", code.slice(i, end));
      i = end;
      continue;
    }

    // Template placeholder: {{var}}
    if (ch === "{" && next === "{") {
      const close = code.indexOf("}}", i + 2);
      if (close !== -1) {
        const inner = code.slice(i + 2, close);
        if (!inner.includes("\n") && inner.trim().length > 0) {
          pushToken(tokens, "placeholder", code.slice(i, close + 2));
          i = close + 2;
          continue;
        }
      }
    }

    // Single-quoted string literal ('...' with '' or \' escapes)
    if (ch === "'") {
      let end = i + 1;
      while (end < len) {
        const c = code[end]!;
        if (c === "\\" && end + 1 < len) {
          end += 2;
          continue;
        }
        if (c === "'") {
          if (code[end + 1] === "'") {
            end += 2;
            continue;
          }
          end++;
          break;
        }
        end++;
      }
      pushToken(tokens, "string", code.slice(i, end));
      i = end;
      continue;
    }

    // Backtick or double-quoted identifier
    if (ch === "`" || ch === '"') {
      const quote = ch;
      let end = i + 1;
      while (end < len) {
        const c = code[end]!;
        if (quote === '"' && c === "\\" && end + 1 < len) {
          end += 2;
          continue;
        }
        if (c === quote) {
          if (code[end + 1] === quote) {
            end += 2;
            continue;
          }
          end++;
          break;
        }
        end++;
      }
      pushToken(tokens, "identifier", code.slice(i, end));
      i = end;
      continue;
    }

    // Numbers: integer, float, scientific notation
    if (isDigit(ch) || (ch === "." && next !== undefined && isDigit(next))) {
      let end = i;
      if (ch === ".") {
        end++;
        while (end < len && isDigit(code[end]!)) end++;
      } else {
        while (end < len && isDigit(code[end]!)) end++;
        if (code[end] === ".") {
          end++;
          while (end < len && isDigit(code[end]!)) end++;
        }
      }
      if (code[end] === "e" || code[end] === "E") {
        let expEnd = end + 1;
        if (code[expEnd] === "+" || code[expEnd] === "-") expEnd++;
        if (expEnd < len && isDigit(code[expEnd]!)) {
          while (expEnd < len && isDigit(code[expEnd]!)) expEnd++;
          end = expEnd;
        }
      }
      pushToken(tokens, "number", code.slice(i, end));
      i = end;
      continue;
    }

    // Identifiers, keywords, and functions
    if (isIdentStart(ch)) {
      let end = i + 1;
      while (end < len && isIdentPart(code[end]!)) end++;
      const word = code.slice(i, end);
      let lookahead = end;
      while (lookahead < len && (code[lookahead] === " " || code[lookahead] === "\t")) lookahead++;
      if (code[lookahead] === "(" && SQL_FUNCTIONS.has(word.toLowerCase())) {
        pushToken(tokens, "function", word);
      } else if (SQL_KEYWORDS.has(word.toUpperCase())) {
        pushToken(tokens, "keyword", word);
      } else {
        pushToken(tokens, "plain", word);
      }
      i = end;
      continue;
    }

    // Multi-character operators
    const pair = next ? ch + next : "";
    if (pair === "!=" || pair === "<>" || pair === ">=" || pair === "<=" || pair === "==") {
      pushToken(tokens, "operator", pair);
      i += 2;
      continue;
    }

    // Single-character operators
    if (ch === "=" || ch === ">" || ch === "<" || ch === "+" || ch === "-" || ch === "*" || ch === "/") {
      pushToken(tokens, "operator", ch);
      i++;
      continue;
    }

    // Punctuation
    if (ch === "," || ch === "(" || ch === ")" || ch === ";" || ch === ".") {
      pushToken(tokens, "punctuation", ch);
      i++;
      continue;
    }

    pushToken(tokens, "plain", ch);
    i++;
  }

  return tokens;
}

function renderHighlighted(code: string, language: CodeLanguage): ReactNode {
  if (language === "sql") {
    return tokenizeSql(code).map((token, index) => (
      <span key={index} className={TOKEN_CLASSES[token.kind]}>
        {token.value}
      </span>
    ));
  }
  return code;
}

function lineCountOf(code: string): number {
  let lines = 1;
  for (let i = 0; i < code.length; i++) {
    if (code[i] === "\n") lines++;
  }
  return lines;
}

function LineNumberGutter({
  count,
  className,
}: {
  count: number;
  className?: string;
}) {
  return (
    <div
      aria-hidden="true"
      className={cn(
        "select-none border-r border-border/60 bg-muted/35 px-2.5 py-2.5 text-right text-muted-foreground/50 tabular-nums",
        CODE_TYPOGRAPHY,
        className,
      )}
    >
      {Array.from({ length: count }, (_, idx) => (
        <div key={idx}>{idx + 1}</div>
      ))}
    </div>
  );
}

export interface CodeBlockProps {
  code: string;
  language?: CodeLanguage;
  className?: string;
  showLineNumbers?: boolean;
  "data-clickhouse-sql"?: boolean | "";
}

/** Read-only syntax-highlighted code viewer matching Triage's calm monospace aesthetic. */
export function CodeBlock({
  code,
  language = "sql",
  className,
  showLineNumbers = false,
  "data-clickhouse-sql": dataClickHouseSql,
}: CodeBlockProps) {
  const highlighted = useMemo(() => renderHighlighted(code, language), [code, language]);
  const lineCount = useMemo(() => (showLineNumbers ? lineCountOf(code) : 0), [code, showLineNumbers]);

  return (
    <div
      className={cn(
        "flex overflow-hidden bg-muted/20",
        className,
      )}
    >
      {showLineNumbers && <LineNumberGutter count={lineCount} className="shrink-0" />}
      <pre
        style={{ tabSize: 2 }}
        className={cn("min-w-0 flex-1 overflow-x-auto px-4 py-2.5 whitespace-pre text-foreground", CODE_TYPOGRAPHY)}
      >
        <code data-language={language} data-clickhouse-sql={dataClickHouseSql}>
          {highlighted}
        </code>
      </pre>
    </div>
  );
}

export interface CodeEditorProps {
  id?: string;
  value: string;
  onChange: (value: string) => void;
  language?: CodeLanguage;
  schema?: SqlCompletionSchema | null;
  placeholder?: string;
  minRows?: number;
  "aria-invalid"?: boolean;
  "aria-label"?: string;
  disabled?: boolean;
  onRunShortcut?: () => void;
  showLineNumbers?: boolean;
  className?: string;
}

/**
 * Fallback syntax-highlighted code editor built on a synchronized native `<textarea>`
 * overlaid over a highlighted `<pre aria-hidden="true">`.
 */
function TextareaCodeEditor({
  id,
  value,
  onChange,
  language = "sql",
  placeholder,
  minRows = 6,
  "aria-invalid": ariaInvalid,
  "aria-label": ariaLabel,
  disabled = false,
  onRunShortcut,
  showLineNumbers = true,
  className,
}: CodeEditorProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const preRef = useRef<HTMLPreElement>(null);
  const gutterInnerRef = useRef<HTMLDivElement>(null);

  const highlighted = useMemo(() => renderHighlighted(value, language), [value, language]);
  const lineCount = useMemo(() => Math.max(minRows, lineCountOf(value)), [minRows, value]);

  const syncScroll = (event: UIEvent<HTMLTextAreaElement>) => {
    const el = event.currentTarget;
    if (preRef.current) {
      preRef.current.scrollTop = el.scrollTop;
      preRef.current.scrollLeft = el.scrollLeft;
    }
    if (gutterInnerRef.current) {
      gutterInnerRef.current.style.transform = `translateY(-${el.scrollTop}px)`;
    }
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
      if (onRunShortcut) {
        event.preventDefault();
        onRunShortcut();
      }
      return;
    }
    if (event.key === "Tab" && !event.shiftKey) {
      event.preventDefault();
      const el = event.currentTarget;
      const start = el.selectionStart ?? value.length;
      const end = el.selectionEnd ?? start;
      const next = `${value.slice(0, start)}  ${value.slice(end)}`;
      onChange(next);
      requestAnimationFrame(() => {
        if (!textareaRef.current) return;
        textareaRef.current.selectionStart = start + 2;
        textareaRef.current.selectionEnd = start + 2;
      });
    }
  };

  const minHeight = `calc(${minRows} * 1.5rem + 1.25rem)`;
  // Trailing zero-width/newline spacer guarantees the overlay scrolls identically when ending with "\n".
  const trailingSpacer = value.endsWith("\n") ? "\u200b" : "";

  return (
    <div
      data-slot="code-editor"
      data-language={language}
      aria-disabled={disabled || undefined}
      className={cn(
        "relative flex w-full overflow-hidden rounded-md border border-input bg-card shadow-xs transition-[color,box-shadow] dark:bg-input/30",
        "focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50",
        ariaInvalid &&
          "border-destructive ring-destructive/20 focus-within:border-destructive focus-within:ring-destructive/20 dark:ring-destructive/40 dark:focus-within:ring-destructive/40",
        disabled && "cursor-not-allowed opacity-50",
        className,
      )}
    >
      {showLineNumbers && (
        <div
          aria-hidden="true"
          className="relative shrink-0 overflow-hidden border-r border-border/60 bg-muted/35"
        >
          <div ref={gutterInnerRef} className={cn("select-none px-2.5 py-2.5 text-right text-muted-foreground/50 tabular-nums", CODE_TYPOGRAPHY)}>
            {Array.from({ length: lineCount }, (_, idx) => (
              <div key={idx}>{idx + 1}</div>
            ))}
          </div>
        </div>
      )}
      <div className="relative min-w-0 flex-1" style={{ minHeight }}>
        <pre
          ref={preRef}
          aria-hidden="true"
          style={{ tabSize: 2 }}
          className={cn(
            "pointer-events-none absolute inset-0 m-0 overflow-hidden px-3 py-2.5 whitespace-pre",
            CODE_TYPOGRAPHY,
          )}
        >
          {value ? (
            <>
              {highlighted}
              {trailingSpacer}
            </>
          ) : (
            <span className="text-transparent">{placeholder ?? ""}</span>
          )}
        </pre>
        <textarea
          ref={textareaRef}
          id={id}
          value={value}
          wrap="off"
          onChange={(event) => onChange(event.target.value)}
          onScroll={syncScroll}
          onKeyDown={handleKeyDown}
          placeholder={placeholder}
          aria-invalid={ariaInvalid}
          aria-label={ariaLabel}
          disabled={disabled}
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          rows={minRows}
          style={{ tabSize: 2, minHeight }}
          className={cn(
            "relative block size-full resize-y overflow-auto bg-transparent px-3 py-2.5 text-transparent caret-foreground outline-none whitespace-pre placeholder:text-muted-foreground/70 selection:bg-primary/20 disabled:cursor-not-allowed",
            CODE_TYPOGRAPHY,
          )}
        />
      </div>
    </div>
  );
}

/**
 * Accessible SQL editor that lazy-loads the CodeMirror 6 ClickHouse editor into
 * a dedicated chunk, falling back to the lightweight highlighted `<textarea>`
 * while the chunk loads.
 */
export function CodeEditor(props: CodeEditorProps) {
  const { language = "sql" } = props;
  if (language !== "sql") {
    return <TextareaCodeEditor {...props} />;
  }
  return (
    <Suspense fallback={<TextareaCodeEditor {...props} />}>
      <LazySqlCodeMirrorEditor
        id={props.id}
        value={props.value}
        onChange={props.onChange}
        schema={props.schema}
        placeholder={props.placeholder}
        minRows={props.minRows}
        aria-invalid={props["aria-invalid"]}
        aria-label={props["aria-label"]}
        disabled={props.disabled}
        onRunShortcut={props.onRunShortcut}
        showLineNumbers={props.showLineNumbers}
        className={props.className}
      />
    </Suspense>
  );
}
