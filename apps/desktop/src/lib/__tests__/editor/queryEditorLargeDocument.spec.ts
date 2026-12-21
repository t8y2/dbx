import { describe, expect, it } from "vitest";
import { MAX_PERSISTED_TAB_SQL_CHARS } from "@/lib/app/openTabsPersistence";
import {
  QUERY_EDITOR_FULL_FEATURE_MAX_DOCUMENT_LENGTH,
  QUERY_EDITOR_FULL_FEATURE_MAX_LINE_COUNT,
  QUERY_EDITOR_SYNTAX_PARSE_MAX_DOCUMENT_LENGTH,
  shouldAnalyzeSqlInBackground,
  shouldParseQueryEditorSyntax,
  shouldUseQueryEditorLargeDocumentMode,
  shouldUseQueryEditorLargeDocumentModeForSize,
} from "@/lib/editor/queryEditorLargeDocument";

describe("query editor large document policy", () => {
  it("schedules dense SQL in the background without changing feature availability", () => {
    expect(shouldAnalyzeSqlInBackground(150_000, 1)).toBe(true);
    expect(shouldAnalyzeSqlInBackground(20_000, 2000)).toBe(true);
    expect(shouldAnalyzeSqlInBackground(500, 10)).toBe(false);
    expect(shouldUseQueryEditorLargeDocumentModeForSize(150_000, 1)).toBe(false);
  });

  it("keeps the default feature set through the configured budget", () => {
    expect(shouldUseQueryEditorLargeDocumentMode("x".repeat(QUERY_EDITOR_FULL_FEATURE_MAX_DOCUMENT_LENGTH))).toBe(false);
  });

  it("switches to bounded features above the configured budget", () => {
    expect(shouldUseQueryEditorLargeDocumentMode("x".repeat(QUERY_EDITOR_FULL_FEATURE_MAX_DOCUMENT_LENGTH + 1))).toBe(true);
  });

  it("keeps full features through the configured line budget", () => {
    const document = Array.from({ length: QUERY_EDITOR_FULL_FEATURE_MAX_LINE_COUNT }, () => "SELECT 1;").join("\n");

    expect(shouldUseQueryEditorLargeDocumentMode(document)).toBe(false);
    expect(shouldUseQueryEditorLargeDocumentModeForSize(document.length, QUERY_EDITOR_FULL_FEATURE_MAX_LINE_COUNT)).toBe(false);
  });

  it("switches to bounded features above the configured line budget", () => {
    const lineCount = QUERY_EDITOR_FULL_FEATURE_MAX_LINE_COUNT + 1;
    const document = Array.from({ length: lineCount }, () => "SELECT 1;").join("\n");

    expect(document.length).toBeLessThan(QUERY_EDITOR_FULL_FEATURE_MAX_DOCUMENT_LENGTH);
    expect(shouldUseQueryEditorLargeDocumentMode(document)).toBe(true);
    expect(shouldUseQueryEditorLargeDocumentModeForSize(document.length, lineCount)).toBe(true);
  });

  it("parses syntax through the grammar budget and stops above it", () => {
    expect(shouldParseQueryEditorSyntax(QUERY_EDITOR_SYNTAX_PARSE_MAX_DOCUMENT_LENGTH)).toBe(true);
    expect(shouldParseQueryEditorSyntax(QUERY_EDITOR_SYNTAX_PARSE_MAX_DOCUMENT_LENGTH + 1)).toBe(false);
  });

  it("keeps the grammar budget above the bounded-analysis budget so the grammar covers every ordinary document", () => {
    expect(QUERY_EDITOR_SYNTAX_PARSE_MAX_DOCUMENT_LENGTH).toBeGreaterThan(QUERY_EDITOR_FULL_FEATURE_MAX_DOCUMENT_LENGTH);
  });

  it("keeps the grammar budget below the persisted tab truncation cap so truncated restored tabs open in stream mode", () => {
    expect(QUERY_EDITOR_SYNTAX_PARSE_MAX_DOCUMENT_LENGTH).toBeLessThan(MAX_PERSISTED_TAB_SQL_CHARS);
    expect(shouldParseQueryEditorSyntax(MAX_PERSISTED_TAB_SQL_CHARS)).toBe(false);
  });
});
