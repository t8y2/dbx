// In place of what the web client's export of a data dictionary has around it: the list of
// its tasks, the worker that makes a PDF, and the download.
import { buildDataDictionaryPdf } from "@/lib/docs/dataDictionaryPdf";
import { told } from "./host";

export const useExportTracker = () => ({
  tasks: { value: [] as any[] },
  addDataDictionaryTask: () => undefined,
  updateDataDictionaryTask: (_id: string, changes: Record<string, unknown>) => void told(changes),
});

export const renderDataDictionaryPdf = async (...request: Parameters<typeof buildDataDictionaryPdf>) => buildDataDictionaryPdf(...request);

export let saved: Uint8Array | undefined;
export const saveDataDictionaryFile = async (path: string, bytes: Uint8Array) => {
  saved = bytes;
  return path;
};
