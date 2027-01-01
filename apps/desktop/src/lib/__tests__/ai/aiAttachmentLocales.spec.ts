import { describe, expect, it, vi } from "vitest";

vi.mock("@/i18n/locales/fallback", () => ({ withEnglishFallback: (messages: Record<string, unknown>) => messages }));

const locales = import.meta.glob<{ default: { ai: Record<string, string> } }>("../../../i18n/locales/{en,zh-CN,zh-TW,ja,ko,es,fr,it,pt-BR,ru,pl,tr,th,id,az}.ts");

const requiredKeys = [
  "csvAttachmentEmpty",
  "csvAttachmentTruncated",
  "attachmentSelect",
  "attachmentSelectHint",
  "attachmentTextLimit",
  "attachmentUnsupportedDocument",
  "excelAttachmentParseFailed",
  "excelAttachmentEmpty",
  "excelAttachmentTooLarge",
  "excelAttachmentPicturesOmitted",
  "excelAttachmentChartsOmitted",
  "excelAttachmentPictureCount",
  "excelAttachmentHasCharts",
];

describe("AI attachment locale strings", () => {
  it("defines Excel attachment copy in every UI locale", async () => {
    for (const [path, loader] of Object.entries(locales)) {
      const messages = (await loader()).default.ai;
      for (const key of requiredKeys) {
        expect(messages[key], `${path} ${key}`).toBeTruthy();
      }
      expect(messages.csvAttachmentEmpty.toLowerCase(), path).not.toContain("csv");
      expect(messages.attachmentSelectHint.toLowerCase(), path).toMatch(/excel/);
    }
  });
});
