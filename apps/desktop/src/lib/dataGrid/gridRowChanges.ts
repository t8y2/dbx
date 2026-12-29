import type { CellValue } from "./cellValue";
import type { RowStatus } from "./gridRowStatus";
import { sourceRowStatus, type DisplayRowRef } from "./gridDisplayRows";

export interface GridRowItem {
  id: number;
  displayIndex: number;
  sourceIndex?: number;
  newIndex?: number;
  data: CellValue[];
  isNew: boolean;
  isDraft?: boolean;
  isDeleted: boolean;
  isDirtyCol: boolean[];
  status: RowStatus;
}

type Changes = ReadonlyMap<number, CellValue>;

export function rowWithChanges(row: CellValue[], changes?: Changes): CellValue[] {
  if (!changes?.size) return row;
  const copy = row.slice();
  for (const [index, value] of changes) if (index >= 0 && index < copy.length) copy[index] = value;
  return copy;
}

export function sourceRowItem(ref: Extract<DisplayRowRef, { sourceIndex: number }>, row: CellValue[], changes: Changes | undefined, deleted: boolean, clean: boolean[]): GridRowItem {
  const flags = changes?.size ? clean.slice() : clean;
  if (changes?.size) for (const index of changes.keys()) if (index >= 0 && index < flags.length) flags[index] = true;
  return { ...ref, isDeleted: deleted, status: sourceRowStatus(deleted, changes?.size ?? 0), data: rowWithChanges(row, changes), isDirtyCol: flags };
}
