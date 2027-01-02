import ts from "typescript";

// The embedded browser has its own scoped file bridge. Tauri and ordinary
// browser sessions continue using their respective backends.
const app = "apps/desktop/src/App.vue";
const panel = "apps/desktop/src/components/layout/SqlFilePanel.vue";
const library = "apps/desktop/src/components/layout/SqlLibraryPanel.vue";
const saved = "apps/desktop/src/lib/savedSql/savedSqlExport.ts";
const http = "apps/desktop/src/lib/backend/http.ts";
const bridge = '(globalThis as unknown as { __DBX_SQL_FILES__?: <T>(op: string, payload?: object) => Promise<T> }).__DBX_SQL_FILES__';
const patch = (file, name, from, to) => ({ file, name, from, to });
const hook = (file, anchor, name) => patch(file, name, anchor, `const shellFiles = ${bridge};\n\n${anchor}`);
const route = (name, method, params, call) => ({ name, method, params, call });

// Bind the bridge to the exported function and its positional arguments.
// Appending optional desktop settings or changing a return type must not
// invalidate every shell build. Missing or reordered inputs still fail closed.
export function sqlFilePatches(read) {
  const source = read(http);
  const file = ts.createSourceFile(http, source, ts.ScriptTarget.Latest);
  const functions = file.statements.filter(ts.isFunctionDeclaration);
  return rules.map((rule) => {
    if (!rule.method) return rule;
    const matches = functions.filter((fn) => fn.name?.text === rule.method && fn.body);
    const fn = matches[0];
    if (matches.length !== 1 ||
        !fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ||
        !fn.modifiers?.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ||
        !rule.params.every((param, index) => fn.parameters[index]?.name.getText(file) === param) ||
        !fn.parameters.slice(rule.params.length).every((param) => param.questionToken || param.initializer)) {
      throw new Error(`[${rule.name}] ${http}: incompatible ${rule.method} (fail-closed)`);
    }
    const header = source.slice(fn.getStart(file), fn.body.getStart(file) + 1);
    return patch(http, rule.name, header, `${header}\n  if (shellFiles) return ${rule.call};`);
  });
}

const rules = [
  // A browser download cannot tell the caller whether the user cancelled.
  // Wait for the shell to confirm the write before reporting success.
  patch("apps/desktop/src/stores/connectionStore.ts", "shell-export-connections",
    '      const blob = new Blob([content], { type: "application/json" });',
    `      const shellFiles = ${bridge};
      if (shellFiles) {
        const saved = await shellFiles("archive", { name: "dbx-connections.json", content: bytesToBase64(new TextEncoder().encode(content)) });
        return saved ? "saved" as const : "cancelled" as const;
      }
      const blob = new Blob([content], { type: "application/json" });`),
  patch("apps/desktop/src/stores/settingsStore.ts", "shell-default-prompt",
    '  appCloseUnsavedTabsMode: "keep-drafts",',
    `  appCloseUnsavedTabsMode: ${bridge} ? "prompt" : "keep-drafts",`),
  hook(panel, "async function pickFolder() {", "shell-folder-api"),
  patch(panel, "shell-select-folder",
    `async function pickFolder() {
  if (!isTauriRuntime()) {
    toast(t("sqlFileTree.desktopOnly"), 3000);
    return;
  }
  try {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const selected = await open({ directory: true, multiple: false });`,
    `async function pickFolder() {
  if (!isTauriRuntime() && !shellFiles) {
    toast(t("sqlFileTree.desktopOnly"), 3000);
    return;
  }
  try {
    const selected = shellFiles
      ? await shellFiles<string | null>("folder")
      : await (await import("@tauri-apps/plugin-dialog")).open({ directory: true, multiple: false });`),
  patch(panel, "shell-open-script",
    'async function openFile(path: string, reveal?: { line: number; column: number }) {\n  if (!isTauriRuntime()) {',
    'async function openFile(path: string, reveal?: { line: number; column: number }) {\n  if (!isTauriRuntime() && !shellFiles) {'),
  patch(panel, "shell-locate-script",
    '    await locateFileTarget(path);\n    return;\n  }\n  if (!isTauriRuntime()) {',
    '    await locateFileTarget(path);\n    return;\n  }\n  if (!isTauriRuntime() && !shellFiles) {'),
  hook(http, 'export async function pendingOpenSqlFiles()', 'shell-file-api'),
  route("shell-list", "listSqlFilesInFolder", ["_folderPath", "_fileFilter", "_includeEmptyDirectories"],
    'shellFiles("list", { path: _folderPath, filter: _fileFilter })'),
  route("shell-read", "readExternalSqlFileSnapshot", ["_path", "_maxSizeBytes", "_encoding"],
    'shellFiles("read", { path: _path, max: _maxSizeBytes, encoding: _encoding })'),
  route("shell-text", "readExternalSqlFile", ["_path", "_maxSizeBytes"],
    '(await readExternalSqlFileSnapshot(_path, _maxSizeBytes)).content'),
  route("shell-inspect", "inspectExternalSqlFile", ["_path"],
    'shellFiles("inspect", { path: _path })'),
  route("shell-write", "writeExternalSqlFile", ["_path", "_content", "_options"],
    'shellFiles("write", { path: _path, content: _content, options: _options })'),
  route("shell-save-as", "saveExternalSqlFile", ["_defaultFileName", "_content", "_filterExtension", "_encoding"],
    'shellFiles("save", { name: _defaultFileName, content: _content, encoding: _encoding })'),
  patch("apps/desktop/src/composables/useExternalSqlFileChanges.ts", "shell-conflict-check",
    '!tab.externalSqlPath || !isTauriRuntime() || checkingTabIds.has(tab.id)',
    `!tab.externalSqlPath || (!isTauriRuntime() && !${bridge}) || checkingTabIds.has(tab.id)`),
  { ...patch(app, "shell-edit-script", 'if (!tab.externalSqlPath || !isTauriRuntime())',
    `if (!tab.externalSqlPath || (!isTauriRuntime() && !${bridge}))`), replaceAll: true },
  patch(app, "shell-save-script-as", "if (!canSaveSqlTab(tab) || !isTauriRuntime())",
    `if (!canSaveSqlTab(tab) || (!isTauriRuntime() && !${bridge}))`),
  patch(app, "shell-save-dialog", '<Button v-if="isDesktop || saveSqlObjectSourcePayload"',
    '<Button v-if="isDesktop || isEmbeddedShell || saveSqlObjectSourcePayload"'),
  hook(saved, "export function savedSqlExportFileName(", "shell-export-api"),
  patch(saved, "shell-export-sql", "  const defaultFileName = savedSqlExportFileName(fileName);",
    `  const defaultFileName = savedSqlExportFileName(fileName);
  if (shellFiles) {
    const result = await shellFiles("save", { name: defaultFileName, content: sql });
    return result ? "saved" : "cancelled";
  }`),
  patch(saved, "shell-export-zip", '  downloadSavedSqlBlob(new Blob([bytes], { type: "application/zip" }), fileName);',
    `  if (shellFiles) {
    const blocks: string[] = [];
    for (let i = 0; i < bytes.length; i += 24576) blocks.push(btoa(String.fromCharCode(...bytes.subarray(i, i + 24576))));
    return await shellFiles("archive", { name: fileName, content: blocks.join("") }) ? "saved" : "cancelled";
  }
  downloadSavedSqlBlob(new Blob([bytes], { type: "application/zip" }), fileName);
  return "saved";`),
  patch(library, "shell-archive-cancel", '      await downloadSavedSqlArchive(entries, `${rootDirName}.zip`);',
    '      if (await downloadSavedSqlArchive(entries, `${rootDirName}.zip`) === "cancelled") return;'),
  route("shell-create", "createSqlFileInFolder", ["_rootPath", "_directoryPath", "_fileName"],
    'shellFiles("create", { root: _rootPath, path: _directoryPath, name: _fileName })'),
  route("shell-rename", "renameSqlFileInFolder", ["_rootPath", "_filePath", "_fileName"],
    'shellFiles("rename", { root: _rootPath, path: _filePath, name: _fileName })'),
  route("shell-delete", "deleteSqlFileInFolder", ["_rootPath", "_filePath"],
    'shellFiles("delete", { root: _rootPath, path: _filePath })'),
  route("shell-transfer", "transferSqlEntryInFolder", ["_rootPath", "_sourcePath", "_targetRootPath", "_directoryPath", "_isDirectory", "_cut"],
    'shellFiles("transfer", { root: _rootPath, path: _sourcePath, targetRoot: _targetRootPath, to: _directoryPath, isDirectory: _isDirectory, cut: _cut })'),
  route("shell-move", "moveSqlFileInFolder", ["_rootPath", "_filePath", "_targetRootPath", "_directoryPath"],
    'shellFiles("move", { root: _rootPath, path: _filePath, targetRoot: _targetRootPath, to: _directoryPath })'),
  route("shell-mkdir", "createSqlFolderInFolder", ["_rootPath", "_directoryPath", "_folderName"],
    'shellFiles("mkdir", { root: _rootPath, path: _directoryPath, name: _folderName })'),
  route("shell-renameDir", "renameSqlFolderInFolder", ["_rootPath", "_folderPath", "_folderName"],
    'shellFiles("renameDir", { root: _rootPath, path: _folderPath, name: _folderName })'),
  route("shell-deleteDir", "deleteSqlFolderInFolder", ["_rootPath", "_folderPath"],
    'shellFiles("deleteDir", { root: _rootPath, path: _folderPath })'),
  route("shell-search", "searchSqlFileContents", ["_roots", "_query", "_fileFilter", "_includeContentHash"],
    'shellFiles("search", { roots: _roots, query: _query, filter: _fileFilter })'),
  route("shell-global", "globalSearch", ["_request"],
    'shellFiles("global", { ..._request })'),
  route("shell-cancel", "cancelGlobalSearch", ["_searchId"],
    'shellFiles("cancel", { searchId: _searchId })'),
  route("shell-reveal", "revealPathInFileManager", ["_path"],
    'shellFiles("reveal", { path: _path })'),
  patch("apps/desktop/src/composables/useSqlFileWatch.ts", "shell-watch-enable",
    "if (!isTauriRuntime()) return;", `if (!isTauriRuntime() && !${bridge}) return;`),
  patch(http, "shell-watch",
    '  throw new Error("Watching SQL folders is only available in the desktop app");',
    `  if (!shellFiles) throw new Error("Watching SQL folders is only available in the desktop app");
  const watchId = crypto.getRandomValues(new Uint32Array(4)).join("-");
  const notify = (event: Event) => {
    if ((event as CustomEvent).detail === watchId) _onChange();
  };
  window.addEventListener("dbx-sql-change", notify);
  try {
    await shellFiles("watch", { watchId, path: _folderPath, recursive: _recursive });
  } catch (error) {
    window.removeEventListener("dbx-sql-change", notify);
    throw error;
  }
  return async () => {
    window.removeEventListener("dbx-sql-change", notify);
    await shellFiles("unwatch", { watchId });
  };`),
  patch(panel, "shell-reveal-file",
    'async function revealInFileManager(path: string) {\n  if (!isTauriRuntime()) {',
    'async function revealInFileManager(path: string) {\n  if (!isTauriRuntime() && !shellFiles) {'),
  patch(panel, "shell-forget-root", '  folders.value.splice(index, 1);',
    `  const removed = folders.value[index]?.path;
  if (removed && shellFiles) await shellFiles("forget", { path: removed });
  folders.value.splice(index, 1);`),
  patch("apps/desktop/src/components/quick-open/QuickOpenDialog.vue", "shell-search-directory",
    '    const { open } = await import("@tauri-apps/plugin-dialog");\n    const selected = await open({ directory: true, multiple: true });',
    `    const shellFiles = ${bridge};
    const selected = shellFiles ? await shellFiles<string | null>("folder")
      : await (await import("@tauri-apps/plugin-dialog")).open({ directory: true, multiple: true });`),
  // Global search columns count Unicode characters. CodeMirror indexes
  // UTF-16 units, including both halves of astral characters.
  patch("apps/desktop/src/composables/useQuickOpen.ts", "shell-global-column",
    '          column: match.column,\n          matchText: match.matchText,',
    '          column: (match as { editorColumn?: number }).editorColumn ?? match.column,\n          matchText: match.matchText,'),
  patch(app, "shell-global-match-offset", "{ line: item.line ?? 1, column: item.column }, snapshot.encoding",
    "{ line: item.line || 1, column: item.line ? item.column : 1 }, snapshot.encoding"),
  patch(panel, "shell-open-default",
    'async function openFileWithDefaultApp(path: string) {\n  if (!isTauriRuntime()) {',
    'async function openFileWithDefaultApp(path: string) {\n  if (!isTauriRuntime() && !shellFiles) {'),
  route("shell-open-script-external", "openPathWithDefaultApp", ["_path"],
    'shellFiles("openDefault", { path: _path })'),
];
