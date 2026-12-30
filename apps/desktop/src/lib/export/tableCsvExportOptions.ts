import type { CsvEncoding } from "./csvEncoding";
import { csvNullLiteralForMode, type CsvNullMode } from "./csvNullMode";
import { csvExportMode, type CsvQuoteMode } from "./csvQuoteMode";

export function tableCsvExportOptions(settings: { csvEncoding: CsvEncoding; csvQuoteMode: CsvQuoteMode; csvLongIntegerAsText?: boolean; csvNullMode: CsvNullMode }) {
  return {
    csvEncoding: settings.csvEncoding,
    csvQuoteMode: csvExportMode(settings),
    nullLiteral: csvNullLiteralForMode(settings.csvNullMode),
  };
}
