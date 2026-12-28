import { ChangeSet, Text } from "@codemirror/state";
import { sqlDocumentText } from "@/lib/editor/sqlDocumentText";

// Keep no strong chain of document versions. Missing links (GC, tab swaps,
// external replacement) simply send a new snapshot.
const edits = new WeakMap<Text, { before: WeakRef<Text>; changes: ChangeSet }>();

export function recordSqlDocumentChange(before: Text, after: Text, changes: ChangeSet) {
  if (typeof WeakRef === "undefined" || before === after || changes.empty) return;
  edits.set(after, { before: new WeakRef(before), changes });
}

function changesSince(base: Text, doc: Text): ChangeSet | undefined {
  if (base === doc) return ChangeSet.empty(base.length);
  let combined: ChangeSet | undefined;
  for (let count = 0; count < 32; count++) {
    const edit = edits.get(doc);
    const before = edit?.before.deref();
    if (!edit || !before) return;
    combined = combined ? edit.changes.compose(combined) : edit.changes;
    if (before === base) return combined;
    doc = before;
  }
}

interface Delta {
  base: number;
  changes: unknown;
}

export type SqlWorkerMessage<T> = { id: number; input: T } | { id: number; input: Omit<T, "sql">; delta: Delta };

// Advance only when actually posting, never when replacing a queued request.
export class SqlDocumentSender {
  private sent?: { id: number; doc: Text };

  reset() {
    this.sent = undefined;
  }

  encode<T>(id: number, input: T, doc?: Text): SqlWorkerMessage<T> {
    const base = this.sent;
    if (!doc || (input as { sql?: string }).sql !== sqlDocumentText(doc)) {
      this.reset();
      return { id, input };
    }
    this.sent = { id, doc };
    if (base) {
      const changes = changesSince(base.doc, doc);
      if (changes) {
        const { sql: _sql, ...rest } = input as T & { sql: string };
        return { id, input: rest, delta: { base: base.id, changes: changes.toJSON() } };
      }
    }
    return { id, input };
  }
}

export class SqlWorkerDocument {
  private revision = 0;
  private doc = Text.empty;

  receive<T extends { sql: string }>(message: SqlWorkerMessage<T>): { input: T; doc: Text; changes?: ChangeSet } {
    let changes: ChangeSet | undefined;
    if ("delta" in message) {
      if (message.delta.base !== this.revision) throw new Error("Outdated SQL document revision");
      changes = ChangeSet.fromJSON(message.delta.changes);
      this.doc = changes.apply(this.doc);
    } else {
      this.doc = Text.of(message.input.sql.split("\n"));
    }
    this.revision = message.id;
    const input = "delta" in message ? ({ ...message.input, sql: sqlDocumentText(this.doc) } as T) : message.input;
    return { input, doc: this.doc, changes };
  }
}
