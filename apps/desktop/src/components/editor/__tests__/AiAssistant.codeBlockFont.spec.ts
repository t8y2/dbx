// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { aiConversationTypographyCssVariables } from "@/lib/ai/aiTypography";

const aiAssistantSource = readFileSync(path.resolve(import.meta.dirname, "../AiAssistant.vue"), "utf8");
const scopedStyleMatch = aiAssistantSource.match(/<style scoped>([\s\S]*?)<\/style>/);
const scopedStyle = scopedStyleMatch?.[1] ?? "";

function extractRuleBlock(css: string, selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`${escaped}\\s*\\{([^}]*)\\}`));
  return match?.[1] ?? "";
}

function unscopeStyleForDom(css: string): string {
  return css.replace(/:deep\(([^)]+)\)/g, "$1");
}

function resolveInheritedCustomProperty(element: HTMLElement, varName: string): string {
  let current: HTMLElement | null = element;
  while (current) {
    const inlineValue = current.style.getPropertyValue(varName).trim();
    if (inlineValue) return inlineValue;
    const computedValue = getComputedStyle(current).getPropertyValue(varName).trim();
    if (computedValue) return computedValue;
    current = current.parentElement;
  }
  return "";
}

function resolveCssVar(element: HTMLElement, rawValue: string): string {
  let value = rawValue.trim();
  for (let depth = 0; depth < 5; depth++) {
    const match = value.match(/^var\(\s*(--[^,\s)]+)\s*(?:,\s*(.+))?\)$/);
    if (!match) break;
    const [, varName, fallback = ""] = match;
    const resolved = resolveInheritedCustomProperty(element, varName);
    value = resolved || fallback.trim();
  }
  return value;
}

function normalizeFontStack(value: string): string[] {
  return value
    .split(",")
    .map((part) => part.trim().replace(/^['"]|['"]$/g, ""))
    .filter(Boolean);
}

function resolvedFontFamily(element: HTMLElement): string {
  let current: HTMLElement | null = element;
  while (current) {
    const raw = getComputedStyle(current).fontFamily.trim();
    if (raw && raw !== "inherit") return resolveCssVar(element, raw);
    current = current.parentElement;
  }
  return "";
}

function resolvedFontSize(element: HTMLElement): string {
  let current: HTMLElement | null = element;
  while (current) {
    const raw = getComputedStyle(current).fontSize.trim();
    if (raw && raw !== "inherit") return resolveCssVar(element, raw);
    current = current.parentElement;
  }
  return "";
}

describe("AiAssistant code block font styling (#16493)", () => {
  afterEach(() => {
    document.head.innerHTML = "";
    document.body.innerHTML = "";
  });

  it("uses the code role for blocks and inline code with monospace fallback", () => {
    expect(scopedStyle).not.toBe("");

    const codeBlockRule = extractRuleBlock(scopedStyle, ".ai-code-block");
    expect(codeBlockRule).toContain("font-family: var(--dbx-code-font-family, ui-monospace, monospace);");
    expect(codeBlockRule).toContain("font-size: var(--dbx-code-font-size, 13px);");

    const codeBlockCodeRule = extractRuleBlock(scopedStyle, ".ai-code-block :deep(code)");
    expect(codeBlockCodeRule).toContain("font-family: inherit;");
    expect(codeBlockCodeRule).toContain("font-size: inherit;");

    const markdownPreRule = extractRuleBlock(scopedStyle, ".ai-markdown :deep(pre)");
    expect(markdownPreRule).toContain("font-family: var(--dbx-code-font-family, ui-monospace, monospace);");
    expect(markdownPreRule).toContain("font-size: var(--dbx-code-font-size, 13px);");

    const markdownPreCodeRule = extractRuleBlock(scopedStyle, ".ai-markdown :deep(pre code)");
    expect(markdownPreCodeRule).toContain("font-family: inherit;");
    expect(markdownPreCodeRule).toContain("font-size: inherit;");

    const markdownCodeRule = extractRuleBlock(scopedStyle, ".ai-markdown :deep(code)");
    expect(markdownCodeRule).toContain("font-family: var(--dbx-code-font-family, ui-monospace, monospace);");

    expect(scopedStyle).not.toMatch(/font-family:\s*ui-monospace,\s*monospace;/);
  });

  it("keeps code typography independent of prose and falls back to monospace when unset", () => {
    // Mirror Tailwind v4 preflight's base `code, pre` font-family declaration so
    // the test fails if `.ai-code-block` omits an explicit rule for its inner `<code>`.
    const baseStyle = document.createElement("style");
    baseStyle.textContent = `
      :root { --font-mono: 'Fira Code', monospace; }
      body { font-family: "Geist Variable", sans-serif; }
      code, pre { font-family: var(--font-mono, ui-monospace, monospace); font-size: 1em; }
    `;
    const componentStyle = document.createElement("style");
    componentStyle.textContent = unscopeStyleForDom(scopedStyle);
    document.head.append(baseStyle, componentStyle);

    const root = document.createElement("div");
    root.dataset.aiAssistantRoot = "";
    root.innerHTML = `
      <div class="ai-conversation-text">
        <div class="ai-markdown">
          <p>说明 <code class="inline-code">users</code></p>
          <pre class="md-pre"><code class="md-pre-code">SELECT 1; -- 缩进代码块</code></pre>
        </div>
        <pre class="ai-code-block"><code class="sql-code"><span class="sql-token">SELECT * FROM users; -- 查询用户</span></code></pre>
      </div>
    `;
    document.body.append(root);

    const applyVars = (vars: Record<string, string>) => {
      root.removeAttribute("style");
      for (const [key, value] of Object.entries(vars)) root.style.setProperty(key, value);
    };

    const customFont = "'Iosevka', 'LXGW WenKai Mono', monospace";
    applyVars({ ...aiConversationTypographyCssVariables({ fontFamily: "Georgia, serif", fontSize: 15 }), "--dbx-code-font-family": customFont, "--dbx-code-font-size": "18px" });

    const prose = root.querySelector<HTMLElement>(".ai-conversation-text")!;
    const sqlPre = root.querySelector<HTMLElement>(".ai-code-block")!;
    const sqlCode = root.querySelector<HTMLElement>(".sql-code")!;
    const sqlToken = root.querySelector<HTMLElement>(".sql-token")!;
    const mdPre = root.querySelector<HTMLElement>(".md-pre")!;
    const mdPreCode = root.querySelector<HTMLElement>(".md-pre-code")!;
    const inlineCode = root.querySelector<HTMLElement>(".inline-code")!;

    const expectedCustomStack = ["Iosevka", "LXGW WenKai Mono", "monospace"];
    expect(normalizeFontStack(resolvedFontFamily(prose))).toEqual(["Georgia", "serif"]);
    expect(normalizeFontStack(resolvedFontFamily(sqlPre))).toEqual(expectedCustomStack);
    expect(normalizeFontStack(resolvedFontFamily(sqlCode))).toEqual(expectedCustomStack);
    expect(normalizeFontStack(resolvedFontFamily(sqlToken))).toEqual(expectedCustomStack);
    expect(normalizeFontStack(resolvedFontFamily(mdPre))).toEqual(expectedCustomStack);
    expect(normalizeFontStack(resolvedFontFamily(mdPreCode))).toEqual(expectedCustomStack);
    expect(normalizeFontStack(resolvedFontFamily(inlineCode))).toEqual(expectedCustomStack);

    expect(resolvedFontSize(prose)).toBe("15px");
    for (const element of [sqlPre, sqlCode, mdPre, mdPreCode, inlineCode]) expect(resolvedFontSize(element)).toBe("18px");

    // Default (unset AI font): prose inherits UI font while code blocks fall back cleanly to monospace.
    applyVars(aiConversationTypographyCssVariables({ fontFamily: "", fontSize: 12 }));

    const expectedFallbackStack = ["ui-monospace", "monospace"];
    expect(normalizeFontStack(resolvedFontFamily(prose))).toEqual(["Geist Variable", "sans-serif"]);
    expect(normalizeFontStack(resolvedFontFamily(sqlPre))).toEqual(expectedFallbackStack);
    expect(normalizeFontStack(resolvedFontFamily(sqlCode))).toEqual(expectedFallbackStack);
    expect(normalizeFontStack(resolvedFontFamily(sqlToken))).toEqual(expectedFallbackStack);
    expect(normalizeFontStack(resolvedFontFamily(mdPre))).toEqual(expectedFallbackStack);
    expect(normalizeFontStack(resolvedFontFamily(mdPreCode))).toEqual(expectedFallbackStack);
    expect(normalizeFontStack(resolvedFontFamily(inlineCode))).toEqual(expectedFallbackStack);

    expect(resolvedFontSize(prose)).toBe("12px");
    for (const element of [sqlPre, sqlCode, mdPre, mdPreCode, inlineCode]) expect(resolvedFontSize(element)).toBe("13px");
  });
});
