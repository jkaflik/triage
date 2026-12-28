// @vitest-environment jsdom
import { CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { EditorState } from "@codemirror/state";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SqlCompletionSchema } from "./code-editor";
import { DatabaseCombobox } from "./database-combobox";
import {
  ClickHouseDialect,
  SqlCodeMirrorEditor,
  buildClickHouseCompletions,
  extractSqlTableRefs,
  quoteClickHouseIdent,
} from "./sql-codemirror-editor";

if (typeof globalThis.ResizeObserver === "undefined") {
  class ResizeObserverStub {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
}
if (typeof Element !== "undefined" && typeof Element.prototype.scrollIntoView !== "function") {
  Element.prototype.scrollIntoView = () => {};
}

afterEach(() => {
  cleanup();
});

const SAMPLE_SCHEMA: SqlCompletionSchema = {
  database: "observability",
  databases: ["default", "observability", "analytics", "system"],
  tables: [
    {
      name: "http_requests",
      engine: "MergeTree",
      columns: [
        { name: "service", type: "String" },
        { name: "status_code", type: "UInt16" },
        { name: "duration_ms", type: "Float64" },
      ],
    },
    {
      name: "error_logs",
      engine: "ReplacingMergeTree",
      columns: [
        { name: "service", type: "String" },
        { name: "message", type: "String" },
      ],
    },
  ],
  functions: ["customAggFunc", "countIf"],
};

function runCompletion(doc: string, pos: number, schema: SqlCompletionSchema = SAMPLE_SCHEMA, explicit = false) {
  const bundle = buildClickHouseCompletions(schema);
  const state = EditorState.create({
    doc,
    extensions: [ClickHouseDialect.language],
  });
  const ctx = new CompletionContext(state, pos, explicit);
  return bundle.completionSource(ctx) as CompletionResult | null;
}

describe("extractSqlTableRefs", () => {
  it("extracts simple FROM, db.table, explicit AS alias, implicit alias, JOIN, and FINAL", () => {
    const sql = [
      "SELECT r.service, e.message",
      "FROM observability.http_requests FINAL AS r",
      "LEFT JOIN error_logs e ON r.service = e.service",
      "INNER JOIN `analytics`.`sessions` ON r.service = sessions.service",
      "FROM raw_events WHERE 1 = 1",
    ].join("\n");

    expect(extractSqlTableRefs(sql)).toEqual([
      { database: "observability", table: "http_requests", alias: "r" },
      { table: "error_logs", alias: "e" },
      { database: "analytics", table: "sessions" },
      { table: "raw_events" },
    ]);
  });

  it("ignores FROM/JOIN clauses inside comments and string literals", () => {
    const sql = [
      "-- FROM ignored_line_comment",
      "// JOIN ignored_slash_comment",
      "/* FROM ignored_block_comment */",
      "SELECT 'FROM ignored_string' AS label",
      "FROM http_requests WHERE message != 'JOIN ignored_escaped\\'s'",
    ].join("\n");

    expect(extractSqlTableRefs(sql)).toEqual([{ table: "http_requests" }]);
  });

  it("does not treat clause keywords as implicit aliases", () => {
    expect(extractSqlTableRefs("SELECT * FROM http_requests GROUP BY service")).toEqual([
      { table: "http_requests" },
    ]);
    expect(extractSqlTableRefs("SELECT * FROM http_requests LIMIT 10")).toEqual([
      { table: "http_requests" },
    ]);
  });

  it("extracts both tables and alias across a plain JOIN without swallowing JOIN", () => {
    expect(extractSqlTableRefs("SELECT b. FROM foo JOIN bar b ON foo.id = b.id")).toEqual([
      { table: "foo" },
      { table: "bar", alias: "b" },
    ]);
  });
});

describe("quoteClickHouseIdent", () => {
  it("quotes identifiers with special characters and doubles embedded backticks", () => {
    expect(quoteClickHouseIdent("http_requests")).toBe("http_requests");
    expect(quoteClickHouseIdent("my-table")).toBe("`my-table`");
    expect(quoteClickHouseIdent("col-1")).toBe("`col-1`");
    expect(quoteClickHouseIdent("weird`name")).toBe("`weird``name`");
  });
});

describe("buildClickHouseCompletions", () => {
  it("completes alias. with only the aliased table's columns", () => {
    const doc = "SELECT r. FROM http_requests AS r JOIN error_logs e ON r.service = e.service";
    const result = runCompletion(doc, "SELECT r.".length);
    expect(result).not.toBeNull();
    expect(result!.options.map((o) => o.label)).toEqual(["service", "status_code", "duration_ms"]);
    expect(result!.options.every((o) => o.type === "property" && o.boost === 90)).toBe(true);
  });

  it("completes table. directly even when not yet in FROM clause", () => {
    const doc = "SELECT error_logs.";
    const result = runCompletion(doc, doc.length);
    expect(result).not.toBeNull();
    expect(result!.options.map((o) => o.label)).toEqual(["service", "message"]);
  });

  it("completes db. with tables in the active database", () => {
    const doc = "SELECT * FROM observability.";
    const result = runCompletion(doc, doc.length);
    expect(result).not.toBeNull();
    expect(result!.options.map((o) => o.label)).toEqual(["http_requests", "error_logs"]);
    expect(result!.options.every((o) => o.type === "type" && o.boost === 80)).toBe(true);
  });

  it("completes db.table. with columns of that table", () => {
    const doc = "SELECT observability.http_requests.";
    const result = runCompletion(doc, doc.length);
    expect(result).not.toBeNull();
    expect(result!.options.map((o) => o.label)).toEqual(["service", "status_code", "duration_ms"]);
  });

  it("boosts unqualified columns from referenced tables above tables and functions", () => {
    const doc = "SELECT st FROM http_requests";
    const result = runCompletion(doc, "SELECT st".length);
    expect(result).not.toBeNull();
    const statusCol = result!.options.find((o) => o.label === "status_code");
    const tableOpt = result!.options.find((o) => o.label === "http_requests");
    const fnOpt = result!.options.find((o) => o.label === "countIf");
    expect(statusCol?.type).toBe("property");
    expect(statusCol?.boost).toBeGreaterThan(tableOpt?.boost ?? 0);
    expect(tableOpt?.boost).toBeGreaterThan(fnOpt?.boost ?? 0);
  });

  it("merges curated ClickHouse functions with live schema.functions without duplicates", () => {
    const bundle = buildClickHouseCompletions(SAMPLE_SCHEMA);
    expect(bundle.functions).toContain("customAggFunc");
    expect(bundle.functions).toContain("toStartOfFiveMinutes");
    expect(bundle.functions.filter((name) => name === "countIf")).toHaveLength(1);
  });

  it("suppresses completions inside strings and comments", () => {
    const lineComment = "-- SELECT http_requests";
    expect(runCompletion(lineComment, lineComment.length, SAMPLE_SCHEMA, true)).toBeNull();

    const blockComment = "/* http_requests */";
    expect(runCompletion(blockComment, "/* http_".length, SAMPLE_SCHEMA, true)).toBeNull();

    const singleQuoted = "SELECT 'http_requests'";
    expect(runCompletion(singleQuoted, "SELECT 'http_".length, SAMPLE_SCHEMA, true)).toBeNull();
  });

  it("suggests joined table columns after plain JOIN alias dot", () => {
    const joinSchema: SqlCompletionSchema = {
      database: "analytics",
      databases: ["analytics"],
      tables: [
        { name: "foo", columns: [{ name: "id", type: "UInt64" }] },
        { name: "bar", columns: [{ name: "id", type: "UInt64" }, { name: "payload", type: "String" }] },
      ],
      functions: [],
    };
    const doc = "SELECT b. FROM foo JOIN bar b ON foo.id = b.id";
    const result = runCompletion(doc, "SELECT b.".length, joinSchema);
    expect(result).not.toBeNull();
    expect(result!.options.map((o) => o.label)).toEqual(["id", "payload"]);
  });

  it("quotes special identifiers in apply values while keeping labels readable", () => {
    const specialSchema: SqlCompletionSchema = {
      database: "my-db",
      databases: ["my-db"],
      tables: [
        {
          name: "my-table",
          engine: "MergeTree",
          columns: [
            { name: "col-1", type: "String" },
            { name: "normal_col", type: "UInt64" },
          ],
        },
      ],
      functions: [],
    };

    const tableRes = runCompletion("SELECT * FROM my", "SELECT * FROM my".length, specialSchema);
    expect(tableRes).not.toBeNull();
    const tableOpt = tableRes!.options.find((o) => o.label === "my-table");
    expect(tableOpt?.apply).toBe("`my-table`");
    const dbOpt = tableRes!.options.find((o) => o.label === "my-db");
    expect(dbOpt?.apply).toBe("`my-db`");

    const colRes = runCompletion("SELECT `my-table`.", "SELECT `my-table`.".length, specialSchema);
    expect(colRes).not.toBeNull();
    const specialCol = colRes!.options.find((o) => o.label === "col-1");
    expect(specialCol?.apply).toBe("`col-1`");
    const normalCol = colRes!.options.find((o) => o.label === "normal_col");
    expect(normalCol?.apply).toBeUndefined();
  });

  it("qualifies ambiguous unqualified columns across joined tables", () => {
    const joinSchema: SqlCompletionSchema = {
      database: "observability",
      databases: ["observability"],
      tables: [
        {
          name: "http_requests",
          columns: [
            { name: "timestamp", type: "DateTime" },
            { name: "status_code", type: "UInt16" },
          ],
        },
        {
          name: "service_errors",
          columns: [
            { name: "timestamp", type: "DateTime" },
            { name: "error_msg", type: "String" },
          ],
        },
      ],
      functions: [],
    };

    const doc = "SELECT ti FROM http_requests r JOIN service_errors e ON r.timestamp = e.timestamp";
    const result = runCompletion(doc, "SELECT ti".length, joinSchema);
    expect(result).not.toBeNull();
    const rTs = result!.options.find((o) => o.apply === "r.timestamp");
    const eTs = result!.options.find((o) => o.apply === "e.timestamp");
    const status = result!.options.find((o) => o.label === "status_code");
    expect(rTs?.label).toBe("r.timestamp");
    expect(eTs?.label).toBe("e.timestamp");
    expect(status?.apply).toBeUndefined();
  });

  it("does not emit onChange when value is synced externally", () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <SqlCodeMirrorEditor id="sql-sync-test" value="SELECT 1" onChange={onChange} />,
    );
    rerender(<SqlCodeMirrorEditor id="sql-sync-test" value="SELECT 2" onChange={onChange} />);
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe("DatabaseCombobox", () => {
  function ComboboxHarness({
    initial = "",
    allowClear = false,
    chooseLabel,
    systemGroupLabel,
    searchPlaceholder,
  }: {
    initial?: string;
    allowClear?: boolean;
    chooseLabel?: string;
    systemGroupLabel?: string;
    searchPlaceholder?: string;
  }) {
    const [value, setValue] = useState(initial);
    return (
      <div>
        <label htmlFor="db-combo">Database</label>
        <DatabaseCombobox
          id="db-combo"
          value={value}
          onChange={setValue}
          databases={["analytics", "default", "observability", "system", "information_schema"]}
          defaultDatabase="observability"
          allowClear={allowClear}
          clearLabel="Use source default"
          defaultBadgeLabel="Default"
          useCustomLabel={(name) => `Use "${name}"`}
          chooseLabel={chooseLabel}
          systemGroupLabel={systemGroupLabel}
          searchPlaceholder={searchPlaceholder}
        />
      </div>
    );
  }

  it("supports free-text typing, default badge, system group, selecting, and clearing", () => {
    render(<ComboboxHarness allowClear />);
    const input = screen.getByLabelText("Database") as HTMLInputElement;

    expect(input.getAttribute("role")).toBe("combobox");
    expect(input.getAttribute("aria-expanded")).toBe("false");
    expect(input.getAttribute("aria-autocomplete")).toBe("list");
    const listId = input.getAttribute("aria-controls");
    expect(listId).toBeTruthy();

    fireEvent.change(input, { target: { value: "custom_db" } });
    expect(input.value).toBe("custom_db");

    fireEvent.click(screen.getByRole("button", { name: "Choose database" }));
    expect(input.getAttribute("aria-expanded")).toBe("true");
    const openListId = input.getAttribute("aria-controls");
    expect(openListId).toBeTruthy();
    expect(document.getElementById(openListId!)?.getAttribute("role")).toBe("listbox");
    expect(screen.getByLabelText("Search databases…")).toBeTruthy();
    expect(screen.getByText("Databases")).toBeTruthy();
    expect(screen.getByText("System")).toBeTruthy();
    expect(screen.getByText("Default")).toBeTruthy();
    expect(screen.getByRole("option", { name: /system/ })).toBeTruthy();
    expect(screen.getByRole("option", { name: /information_schema/ })).toBeTruthy();

    fireEvent.click(screen.getByRole("option", { name: /observability/ }));
    expect(input.value).toBe("observability");
    expect(input.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(screen.getByRole("button", { name: "Use source default" }));
    expect(input.value).toBe("");
  });

  it("renders localized chooseLabel and systemGroupLabel", () => {
    render(
      <ComboboxHarness
        chooseLabel="Wybierz bazę danych"
        systemGroupLabel="Systemowe"
        searchPlaceholder="Szukaj baz danych…"
      />,
    );
    const trigger = screen.getByRole("button", { name: "Wybierz bazę danych" });
    expect(trigger.getAttribute("title")).toBe("Wybierz bazę danych");
    fireEvent.click(trigger);
    expect(screen.getByText("Systemowe")).toBeTruthy();
    expect(screen.getByLabelText("Szukaj baz danych…")).toBeTruthy();
  });

  it("offers custom value option when search does not match discovered databases", () => {
    render(<ComboboxHarness />);
    const input = screen.getByLabelText("Database") as HTMLInputElement;

    fireEvent.click(screen.getByRole("button", { name: "Choose database" }));
    fireEvent.change(screen.getByPlaceholderText("Search databases…"), { target: { value: "staging_db" } });
    fireEvent.click(screen.getByRole("option", { name: 'Use "staging_db"' }));
    expect(input.value).toBe("staging_db");
  });
});
