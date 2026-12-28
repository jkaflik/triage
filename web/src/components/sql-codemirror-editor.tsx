import {
  acceptCompletion,
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
  pickedCompletion,
  startCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
  type CompletionSource,
} from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import {
  SQLDialect,
  keywordCompletionSource,
  sql,
  type SQLNamespace,
} from "@codemirror/lang-sql";
import {
  HighlightStyle,
  bracketMatching,
  indentOnInput,
  indentUnit,
  syntaxHighlighting,
  syntaxTree,
} from "@codemirror/language";
import { Annotation, Compartment, EditorState, Prec, Transaction, type Extension } from "@codemirror/state";
import {
  EditorView,
  dropCursor,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder as cmPlaceholder,
} from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { cn } from "cn";
import { useEffect, useRef } from "react";
import type { SqlCompletionSchema, SqlSchemaTable } from "./code-editor";

const CLICKHOUSE_KEYWORDS = [
  "select", "from", "where", "prewhere", "group", "by", "having", "order", "limit", "offset",
  "as", "and", "or", "not", "in", "is", "null", "true", "false", "between", "like", "ilike",
  "join", "left", "right", "inner", "outer", "full", "cross", "global", "any", "all", "asof",
  "anti", "semi", "array", "on", "using", "with", "fill", "to", "step", "qualify", "window",
  "ties", "totals", "rollup", "cube", "distinct", "union", "intersect", "except", "asc", "desc",
  "case", "when", "then", "else", "end", "cast", "exists", "final", "sample", "settings", "format",
  "materialized", "ephemeral", "alias", "codec", "ttl", "engine", "interval",
  "second", "minute", "hour", "day", "week", "month", "year",
  "over", "partition", "rows", "range", "preceding", "following", "unbounded", "current", "row",
  "nulls", "first", "last", "interpolate", "primary", "key", "describe", "show", "explain",
].join(" ");

const CLICKHOUSE_TYPES = [
  "uint8", "uint16", "uint32", "uint64", "uint128", "uint256",
  "int8", "int16", "int32", "int64", "int128", "int256",
  "float32", "float64", "decimal", "string", "fixedstring", "uuid",
  "date", "date32", "datetime", "datetime64", "lowcardinality", "nullable",
  "map", "tuple", "json", "ipv4", "ipv6", "bool", "enum8", "enum16",
].join(" ");

/**
 * Custom ClickHouse SQL dialect for CodeMirror 6.
 */
export const ClickHouseDialect = SQLDialect.define({
  keywords: CLICKHOUSE_KEYWORDS,
  types: CLICKHOUSE_TYPES,
  identifierQuotes: '"`',
  backslashEscapes: true,
  slashComments: true,
  caseInsensitiveIdentifiers: true,
});

const CURATED_CLICKHOUSE_FUNCTIONS = [
  "count", "countIf", "sum", "sumIf", "avg", "avgIf", "min", "max",
  "quantile", "quantileExact", "quantiles",
  "uniq", "uniqExact", "uniqCombined",
  "now", "today", "yesterday",
  "toStartOfMinute", "toStartOfFiveMinutes", "toStartOfFifteenMinutes",
  "toStartOfHour", "toStartOfDay",
  "toDate", "toDateTime", "dateDiff", "dateAdd", "dateSub", "formatDateTime",
  "round", "floor", "ceil", "abs",
  "coalesce", "ifNull", "nullIf", "if", "multiIf",
  "groupArray", "groupUniqArray", "arrayJoin", "has", "length", "empty", "notEmpty",
  "lower", "upper", "concat", "substring", "match", "extract", "splitByChar",
  "JSONExtractString", "JSONExtractInt", "JSONExtractFloat",
  "formatReadableSize", "formatReadableQuantity",
  "toString", "toInt64", "toFloat64", "toUInt64",
  "argMax", "argMin", "topK",
];

const CLAUSE_KEYWORDS = new Set([
  "WHERE", "PREWHERE", "JOIN", "LEFT", "RIGHT", "INNER", "OUTER", "FULL", "CROSS",
  "GLOBAL", "ANY", "ALL", "ASOF", "ANTI", "SEMI", "ON", "USING", "GROUP", "ORDER",
  "HAVING", "LIMIT", "OFFSET", "SETTINGS", "FORMAT", "UNION", "INTERSECT", "EXCEPT",
  "FINAL", "SAMPLE", "ARRAY", "WINDOW", "QUALIFY", "SELECT", "FROM", "SET", "INTO",
  "WHEN", "THEN", "ELSE", "END", "AND", "OR", "NOT", "WITH", "VALUES",
]);

export interface SqlTableRef {
  database?: string;
  table: string;
  alias?: string;
}

const SIMPLE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const IDENT_TOKEN_SRC = "(?:`(?:``|[^`])+`|\"(?:\"\"|[^\"])+\"|[A-Za-z_][A-Za-z0-9_]*)";

/**
 * Quote a ClickHouse identifier with backticks when it contains characters
 * outside `[A-Za-z_][A-Za-z0-9_]*`, doubling embedded backticks.
 */
export function quoteClickHouseIdent(name: string): string {
  if (SIMPLE_IDENT_RE.test(name)) return name;
  return `\`${name.replace(/`/g, "``")}\``;
}

function maybeApplyQuoted(name: string): { apply?: string } {
  const quoted = quoteClickHouseIdent(name);
  return quoted !== name ? { apply: quoted } : {};
}

function unquoteIdentifier(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("`") && trimmed.endsWith("`") && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/``/g, "`");
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/""/g, '"');
  }
  return trimmed;
}

/**
 * Strip comments and string literal bodies while preserving whitespace boundaries
 * so regex table/alias parsing does not match inside comments or strings.
 */
function stripCommentsAndStrings(sqlText: string): string {
  let out = "";
  const len = sqlText.length;
  let i = 0;

  while (i < len) {
    const ch = sqlText[i]!;
    const next = sqlText[i + 1];

    if ((ch === "-" && next === "-") || (ch === "/" && next === "/")) {
      out += " ";
      i += 2;
      while (i < len && sqlText[i] !== "\n") i++;
      continue;
    }

    if (ch === "/" && next === "*") {
      out += " ";
      const close = sqlText.indexOf("*/", i + 2);
      i = close === -1 ? len : close + 2;
      continue;
    }

    if (ch === "'") {
      out += " ";
      i++;
      while (i < len) {
        if (sqlText[i] === "\\" && i + 1 < len) {
          i += 2;
          continue;
        }
        if (sqlText[i] === "'") {
          if (sqlText[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

/**
 * Extract `FROM [db.]table [AS alias]` and `JOIN [db.]table [AS alias]` references
 * from a ClickHouse SQL query without consuming clause keywords as aliases.
 */
export function extractSqlTableRefs(sqlText: string): SqlTableRef[] {
  const cleaned = stripCommentsAndStrings(sqlText);
  const keywordRe = /\b(?:FROM|JOIN)\s+/gi;
  const wsRe = /\s*/y;
  const targetRe = new RegExp(`(${IDENT_TOKEN_SRC})(?:\\s*\\.\\s*(${IDENT_TOKEN_SRC}))?`, "y");
  const finalRe = /FINAL\b/iy;
  const sampleRe = /SAMPLE\s+\S+/iy;
  const explicitAsRe = new RegExp(`AS\\s+(${IDENT_TOKEN_SRC})`, "iy");
  const candidateAliasRe = new RegExp(`(${IDENT_TOKEN_SRC})`, "y");

  const skipWhitespace = (pos: number): number => {
    wsRe.lastIndex = pos;
    wsRe.exec(cleaned);
    return wsRe.lastIndex;
  };

  const refs: SqlTableRef[] = [];
  const seen = new Set<string>();

  let keywordMatch: RegExpExecArray | null;
  while ((keywordMatch = keywordRe.exec(cleaned)) !== null) {
    let cursor = skipWhitespace(keywordMatch.index + keywordMatch[0].length);

    targetRe.lastIndex = cursor;
    const targetMatch = targetRe.exec(cleaned);
    if (!targetMatch) continue;

    const firstIdent = unquoteIdentifier(targetMatch[1] ?? "");
    const secondIdent = targetMatch[2] ? unquoteIdentifier(targetMatch[2]) : undefined;
    if (!firstIdent) continue;

    const database = secondIdent ? firstIdent : undefined;
    const table = secondIdent ?? firstIdent;
    cursor = targetRe.lastIndex;

    // Skip optional FINAL / SAMPLE <expr> modifiers before checking for an alias.
    while (cursor < cleaned.length) {
      const next = skipWhitespace(cursor);
      finalRe.lastIndex = next;
      if (finalRe.exec(cleaned)) {
        cursor = finalRe.lastIndex;
        continue;
      }
      sampleRe.lastIndex = next;
      if (sampleRe.exec(cleaned)) {
        cursor = sampleRe.lastIndex;
        continue;
      }
      break;
    }

    // Only advance past a candidate alias when it is explicit (`AS x`) or not a clause keyword
    // so `FROM foo JOIN bar b` does not swallow `JOIN`.
    let alias: string | undefined;
    const afterModifiers = skipWhitespace(cursor);
    explicitAsRe.lastIndex = afterModifiers;
    const asMatch = explicitAsRe.exec(cleaned);
    if (asMatch?.[1]) {
      const candidate = unquoteIdentifier(asMatch[1]);
      if (candidate) {
        alias = candidate;
        cursor = explicitAsRe.lastIndex;
      }
    } else {
      candidateAliasRe.lastIndex = afterModifiers;
      const candMatch = candidateAliasRe.exec(cleaned);
      if (candMatch?.[1]) {
        const candidate = unquoteIdentifier(candMatch[1]);
        if (candidate && !CLAUSE_KEYWORDS.has(candidate.toUpperCase())) {
          alias = candidate;
          cursor = candidateAliasRe.lastIndex;
        }
      }
    }

    keywordRe.lastIndex = Math.max(keywordRe.lastIndex, cursor);

    const key = `${database ?? ""}\0${table}\0${alias ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({ ...(database ? { database } : {}), table, ...(alias ? { alias } : {}) });
  }

  return refs;
}

function escapeNamespaceKey(name: string): string {
  return name.replace(/\./g, "\\.");
}

function applyFunctionCompletion(
  view: EditorView,
  completion: Completion,
  from: number,
  to: number,
) {
  const nextChar = view.state.doc.sliceString(to, to + 1);
  if (nextChar === "(") {
    view.dispatch({
      changes: { from, to, insert: completion.label },
      selection: { anchor: from + completion.label.length },
      annotations: pickedCompletion.of(completion),
    });
    return;
  }
  const insert = `${completion.label}()`;
  view.dispatch({
    changes: { from, to, insert },
    selection: { anchor: from + completion.label.length + 1 },
    annotations: pickedCompletion.of(completion),
  });
}

export interface ClickHouseCompletionBundle {
  namespace: SQLNamespace;
  functions: string[];
  functionCompletions: Completion[];
  databaseCompletions: Completion[];
  tableCompletions: Completion[];
  tablesByName: Map<string, SqlSchemaTable>;
  completionSource: CompletionSource;
}

/**
 * Pure helper that builds CodeMirror SQL namespaces, merged ClickHouse function
 * completions, and a schema/alias-aware completion source.
 */
export function buildClickHouseCompletions(
  schema?: SqlCompletionSchema | null,
): ClickHouseCompletionBundle {
  const activeDb = schema?.database?.trim() || "";
  const databases = new Set<string>();
  for (const db of schema?.databases ?? []) {
    const trimmed = db.trim();
    if (trimmed) databases.add(trimmed);
  }
  if (activeDb) databases.add(activeDb);

  const tables = schema?.tables ?? [];
  const tablesByName = new Map<string, SqlSchemaTable>();
  for (const table of tables) {
    tablesByName.set(table.name, table);
  }

  const namespace: Record<string, SQLNamespace> = {};
  for (const db of databases) {
    namespace[escapeNamespaceKey(db)] = {
      self: { label: db, ...maybeApplyQuoted(db), type: "namespace", detail: "database" },
      children: {},
    };
  }

  const tableNamespaceChildren: Record<string, SQLNamespace> = {};
  for (const table of tables) {
    tableNamespaceChildren[escapeNamespaceKey(table.name)] = {
      self: { label: table.name, ...maybeApplyQuoted(table.name), type: "type", detail: table.engine || "table" },
      children: table.columns.map((col) => ({
        label: col.name,
        ...maybeApplyQuoted(col.name),
        type: "property",
        detail: col.type,
      })),
    };
  }

  if (activeDb) {
    namespace[escapeNamespaceKey(activeDb)] = {
      self: { label: activeDb, ...maybeApplyQuoted(activeDb), type: "namespace", detail: "database" },
      children: tableNamespaceChildren,
    };
  }

  const functionSet = new Set<string>(CURATED_CLICKHOUSE_FUNCTIONS);
  for (const fn of schema?.functions ?? []) {
    const trimmed = fn.trim();
    if (trimmed) functionSet.add(trimmed);
  }
  const functions = [...functionSet].sort((a, b) => a.localeCompare(b));

  const functionCompletions: Completion[] = functions.map((name) => ({
    label: name,
    type: "function",
    detail: "function",
    boost: 10,
    apply: applyFunctionCompletion,
  }));

  const databaseCompletions: Completion[] = [...databases]
    .sort((a, b) => a.localeCompare(b))
    .map((db) => ({
      label: db,
      ...maybeApplyQuoted(db),
      type: "namespace",
      detail: db === activeDb ? "active database" : "database",
      boost: db === activeDb ? 25 : 20,
    }));

  const tableCompletions: Completion[] = tables.map((table) => ({
    label: table.name,
    ...maybeApplyQuoted(table.name),
    type: "type",
    detail: table.engine || "table",
    boost: 35,
  }));

  const isInsideStringOrComment = (context: CompletionContext): boolean => {
    const node = syntaxTree(context.state).resolveInner(context.pos, -1);
    return (
      node.name === "LineComment" ||
      node.name === "BlockComment" ||
      node.name === "String"
    );
  };

  const afterFromOrJoinRe = new RegExp(`\\b(?:FROM|JOIN)\\s+(?:${IDENT_TOKEN_SRC}\\.)?[\\w]*$`, "i");
  const isAfterFromOrJoin = (docBefore: string): boolean => {
    return afterFromOrJoinRe.test(docBefore);
  };

  const dbTableMatchRe = new RegExp(`(${IDENT_TOKEN_SRC})\\.(${IDENT_TOKEN_SRC})\\.([\\w]*)$`);
  const identTokenGlobalRe = new RegExp(IDENT_TOKEN_SRC, "g");
  const dotMatchRe = new RegExp(`(${IDENT_TOKEN_SRC})\\.([\\w]*)$`);

  const completionSource: CompletionSource = (context: CompletionContext): CompletionResult | null => {
    if (isInsideStringOrComment(context)) return null;

    const docText = context.state.doc.toString();
    const tableRefs = extractSqlTableRefs(docText);

    // Check `db.table.` (two qualifiers) first.
    const dbTableMatch = context.matchBefore(dbTableMatchRe);
    if (dbTableMatch) {
      const parts = dbTableMatch.text.match(identTokenGlobalRe) ?? [];
      const dbName = unquoteIdentifier(parts[0] ?? "");
      const tableName = unquoteIdentifier(parts[1] ?? "");
      const lastDot = dbTableMatch.text.lastIndexOf(".");
      const from = dbTableMatch.from + lastDot + 1;
      if (!activeDb || dbName === activeDb) {
        const table = tablesByName.get(tableName);
        if (table) {
          return {
            from,
            validFor: /^[\w]*$/,
            options: table.columns.map((col) => ({
              label: col.name,
              ...maybeApplyQuoted(col.name),
              type: "property",
              detail: col.type,
              boost: 90,
            })),
          };
        }
      }
      return null;
    }

    // Check single qualifier: `alias.`, `table.`, or `db.`
    const dotMatch = context.matchBefore(dotMatchRe);
    if (dotMatch) {
      const dotIdx = dotMatch.text.lastIndexOf(".");
      const qualifier = unquoteIdentifier(dotMatch.text.slice(0, dotIdx));
      const from = dotMatch.from + dotIdx + 1;

      // 1. Alias or referenced table match → suggest ONLY that table's columns with high boost.
      const matchedRef = tableRefs.find(
        (ref) =>
          (ref.alias && ref.alias === qualifier) ||
          (!ref.alias && ref.table === qualifier) ||
          ref.table === qualifier,
      );
      if (matchedRef && (!matchedRef.database || !activeDb || matchedRef.database === activeDb)) {
        const table = tablesByName.get(matchedRef.table);
        if (table) {
          return {
            from,
            validFor: /^[\w]*$/,
            options: table.columns.map((col) => ({
              label: col.name,
              ...maybeApplyQuoted(col.name),
              type: "property",
              detail: col.type,
              boost: 90,
            })),
          };
        }
      }

      // 2. Direct table match (even if not yet in FROM clause).
      const directTable = tablesByName.get(qualifier);
      if (directTable && !databases.has(qualifier)) {
        return {
          from,
          validFor: /^[\w]*$/,
          options: directTable.columns.map((col) => ({
            label: col.name,
            ...maybeApplyQuoted(col.name),
            type: "property",
            detail: col.type,
            boost: 90,
          })),
        };
      }

      // 3. Database match → suggest tables for the active database.
      if (activeDb && qualifier === activeDb && tableCompletions.length > 0) {
        return {
          from,
          validFor: /^[\w]*$/,
          options: tableCompletions.map((item) => ({ ...item, boost: 80 })),
        };
      }

      return null;
    }

    // Unqualified completion.
    const word = context.matchBefore(/[\w]+/);
    if (!word && !context.explicit) return null;

    const from = word ? word.from : context.pos;
    const beforeText = docText.slice(Math.max(0, from - 64), from);
    const inFromOrJoin = isAfterFromOrJoin(beforeText);

    const options: Completion[] = [];

    // Referenced table columns & aliases.
    if (!inFromOrJoin) {
      const resolvedRefs: Array<{
        rawQualifier: string;
        qualifier: string;
        table: SqlSchemaTable;
      }> = [];
      const seenRefKeys = new Set<string>();
      const colRefCount = new Map<string, number>();

      for (const ref of tableRefs) {
        if (ref.alias) {
          options.push({
            label: ref.alias,
            ...maybeApplyQuoted(ref.alias),
            type: "variable",
            detail: `alias · ${ref.table}`,
            boost: 40,
          });
        }
        if (ref.database && activeDb && ref.database !== activeDb) continue;
        const table = tablesByName.get(ref.table);
        if (!table) continue;

        const rawQualifier = ref.alias ?? table.name;
        const refKey = `${rawQualifier}\0${table.name}`;
        if (seenRefKeys.has(refKey)) continue;
        seenRefKeys.add(refKey);

        resolvedRefs.push({
          rawQualifier,
          qualifier: quoteClickHouseIdent(rawQualifier),
          table,
        });

        const seenInTable = new Set<string>();
        for (const col of table.columns) {
          if (seenInTable.has(col.name)) continue;
          seenInTable.add(col.name);
          colRefCount.set(col.name, (colRefCount.get(col.name) ?? 0) + 1);
        }
      }

      const seenColumns = new Set<string>();
      for (const { rawQualifier, qualifier, table } of resolvedRefs) {
        for (const col of table.columns) {
          const dedupeKey = `${rawQualifier}\0${table.name}\0${col.name}`;
          if (seenColumns.has(dedupeKey)) continue;
          seenColumns.add(dedupeKey);

          const isAmbiguous = (colRefCount.get(col.name) ?? 0) > 1;
          if (isAmbiguous) {
            options.push({
              label: `${rawQualifier}.${col.name}`,
              apply: `${qualifier}.${quoteClickHouseIdent(col.name)}`,
              type: "property",
              detail: `${col.type} · ${table.name}`,
              boost: 50,
            });
          } else {
            options.push({
              label: col.name,
              ...maybeApplyQuoted(col.name),
              type: "property",
              detail: `${col.type} · ${table.name}`,
              boost: 50,
            });
          }
        }
      }
    }

    // Tables and databases.
    for (const table of tableCompletions) {
      options.push(inFromOrJoin ? { ...table, boost: 70 } : table);
    }
    for (const db of databaseCompletions) {
      options.push(inFromOrJoin ? { ...db, boost: 60 } : db);
    }

    // Functions (deprioritized right after FROM/JOIN).
    for (const fn of functionCompletions) {
      options.push(inFromOrJoin ? { ...fn, boost: -20 } : fn);
    }

    return {
      from,
      validFor: /^[\w]*$/,
      options,
    };
  };

  return {
    namespace,
    functions,
    functionCompletions,
    databaseCompletions,
    tableCompletions,
    tablesByName,
    completionSource,
  };
}

const triageHighlightStyle = HighlightStyle.define([
  { tag: tags.keyword, color: "var(--cm-tok-keyword)", fontWeight: "500" },
  { tag: tags.typeName, color: "var(--cm-tok-type)" },
  { tag: tags.standard(tags.name), color: "var(--cm-tok-function)" },
  { tag: [tags.bool, tags.null], color: "var(--cm-tok-keyword)", fontWeight: "500" },
  { tag: tags.string, color: "var(--cm-tok-string)" },
  { tag: tags.special(tags.string), color: "var(--cm-tok-identifier)" },
  { tag: tags.number, color: "var(--cm-tok-number)" },
  { tag: [tags.lineComment, tags.blockComment, tags.comment], color: "var(--cm-tok-comment)", fontStyle: "italic" },
  { tag: tags.operator, color: "var(--muted-foreground)" },
  { tag: [tags.punctuation, tags.paren, tags.brace, tags.squareBracket], color: "var(--cm-tok-punctuation)" },
  { tag: tags.special(tags.name), color: "var(--primary)" },
]);

const triageEditorTheme = EditorView.theme({
  "&": {
    color: "var(--foreground)",
    backgroundColor: "transparent",
    fontFamily: "var(--font-mono)",
    fontSize: "0.8125rem",
    lineHeight: "1.5rem",
    "--cm-tok-keyword": "#4338ca",
    "--cm-tok-type": "#6d28d9",
    "--cm-tok-string": "#047857",
    "--cm-tok-identifier": "#0f766e",
    "--cm-tok-function": "#0369a1",
    "--cm-tok-number": "#b45309",
    "--cm-tok-comment": "color-mix(in oklch, var(--muted-foreground) 80%, transparent)",
    "--cm-tok-punctuation": "color-mix(in oklch, var(--muted-foreground) 85%, transparent)",
  },
  ".dark &": {
    "--cm-tok-keyword": "#a5b4fc",
    "--cm-tok-type": "#c4b5fd",
    "--cm-tok-string": "#34d399",
    "--cm-tok-identifier": "#5eead4",
    "--cm-tok-function": "#7dd3fc",
    "--cm-tok-number": "#fcd34d",
  },
  "&.cm-focused": {
    outline: "none",
  },
  ".cm-scroller": {
    overflow: "auto",
    fontFamily: "var(--font-mono)",
    lineHeight: "1.5rem",
  },
  ".cm-content": {
    padding: "0.625rem 0.75rem",
    caretColor: "var(--foreground)",
    minHeight: "var(--cm-min-height, 9rem)",
  },
  ".cm-line": {
    padding: "0",
  },
  ".cm-cursor, .cm-dropCursor": {
    borderLeftColor: "var(--foreground)",
    borderLeftWidth: "1.5px",
  },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection":
    {
      backgroundColor: "color-mix(in oklch, var(--primary) 20%, transparent)",
    },
  ".cm-activeLine": {
    backgroundColor: "color-mix(in oklch, var(--muted) 45%, transparent)",
  },
  ".cm-placeholder": {
    color: "color-mix(in oklch, var(--muted-foreground) 70%, transparent)",
  },
  ".cm-gutters": {
    backgroundColor: "color-mix(in oklch, var(--muted) 35%, transparent)",
    color: "color-mix(in oklch, var(--muted-foreground) 55%, transparent)",
    borderRight: "1px solid color-mix(in oklch, var(--border) 60%, transparent)",
    fontVariantNumeric: "tabular-nums",
    userSelect: "none",
  },
  ".cm-gutter.cm-lineNumbers .cm-gutterElement": {
    padding: "0 0.625rem",
    minWidth: "2.25rem",
    textAlign: "right",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "color-mix(in oklch, var(--muted) 75%, transparent)",
    color: "var(--muted-foreground)",
  },
  ".cm-matchingBracket": {
    backgroundColor: "color-mix(in oklch, var(--primary) 14%, transparent)",
    outline: "1px solid color-mix(in oklch, var(--primary) 30%, transparent)",
    borderRadius: "2px",
  },
  ".cm-tooltip": {
    border: "1px solid var(--border)",
    borderRadius: "0.5rem",
    backgroundColor: "var(--popover)",
    color: "var(--popover-foreground)",
    boxShadow: "0 8px 24px -6px rgb(0 0 0 / 0.14), 0 2px 6px -2px rgb(0 0 0 / 0.08)",
    overflow: "hidden",
    zIndex: "50",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul": {
    fontFamily: "var(--font-mono)",
    fontSize: "0.75rem",
    lineHeight: "1.25rem",
    maxHeight: "16rem",
    padding: "0.25rem",
    minWidth: "15rem",
    maxWidth: "26rem",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li": {
    display: "flex",
    alignItems: "center",
    gap: "0.5rem",
    padding: "0.25rem 0.5rem",
    borderRadius: "0.3125rem",
    color: "var(--popover-foreground)",
  },
  ".cm-tooltip.cm-tooltip-autocomplete > ul > li[aria-selected]": {
    backgroundColor: "var(--accent)",
    color: "var(--accent-foreground)",
  },
  ".cm-completionLabel": {
    flex: "0 1 auto",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  ".cm-completionMatchedText": {
    textDecoration: "none",
    fontWeight: "600",
    color: "var(--primary)",
  },
  ".cm-completionDetail": {
    marginLeft: "auto",
    paddingLeft: "0.75rem",
    fontStyle: "normal",
    fontSize: "0.6875rem",
    color: "var(--muted-foreground)",
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    maxWidth: "11rem",
  },
  ".cm-completionIcon": {
    width: "1rem",
    height: "1rem",
    padding: "0",
    margin: "0",
    flexShrink: "0",
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    borderRadius: "0.25rem",
    fontSize: "0.625rem",
    fontWeight: "600",
    opacity: "0.9",
    fontFamily: "var(--font-mono)",
  },
  ".cm-completionIcon-property": {
    backgroundColor: "color-mix(in oklch, var(--cm-tok-identifier) 14%, transparent)",
    color: "var(--cm-tok-identifier)",
  },
  ".cm-completionIcon-property::after": { content: '"C"' },
  ".cm-completionIcon-type": {
    backgroundColor: "color-mix(in oklch, var(--cm-tok-type) 14%, transparent)",
    color: "var(--cm-tok-type)",
  },
  ".cm-completionIcon-type::after": { content: '"T"' },
  ".cm-completionIcon-namespace": {
    backgroundColor: "color-mix(in oklch, var(--cm-tok-number) 14%, transparent)",
    color: "var(--cm-tok-number)",
  },
  ".cm-completionIcon-namespace::after": { content: '"D"' },
  ".cm-completionIcon-function": {
    backgroundColor: "color-mix(in oklch, var(--cm-tok-function) 14%, transparent)",
    color: "var(--cm-tok-function)",
  },
  ".cm-completionIcon-function::after": { content: '"ƒ"' },
  ".cm-completionIcon-keyword": {
    backgroundColor: "color-mix(in oklch, var(--cm-tok-keyword) 14%, transparent)",
    color: "var(--cm-tok-keyword)",
  },
  ".cm-completionIcon-keyword::after": { content: '"K"' },
  ".cm-completionIcon-variable": {
    backgroundColor: "color-mix(in oklch, var(--primary) 12%, transparent)",
    color: "var(--primary)",
  },
  ".cm-completionIcon-variable::after": { content: '"A"' },
});

function buildLanguageExtensions(schema?: SqlCompletionSchema | null): Extension {
  const bundle = buildClickHouseCompletions(schema);
  return [
    sql({
      dialect: ClickHouseDialect,
      schema: bundle.namespace,
      defaultSchema: schema?.database?.trim() || undefined,
      upperCaseKeywords: true,
    }),
    autocompletion({
      activateOnTyping: true,
      icons: true,
      override: [
        bundle.completionSource,
        keywordCompletionSource(ClickHouseDialect, true),
      ],
    }),
  ];
}

function findAssociatedLabel(id?: string): HTMLLabelElement | null {
  if (!id || typeof document === "undefined") return null;
  const escaped =
    typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(id)
      : id.replace(/["\\]/g, "\\$&");
  return document.querySelector<HTMLLabelElement>(`label[for="${escaped}"]`);
}

function buildContentAttributes({
  id,
  ariaLabel,
  ariaInvalid,
}: {
  id?: string;
  ariaLabel?: string;
  ariaInvalid?: boolean;
}): Extension {
  const attrs: Record<string, string> = {
    spellcheck: "false",
    autocapitalize: "off",
    autocomplete: "off",
    autocorrect: "off",
    "aria-invalid": ariaInvalid ? "true" : "false",
  };
  if (id) attrs.id = id;
  if (ariaLabel) {
    attrs["aria-label"] = ariaLabel;
  } else {
    const labelText = findAssociatedLabel(id)?.textContent?.trim();
    if (labelText) attrs["aria-label"] = labelText;
  }
  return EditorView.contentAttributes.of(attrs);
}

const externalSyncAnnotation = Annotation.define<boolean>();

const SUPPORTS_TEXT_RANGE_RECTS =
  typeof Range !== "undefined" && typeof Range.prototype.getClientRects === "function";

export interface SqlCodeMirrorEditorProps {
  id?: string;
  value: string;
  onChange: (value: string) => void;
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
 * CodeMirror 6 ClickHouse SQL editor with schema-aware table, column, alias,
 * database, and function autocomplete, styled to match Triage's calm aesthetic.
 */
export function SqlCodeMirrorEditor({
  id,
  value,
  onChange,
  schema,
  placeholder,
  minRows = 6,
  "aria-invalid": ariaInvalid,
  "aria-label": ariaLabel,
  disabled = false,
  onRunShortcut,
  showLineNumbers = true,
  className,
}: SqlCodeMirrorEditorProps) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const onChangeRef = useRef(onChange);
  const onRunShortcutRef = useRef(onRunShortcut);

  const languageCompartment = useRef(new Compartment());
  const editableCompartment = useRef(new Compartment());
  const placeholderCompartment = useRef(new Compartment());
  const attributesCompartment = useRef(new Compartment());
  const lineNumbersCompartment = useRef(new Compartment());

  onChangeRef.current = onChange;
  onRunShortcutRef.current = onRunShortcut;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbersCompartment.current.of(showLineNumbers ? lineNumbers() : []),
        history(),
        SUPPORTS_TEXT_RANGE_RECTS ? drawSelection() : [],
        dropCursor(),
        indentOnInput(),
        indentUnit.of("  "),
        bracketMatching(),
        closeBrackets(),
        highlightActiveLine(),
        highlightActiveLineGutter(),
        syntaxHighlighting(triageHighlightStyle),
        triageEditorTheme,
        languageCompartment.current.of(buildLanguageExtensions(schema)),
        editableCompartment.current.of([
          EditorView.editable.of(!disabled),
          EditorState.readOnly.of(disabled),
        ]),
        placeholderCompartment.current.of(placeholder ? cmPlaceholder(placeholder) : []),
        attributesCompartment.current.of(buildContentAttributes({ id, ariaLabel, ariaInvalid })),
        Prec.highest(
          keymap.of([
            {
              key: "Mod-Enter",
              run: () => {
                if (!onRunShortcutRef.current) return false;
                onRunShortcutRef.current();
                return true;
              },
            },
            {
              key: "Tab",
              run: (view) => {
                if (acceptCompletion(view)) return true;
                return indentWithTab.run ? indentWithTab.run(view) : false;
              },
            },
            {
              key: "Ctrl-Space",
              run: startCompletion,
            },
          ]),
        ),
        keymap.of([...completionKeymap, ...closeBracketsKeymap, ...defaultKeymap, ...historyKeymap]),
        EditorView.updateListener.of((update) => {
          if (
            update.docChanged &&
            !update.transactions.every((tr) => tr.annotation(externalSyncAnnotation))
          ) {
            onChangeRef.current(update.state.doc.toString());
          }
        }),
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;

    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // Mount once; subsequent prop changes are applied via Compartments and controlled sync below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Sync external value changes without breaking cursor/undo history when unchanged.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (value !== current) {
      view.dispatch({
        changes: { from: 0, to: current.length, insert: value },
        annotations: [externalSyncAnnotation.of(true), Transaction.addToHistory.of(false)],
      });
    }
  }, [value]);

  // Reconfigure schema/autocomplete without destroying editor state.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: languageCompartment.current.reconfigure(buildLanguageExtensions(schema)),
    });
  }, [schema]);

  // Reconfigure read-only/disabled state.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: editableCompartment.current.reconfigure([
        EditorView.editable.of(!disabled),
        EditorState.readOnly.of(disabled),
      ]),
    });
  }, [disabled]);

  // Reconfigure placeholder.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: placeholderCompartment.current.reconfigure(placeholder ? cmPlaceholder(placeholder) : []),
    });
  }, [placeholder]);

  // Forward clicks on `<label htmlFor={id}>` to focus the CodeMirror contenteditable surface.
  useEffect(() => {
    const label = findAssociatedLabel(id);
    if (!label) return;
    const handleClick = (event: MouseEvent) => {
      const view = viewRef.current;
      if (!view || disabled) return;
      event.preventDefault();
      view.focus();
    };
    label.addEventListener("click", handleClick);
    return () => label.removeEventListener("click", handleClick);
  }, [id, disabled]);

  // Reconfigure accessibility attributes.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: attributesCompartment.current.reconfigure(
        buildContentAttributes({ id, ariaLabel, ariaInvalid }),
      ),
    });
  }, [id, ariaLabel, ariaInvalid]);

  // Reconfigure line numbers visibility.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    view.dispatch({
      effects: lineNumbersCompartment.current.reconfigure(showLineNumbers ? lineNumbers() : []),
    });
  }, [showLineNumbers]);

  const minHeight = `calc(${minRows} * 1.5rem + 1.25rem)`;

  return (
    <div
      data-slot="code-editor"
      data-engine="codemirror"
      data-language="sql"
      aria-disabled={disabled || undefined}
      style={{ ["--cm-min-height" as string]: minHeight }}
      className={cn(
        "relative w-full overflow-hidden rounded-md border border-input bg-card shadow-xs transition-[color,box-shadow] dark:bg-input/30",
        "focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50",
        ariaInvalid &&
          "border-destructive ring-destructive/20 focus-within:border-destructive focus-within:ring-destructive/20 dark:ring-destructive/40 dark:focus-within:ring-destructive/40",
        disabled && "cursor-not-allowed opacity-50",
        className,
      )}
    >
      <div ref={hostRef} className="w-full" />
    </div>
  );
}

export default SqlCodeMirrorEditor;
