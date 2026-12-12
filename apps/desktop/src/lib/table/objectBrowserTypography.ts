import { normalizeTypographySize, TYPOGRAPHY_CATEGORIES, type TypographySettings } from "@/lib/app/appFonts";

export function objectBrowserTypography(settings: Pick<TypographySettings, "sidebarFontSize" | "aiFontSize" | "tableFontSize">, visible: { listData: boolean; listComments: boolean; cardData: boolean }) {
  const operationSize = normalizeTypographySize("operation", settings.sidebarFontSize);
  const readingSize = normalizeTypographySize("reading", settings.aiFontSize);
  const dataSize = normalizeTypographySize("data", settings.tableFontSize);
  const operationScale = operationSize / TYPOGRAPHY_CATEGORIES.operation.size;
  const nameSize = 13 * operationScale;
  const compactSize = 11 * operationScale;
  const detailSize = 12 * operationScale;
  const timestampSize = (10 * dataSize) / TYPOGRAPHY_CATEGORIES.data.size;
  const commentSize = (10 * readingSize) / TYPOGRAPHY_CATEGORIES.reading.size;
  const line = (size: number) => Math.ceil(size * 1.5);
  const listHeight = Math.max(34, line(Math.max(nameSize, visible.listData ? timestampSize : 0, visible.listComments ? commentSize : 0)) + 12);
  const compactHeight = Math.max(28, line(compactSize) + 10);
  const cardDetailHeight = Math.max(line(detailSize), visible.cardData ? line(timestampSize) + 4 : 0, line(10 * operationScale) + 6);

  return {
    listHeight,
    compactHeight,
    // Border, vertical padding and icon take 70px. There are two 4px gaps
    // between the three base rows, and one more gap per optional annotation.
    cardHeight: 70 + line(operationSize) + cardDetailHeight + 8 + 2,
    timestampHeight: line(timestampSize) + 4,
    commentHeight: line(commentSize) + 4,
    // A date at second precision takes 19 characters, including separators.
    timestampCardWidth: Math.ceil(timestampSize * 12) + 26,
    style: {
      "--dbx-object-list-height": `${listHeight}px`,
      "--dbx-object-name-font": `${nameSize}px`,
      "--dbx-object-compact-font": `${compactSize}px`,
      "--dbx-object-title-font": `${operationSize}px`,
      "--dbx-object-title-line": `${line(operationSize)}px`,
      "--dbx-object-detail-font": `${detailSize}px`,
      "--dbx-object-detail-line": `${cardDetailHeight}px`,
      "--dbx-object-timestamp-font": `${timestampSize}px`,
      "--dbx-object-timestamp-line": `${line(timestampSize)}px`,
      "--dbx-object-comment-font": `${commentSize}px`,
      "--dbx-object-comment-line": `${line(commentSize)}px`,
    },
  };
}
