# SQL document bookmark persistence

## Regression

Previously, SQL line bookmarks lived in the open-tab snapshot. Closing a clean
file removed that snapshot, and opening the file after restarting created a new
tab without its bookmarks. Saving the SQL text did not save a separate bookmark
record.

Bookmarks now persist independently for external files (normalized full path)
and saved SQL files (saved SQL ID). Existing bookmarks in restored tabs migrate
on workspace persistence or tab close. Each document has its own app-state row,
so saving another document does not replace the collection. Empty lists are
persisted to preserve an explicit removal. Scratch tabs continue using workspace
recovery because they have no persistent document identity.

Startup reconciles document records with workspace snapshots by their last edit
time, including explicit clears. Passive saves do not advance that timestamp;
storage rejects older window snapshots. Saved-file placeholders retain anchors
until their body loads. Initial empty editor notifications during an async load
do not count as bookmark removal. Bookmark and workspace writes are both
attempted independently, and failed document writes remain queued for retry.

Browser persistence uses an IndexedDB transaction when available. Its localStorage
fallback stores snapshots under separate revision keys, so an older window cannot
overwrite a newer record even without Web Locks. Reads select the newest available
revision across IndexedDB, legacy localStorage and revision-keyed records. At the
same revision, an explicit clear wins over a non-empty snapshot in reads and
conditional writes. This applies regardless of which backend holds the clear or
which window writes last. Adding bookmarks after a clear advances the revision.
localStorage uses separate clear/value keys within each revision, while continuing
to read both older key formats. Equal-revision writes within the same slot retain
last-write behavior. Cleanup removes only strictly older revisions after a
successful write; overlapping writers may leave extra old keys until the next
save. A quota failure preserves the previous data and reports a write error.

Truncated workspace previews keep their snapshot line numbers without matching
or capturing document anchors. While `sqlTruncated` is set, neither passive
workspace saves nor edits in the preview replace the independent document record.
Close the preview and reopen the complete file to restore and edit its bookmarks.

Bounded line and neighboring-line context lets a reopened file follow inserted
lines. Ambiguous matches prefer the nearest matching context; if text no longer
matches, the previous line is clamped to the current document. Renaming a closed
file outside DBX changes its identity and does not migrate its bookmarks.

## Automated checks

- `browserAppStateStorage.spec.ts`: competing fallback windows without IndexedDB
  or Web Locks, explicit clears, legacy records, document-key isolation, bounded
  cleanup, quota failure, equal-revision clears in either backend and either write
  order, compatibility with older clear records, and IndexedDB becoming available
  again. A higher revision can add bookmarks after a clear.
- `sqlDocumentBookmarks.spec.ts`: document identity, line/context matching,
  explicit removal, write failure/retry, overlapping writes, stale asynchronous
  reads, valid Unicode context and unloaded saved-file placeholders.
- `queryStore.documentBookmarks.spec.ts`: close, flush, recreate store with no
  open-tab recovery, reopen external/saved files; clear and restart; immediate
  reopen and same-basename files; oversized external files with bookmarks beyond
  the workspace preview surviving startup autosave, close and full-file reopen,
  including relocation after an external edit.
- Core storage integration test (`crates/dbx-core/tests/sql_document_bookmarks.rs`)
  `sql_document_bookmarks_survive_workspace_clear_and_storage_reopen`: write two
  documents, clear one, remove all workspace tabs and reopen the local SQLite
  storage; verify both independent records.

## Desktop verification

Use a disposable profile and a synthetic SQL file; no database connection or SQL
execution is needed.

1. Open a file containing three lines. Mark lines 2 and 3 with Ctrl+F2.
2. Close the clean SQL tab. Quit and reopen DBX, then reopen the file.
3. Confirm both gutter markers and the bookmarks panel contain lines 2 and 3.
4. Close the tab and insert a new first line using another editor. Reopen it and
   verify lines 3 and 4 are marked.
5. Clear both bookmarks, close the tab and restart. Verify neither returns.
6. Repeat with a saved SQL file and with open-tab recovery disabled.
7. Verify two files named `test.sql` in different folders keep separate marks.

User bookmark restoration evidence belongs outside the public repository.

## Native desktop interaction evidence

![SQL bookmarks survive close/reopen, follow an external edit, and remain cleared after restart](assets/sql-bookmarks-desktop.gif)

This GIF sequences actual Windows desktop checkpoints; application restarts and
setup pauses are omitted. It uses build `99c41c5d`
(`0.6.76+bookmarks.20261201.1`), an isolated profile with no connections, and a
synthetic SQL file. No SQL was executed. The later truncated-preview fix is
covered by the automated regressions above, not by this older build's capture.

1. Open the file and add bookmarks on lines 2 and 3.
2. Close the SQL tab; quit DBX, restart and reopen the file. Both marks return.
3. Close the tab and quit; insert a line outside DBX. Reopen: marks move to 3 and 4.
4. Explicitly clear both marks, close the tab, quit and restart. Reopen: no marks.
