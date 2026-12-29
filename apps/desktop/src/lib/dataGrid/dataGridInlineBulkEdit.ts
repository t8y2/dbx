export interface DataGridInlineBulkEditKeyEvent {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

export function dataGridDirectCellEditValue(event: DataGridInlineBulkEditKeyEvent): string | undefined {
  if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing) return undefined;
  if (Array.from(event.key).length !== 1) return undefined;
  if (event.keyCode === 229 && !/^[\x20-\x7E]$/.test(event.key)) return undefined;
  return event.key;
}

export function isDataGridPlainEditEnter(event: DataGridInlineBulkEditKeyEvent): boolean {
  return event.key === "Enter" && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey && !event.isComposing && event.keyCode !== 229;
}

export function dataGridInlineBulkEditValue(event: DataGridInlineBulkEditKeyEvent, selectedCellCount: number): string | undefined {
  if (selectedCellCount <= 1) return undefined;
  if (isDataGridPlainEditEnter(event)) return "";
  return dataGridDirectCellEditValue(event);
}

/**
 * Bulk-edit dialog contract (placeholder "Value, or NULL"): the bare keyword
 * `NULL` stages SQL NULL. Empty input stages an empty string. Every other input
 * is kept as typed so a text column can still receive the literal word via
 * quoted/user-specific input outside this dialog path.
 */
export function bulkEditInputToSqlValue(input: string): string | null {
  const trimmed = input.trim();
  if (trimmed.toUpperCase() === "NULL") return null;
  return input;
}
