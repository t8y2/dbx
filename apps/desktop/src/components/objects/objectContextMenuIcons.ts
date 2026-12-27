import { ClipboardPlus, DatabaseBackup, FileOutput, Workflow } from "@lucide/vue";

export const objectContextMenuIcons = {
  diagram: Workflow,
  exportDatabase: DatabaseBackup,
  exportStructure: FileOutput,
  copyTable: ClipboardPlus,
} as const;
