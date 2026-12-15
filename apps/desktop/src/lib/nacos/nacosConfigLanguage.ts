import { StreamLanguage } from "@codemirror/language";
import { EditorState, type Extension } from "@codemirror/state";

type NacosConfigCommentTokens = {
  line?: string;
  block?: { open: string; close: string };
};

export function normalizeNacosConfigFormat(value?: string): string {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return "";
  if (normalized === "txt") return "text";
  if (normalized === "yml") return "yaml";
  if (normalized === "props") return "properties";
  return normalized;
}

export function inferNacosConfigFormat(dataId?: string): string {
  const ext = dataId?.trim().toLowerCase().split(".").pop() || "";
  if (ext === "yml") return "yaml";
  if (["yaml", "json", "xml", "html", "properties", "toml", "text"].includes(ext)) return ext;
  if (ext === "txt") return "text";
  return "";
}

export function resolveNacosConfigFormat(configType?: string, dataId?: string): string {
  return normalizeNacosConfigFormat(configType) || inferNacosConfigFormat(dataId) || "text";
}

export function nacosConfigCommentTokens(format?: string): NacosConfigCommentTokens | undefined {
  switch (normalizeNacosConfigFormat(format)) {
    case "yaml":
    case "properties":
    case "toml":
      return { line: "#" };
    case "xml":
    case "html":
      return { block: { open: "<!--", close: "-->" } };
    default:
      return undefined;
  }
}

export function nacosConfigSupportsComments(format?: string): boolean {
  return !!nacosConfigCommentTokens(format);
}

function withNacosConfigCommentTokens(format: string, extensions: Extension[]): Extension[] {
  const commentTokens = nacosConfigCommentTokens(format);
  return commentTokens ? [...extensions, EditorState.languageData.of(() => [{ commentTokens }])] : extensions;
}

export async function loadNacosConfigLanguage(format: string): Promise<Extension[]> {
  const normalizedFormat = normalizeNacosConfigFormat(format);
  switch (normalizedFormat) {
    case "json": {
      const { json } = await import("@codemirror/lang-json");
      return withNacosConfigCommentTokens(normalizedFormat, [json()]);
    }
    case "yaml": {
      const { yaml } = await import("@codemirror/lang-yaml");
      return withNacosConfigCommentTokens(normalizedFormat, [yaml()]);
    }
    case "xml": {
      const { xml } = await import("@codemirror/lang-xml");
      return withNacosConfigCommentTokens(normalizedFormat, [xml()]);
    }
    case "html": {
      const { html } = await import("@codemirror/lang-html");
      return withNacosConfigCommentTokens(normalizedFormat, [html({ matchClosingTags: false })]);
    }
    case "properties": {
      const { properties } = await import("@codemirror/legacy-modes/mode/properties");
      return withNacosConfigCommentTokens(normalizedFormat, [StreamLanguage.define(properties)]);
    }
    case "toml": {
      const { toml } = await import("@codemirror/legacy-modes/mode/toml");
      return withNacosConfigCommentTokens(normalizedFormat, [StreamLanguage.define(toml)]);
    }
    default:
      return [];
  }
}
