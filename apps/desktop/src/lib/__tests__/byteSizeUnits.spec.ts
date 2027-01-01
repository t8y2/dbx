import { describe, expect, it } from "vitest";
import { formatAttachmentBytes } from "@/lib/ai/aiAttachments";
import { formatDriverInstallProgressSize } from "@/lib/connection/driverInstallProgressUi";
import { formatRuntimeBytes } from "@/lib/connection/driverRuntimePresentation";
import { formatBinaryCellByteSize } from "@/lib/dataGrid/binaryCellDownload";
import { formatBytes } from "@/lib/database/serverMetrics";

// 1,048,575 bytes is 1023.999 KB, which rounds to 1024 KB at these precisions.
const JUST_UNDER_1_MB = 1024 * 1024 - 1;

describe("byte size formatters move to the next unit when rounding reaches it", () => {
  it("formatBytes", () => {
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(1048524)).toBe("1023.9 KB");
    expect(formatBytes(JUST_UNDER_1_MB)).toBe("1.0 MB");
    expect(formatBytes(1024 ** 3 - 1)).toBe("1.0 GB");
    expect(formatBytes(1024 ** 5)).toBe("1024.0 TB");
  });

  it("formatAttachmentBytes", () => {
    expect(formatAttachmentBytes(1023 * 1024)).toBe("1023 KB");
    expect(formatAttachmentBytes(JUST_UNDER_1_MB)).toBe("1.0 MB");
  });

  it("formatDriverInstallProgressSize", () => {
    expect(formatDriverInstallProgressSize(1023 * 1024)).toBe("1023 KB");
    expect(formatDriverInstallProgressSize(JUST_UNDER_1_MB)).toBe("1.0 MB");
  });

  it("formatRuntimeBytes", () => {
    expect(formatRuntimeBytes(1023 * 1024)).toBe("1023 KB");
    expect(formatRuntimeBytes(JUST_UNDER_1_MB)).toBe("1.0 MB");
  });

  it("formatBinaryCellByteSize", () => {
    expect(formatBinaryCellByteSize(2048)).toBe("2.0 KB");
    expect(formatBinaryCellByteSize(1023 * 1024)).toBe("1023 KB");
    expect(formatBinaryCellByteSize(JUST_UNDER_1_MB)).toBe("1.0 MB");
  });
});
