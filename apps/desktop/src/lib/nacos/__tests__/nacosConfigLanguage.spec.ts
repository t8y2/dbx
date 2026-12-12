import { toggleComment } from "@codemirror/commands";
import { EditorSelection, EditorState, type Transaction } from "@codemirror/state";
import { describe, expect, it, vi } from "vitest";

import { inferNacosConfigFormat, loadNacosConfigLanguage, nacosConfigCommentTokens, nacosConfigSupportsComments, normalizeNacosConfigFormat, resolveNacosConfigFormat } from "../nacosConfigLanguage";

async function toggleMultiLineComment(format: string, doc: string) {
  const extensions = await loadNacosConfigLanguage(format);
  let state = EditorState.create({
    doc,
    selection: EditorSelection.single(0, doc.length),
    extensions,
  });
  const dispatch = vi.fn((transaction: Transaction) => {
    state = transaction.state;
  });
  const target = {
    get state() {
      return state;
    },
    dispatch,
  };
  const firstHandled = toggleComment(target as never);
  const commentedDoc = state.doc.toString();
  state = state.update({ selection: EditorSelection.single(0, state.doc.length) }).state;
  const secondHandled = toggleComment(target as never);
  const uncommentedDoc = state.doc.toString();

  return { firstHandled, secondHandled, commentedDoc, uncommentedDoc };
}

describe("Nacos config format helpers", () => {
  it("normalizes config type aliases and trims or lowercases raw values", () => {
    expect(normalizeNacosConfigFormat()).toBe("");
    expect(normalizeNacosConfigFormat("   ")).toBe("");
    expect(normalizeNacosConfigFormat("txt")).toBe("text");
    expect(normalizeNacosConfigFormat("YML")).toBe("yaml");
    expect(normalizeNacosConfigFormat("Props")).toBe("properties");
    expect(normalizeNacosConfigFormat("  JSON  ")).toBe("json");
    expect(normalizeNacosConfigFormat("toml")).toBe("toml");
  });

  it("infers formats from dataId extensions with aliases and unknown fallback", () => {
    expect(inferNacosConfigFormat("app.yml")).toBe("yaml");
    expect(inferNacosConfigFormat("app.yaml")).toBe("yaml");
    expect(inferNacosConfigFormat("app.TXT")).toBe("text");
    expect(inferNacosConfigFormat("app.properties")).toBe("properties");
    expect(inferNacosConfigFormat("app.json")).toBe("json");
    expect(inferNacosConfigFormat("app.xml")).toBe("xml");
    expect(inferNacosConfigFormat("app.html")).toBe("html");
    expect(inferNacosConfigFormat("app.toml")).toBe("toml");
    expect(inferNacosConfigFormat("app.text")).toBe("text");
    expect(inferNacosConfigFormat("docker.jar")).toBe("");
    expect(inferNacosConfigFormat("no-extension")).toBe("");
    expect(inferNacosConfigFormat()).toBe("");
  });

  it("prefers normalized config type, then dataId inference, then text", () => {
    expect(resolveNacosConfigFormat("yaml", "app.json")).toBe("yaml");
    expect(resolveNacosConfigFormat("YML", "")).toBe("yaml");
    expect(resolveNacosConfigFormat("", "app.yml")).toBe("yaml");
    expect(resolveNacosConfigFormat(undefined, "app")).toBe("text");
    expect(resolveNacosConfigFormat("", "")).toBe("text");
  });

  it("exposes comment tokens only for comment-capable formats", () => {
    expect(nacosConfigCommentTokens("yaml")).toEqual({ line: "#" });
    expect(nacosConfigCommentTokens("yml")).toEqual({ line: "#" });
    expect(nacosConfigCommentTokens("properties")).toEqual({ line: "#" });
    expect(nacosConfigCommentTokens("props")).toEqual({ line: "#" });
    expect(nacosConfigCommentTokens("toml")).toEqual({ line: "#" });
    expect(nacosConfigCommentTokens("xml")).toEqual({ block: { open: "<!--", close: "-->" } });
    expect(nacosConfigCommentTokens("html")).toEqual({ block: { open: "<!--", close: "-->" } });
    expect(nacosConfigCommentTokens("json")).toBeUndefined();
    expect(nacosConfigCommentTokens("text")).toBeUndefined();

    expect(nacosConfigSupportsComments("yaml")).toBe(true);
    expect(nacosConfigSupportsComments("properties")).toBe(true);
    expect(nacosConfigSupportsComments("toml")).toBe(true);
    expect(nacosConfigSupportsComments("xml")).toBe(true);
    expect(nacosConfigSupportsComments("html")).toBe(true);
    expect(nacosConfigSupportsComments("json")).toBe(false);
    expect(nacosConfigSupportsComments("text")).toBe(false);
  });

  it.each([
    ["yaml", "host: db1\nport: 3306", "# host: db1\n# port: 3306"],
    ["properties", "db.host=127.0.0.1\ndb.port=3306", "# db.host=127.0.0.1\n# db.port=3306"],
    ["toml", 'host = "127.0.0.1"\nport = 3306', '# host = "127.0.0.1"\n# port = 3306'],
    ["xml", "<db>\n  <host>127.0.0.1</host>\n</db>", "<!-- <db>\n  <host>127.0.0.1</host>\n</db> -->"],
    ["html", "<div>\n  <span>ok</span>\n</div>", "<!-- <div>\n  <span>ok</span>\n</div> -->"],
  ])("toggles multi-line comments and restores content for %s", async (format, doc, expectedCommented) => {
    const result = await toggleMultiLineComment(format, doc);
    expect(result.firstHandled).toBe(true);
    expect(result.commentedDoc).toBe(expectedCommented);
    expect(result.secondHandled).toBe(true);
    expect(result.uncommentedDoc).toBe(doc);
  });

  it.each(["json", "text"])("does not comment unsupported format %s", async (format) => {
    const doc = '{"host": "127.0.0.1"}';
    const result = await toggleMultiLineComment(format, doc);
    expect(result.firstHandled).toBe(false);
    expect(result.commentedDoc).toBe(doc);
  });
});
