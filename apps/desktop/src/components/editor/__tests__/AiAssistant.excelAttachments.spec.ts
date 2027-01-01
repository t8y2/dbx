import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Wiring coverage for https://github.com/t8y2/dbx/issues/17801.
// AiAssistant.vue is a large SFC the suite never mounts, so these assertions
// pin the Excel attachment path in source: picker accept, parse routing, and
// the encoding selector staying off workbook chips.
const source = readFileSync(new URL("../AiAssistant.vue", import.meta.url), "utf8");

function bodyOf(fnSignature: string): string {
  const start = source.indexOf(fnSignature);
  expect(start, `expected to find "${fnSignature}" in AiAssistant.vue`).toBeGreaterThanOrEqual(0);
  const parenStart = source.indexOf("(", start);
  let parenDepth = 0;
  let searchFrom = start;
  if (parenStart >= 0) {
    for (let i = parenStart; i < source.length; i++) {
      if (source[i] === "(") parenDepth++;
      else if (source[i] === ")") {
        parenDepth--;
        if (parenDepth === 0) {
          searchFrom = i + 1;
          break;
        }
      }
    }
  }
  const braceStart = source.indexOf("{", searchFrom);
  let depth = 0;
  for (let i = braceStart; i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) return source.slice(braceStart, i + 1);
    }
  }
  throw new Error(`unbalanced braces reading body of "${fnSignature}"`);
}

describe("AI Excel attachments", () => {
  it("binds the picker accept list to the shared attachment policy", () => {
    expect(source).toContain(':accept="AI_ATTACHMENT_ACCEPT"');
    expect(source).not.toContain('accept="image/png,image/jpeg,image/gif,image/webp,.csv,.md,.markdown,.txt,.text,.json,.yaml,.yml,.xml,.log,.tsv,.sql"');
  });

  it("routes picker, paste, HTML drop, and Tauri drop Excel files through the workbook parser", () => {
    expect(bodyOf("async function addAttachmentFilesNow")).toContain("isExcelAttachmentName(file.name)");
    expect(bodyOf("async function addAttachmentFilesNow")).toContain("addExcelAttachmentFile");
    expect(bodyOf("async function addTextAttachment(file: File")).toContain("addExcelAttachmentFile");
    const dropBody = bodyOf("function addDroppedAttachmentPaths");
    expect(dropBody).toContain("isExcelAttachmentName(name)");
    expect(dropBody).toContain("addExcelAttachmentPath");
    const excelBranch = dropBody.slice(dropBody.indexOf("if (isExcelAttachmentName(name))"), dropBody.indexOf("const handle = await open"));
    expect(excelBranch).toContain("addExcelAttachmentPath");
    expect(excelBranch).not.toContain("readTextAttachmentPrefix");
  });

  it("does not keep workbook bytes on the text encoding path", () => {
    expect(bodyOf("async function addExcelAttachmentFromParse")).toContain('kind: "excel"');
    expect(bodyOf("async function addExcelAttachmentFromParse")).not.toContain("textAttachmentSources.set");
    expect(bodyOf("function updateTextAttachmentEncoding")).toContain("isTextAttachmentKind");
    expect(source).toContain("if (!isTextAttachmentKind(attachment)) return [];");
  });

  it("still sends Excel attachments through csvFiles", () => {
    expect(bodyOf("async function send()")).toContain("csvFiles: csvAttachments");
  });

  it("passes File objects directly without expanding to a JS number[]", () => {
    const fileFn = bodyOf("async function addExcelAttachmentFile");
    expect(fileFn).toContain("parseAiExcelAttachment({ name: file.name, file,");
    expect(fileFn).not.toContain("Array.from");
    expect(fileFn).not.toContain("arrayBuffer");
  });

  it("links extracted images to their owning workbook and removes them together", () => {
    const fromParse = bodyOf("async function addExcelAttachmentFromParse");
    expect(fromParse).toContain("const attachmentId = uuid()");
    expect(fromParse).toContain("attachExtractedExcelImages(parsed.images || [], { attachmentId, workbookName: parsed.name }");

    const attachImages = bodyOf("async function attachExtractedExcelImages");
    expect(attachImages).toContain("sourceAttachmentId: source.attachmentId");
    expect(attachImages).toContain("sourceWorkbookName: source.workbookName");
    expect(attachImages).toContain("sheetName: image.sheetName");

    for (const fnName of ["function removeCsvAttachment", "function removeEditingCsvAttachment"]) {
      const fnBody = bodyOf(fnName);
      expect(fnBody).toContain("removeTextAttachmentWithOwnedImages");
      expect(fnBody).toContain("previewImageAttachment.value = null");
    }

    const detailBody = bodyOf("function imageAttachmentDetail");
    expect(detailBody).toContain("attachment.sourceWorkbookName");
    expect(detailBody).toContain("attachment.sheetName");
  });
});
