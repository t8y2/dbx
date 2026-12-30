// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { Compartment } from "@codemirror/state";
import { EditorView, type DecorationSet, type ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { createQueryEditorCodeMirrorRuntime } from "../queryEditorCodeMirrorRuntime";
import { configureQueryEditorSqlExtensions } from "../queryEditorSqlExtensions";

let view: EditorView;
afterEach(() => {
  view?.destroy();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function mount(doc: string, bounded = true, myBatis = () => true) {
  const runtime = createQueryEditorCodeMirrorRuntime();
  const modules = await runtime.load();
  const configured = configureQueryEditorSqlExtensions({
    runtime,
    modules,
    props: { databaseType: "mysql", dialect: "mysql" },
    sqlBehaviorDialect: () => "mysql",
    sqlStatementParameterOptions: () => ({ databaseType: "mysql", enabledSyntaxes: myBatis() ? ["mybatis"] : [] }),
    sqlDriverProfile: { value: undefined },
    completion: {},
    batchSelection: {},
    diagnostics: {},
    statementBoundaries: {},
    queryEditorSelectionLanguage: () => "sql",
    boundedAnalysisEnabled: () => bounded,
    syntaxParsingEnabled: () => !bounded,
  } as unknown as Parameters<typeof configureQueryEditorSqlExtensions>[0]);
  const parse = vi.fn(runtime.parseSqlWindowTree!);
  runtime.parseSqlWindowTree = parse;
  const extensions = configured.buildSqlSemanticHighlightExtension();
  if (!Array.isArray(extensions)) throw new Error("Expected SQL semantic extensions");
  const plugin = extensions[1] as ViewPlugin<{ decorations: DecorationSet; update(update: ViewUpdate): void }>;
  const compartment = new Compartment();
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame"] });
  view = new EditorView({ parent: document.body, doc, extensions: [compartment.of(plugin), ...(bounded ? [] : [modules.langSql.sql()])] });
  const ranges = Array.from({ length: view.state.doc.lines }, (_, index) => {
    const line = view.state.doc.line(index + 1);
    return { from: line.from, to: Math.min(line.to, line.from + 24000) };
  });
  Object.defineProperty(view, "visibleRanges", { get: () => ranges });
  const instance = view.plugin(plugin)!;
  return { parse, compartment, instance, ranges };
}

function scroll(instance: { update(update: ViewUpdate): void }) {
  instance.update({ view, transactions: [], viewportChanged: true } as unknown as ViewUpdate);
}

const insert = "INSERT INTO orders VALUES ('" + "x".repeat(100000) + "');";

it("splits fragmented long-line viewports across frames and pins all visible windows", async () => {
  const { parse, instance, ranges } = await mount(Array(45).fill(insert).join("\n"));
  vi.advanceTimersByTime(100);
  expect(parse).toHaveBeenCalledTimes(1);
  for (let i = 2; i <= 45; i++) {
    vi.advanceTimersToNextFrame();
    expect(parse).toHaveBeenCalledTimes(i);
  }
  const starts: number[] = [];
  instance.decorations.between(0, view.state.doc.length, (from) => {
    starts.push(from);
  });
  expect(starts).toEqual(ranges.map((range) => range.from + "INSERT INTO ".length));
  scroll(instance);
  vi.advanceTimersByTime(500);
  expect(parse).toHaveBeenCalledTimes(45);
});

it("cancels pending frames on edits and language changes", async () => {
  const { parse, compartment } = await mount(Array(4).fill(insert).join("\n"));
  vi.advanceTimersByTime(100);
  expect(parse).toHaveBeenCalledTimes(1);
  view.dispatch({ changes: { from: 12, to: 18, insert: "ledger" } });
  vi.advanceTimersByTime(99);
  expect(parse).toHaveBeenCalledTimes(1);
  vi.advanceTimersByTime(1);
  expect(parse.mock.calls[1]?.[0]).toContain("ledger");
  view.dispatch({ effects: compartment.reconfigure([]) });
  vi.advanceTimersByTime(500);
  expect(parse).toHaveBeenCalledTimes(2);
});

it("prewarms small documents immediately from the existing grammar", async () => {
  const { parse, instance } = await mount("select * from orders", false);
  expect(instance.decorations.size).toBe(1);
  expect(parse).not.toHaveBeenCalled();
});

it("abandons off-screen work and reuses the visible prefix after an interrupted scroll", async () => {
  const { parse, instance, ranges } = await mount(Array(40).fill(insert).join("\n"));
  vi.advanceTimersByTime(100);
  expect(parse).toHaveBeenCalledTimes(1);
  ranges.splice(1, 38);
  scroll(instance);
  vi.advanceTimersByTime(500);
  expect(parse).toHaveBeenCalledTimes(2);
  expect(instance.decorations.size).toBe(2);
});

it("cancels remaining work on destruction", async () => {
  const { parse } = await mount(Array(4).fill(insert).join("\n"));
  vi.advanceTimersByTime(100);
  view.destroy();
  vi.advanceTimersByTime(500);
  expect(parse).toHaveBeenCalledTimes(1);
});

it("does not reuse a MyBatis window parser after disabling placeholders", async () => {
  let enabled = true;
  const sql = "SELECT #{id} FROM tasks";
  const { parse } = await mount(sql, true, () => enabled);
  const token = () => parse(sql).resolveInner(sql.indexOf("id") + 1, -1).name;
  expect(token()).toBe("SqlParameter");
  enabled = false;
  expect(token()).toBe("LineComment");
  enabled = true;
  expect(token()).toBe("SqlParameter");
});
