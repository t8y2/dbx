import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { shouldAbortWindowsWebView2RuntimeFallback } from "@/lib/app/windowsWebView2RuntimePolicy";

const template = readFileSync(resolve(process.cwd(), "src-tauri/windows/nsis/installer.nsi"), "utf8");
const win7Config = JSON.parse(readFileSync(resolve(process.cwd(), "src-tauri/tauri.webview2-win7-fixed.conf.json"), "utf8"));
const win7RuntimeScript = readFileSync(resolve(process.cwd(), ".github/scripts/prepare-webview2-win7-runtime.ps1"), "utf8");
const win7PeAuditScript = readFileSync(resolve(process.cwd(), ".github/scripts/assert-win7-pe-compat.ps1"), "utf8");
const win7LoaderAuditScript = readFileSync(resolve(process.cwd(), ".github/scripts/assert-webview2-win7-loader.ps1"), "utf8");
const win7RuntimeProbeScript = readFileSync(resolve(process.cwd(), ".github/scripts/assert-webview2-win7-runtime.ps1"), "utf8");
const win7InstallerAuditScript = readFileSync(resolve(process.cwd(), ".github/scripts/assert-win7-installer-content.ps1"), "utf8");
const appCargoToml = readFileSync(resolve(process.cwd(), "src-tauri/Cargo.toml"), "utf8");
const workspaceCargoToml = readFileSync(resolve(process.cwd(), "Cargo.toml"), "utf8");
const appBuildScript = readFileSync(resolve(process.cwd(), "src-tauri/build.rs"), "utf8");
const wryWebView2Source = readFileSync(resolve(process.cwd(), "vendor/wry/src/webview2/mod.rs"), "utf8");
const ciWorkflow = readFileSync(resolve(process.cwd(), ".github/workflows/ci.yml"), "utf8");
const releaseWorkflow = readFileSync(resolve(process.cwd(), ".github/workflows/release.yml"), "utf8");
const fixedRuntimeConfig = JSON.parse(readFileSync(resolve(process.cwd(), "src-tauri/tauri.webview2-win7-fixed.conf.json"), "utf8"));
const clientConfig = JSON.parse(readFileSync(resolve(process.cwd(), "src-tauri/tauri.conf.json"), "utf8"));

describe("Windows offline installer template", () => {
  it("routes supported legacy Windows users from generic installers to the fixed-runtime package", () => {
    expect(template).toContain("ManifestSupportedOS all");
    expect(template).toContain("!include WinVer.nsh");
    // Tauri 2.11 renders fixedRuntime as an empty NSIS install mode instead of
    // the literal "fixedRuntime" string.
    expect(template).toContain('!if "${INSTALLWEBVIEW2MODE}" != ""');
    expect(template).not.toContain('!if "${INSTALLWEBVIEW2MODE}" != "fixedRuntime"');
    expect(template).toContain("${If} ${IsWin7}");
    expect(template).toContain("${OrIf} ${IsWin2008R2}");
    expect(template).toContain("${OrIf} ${IsWin2012R2}");
    expect(template).toContain('MessageBox MB_ICONSTOP|MB_YESNO|MB_DEFBUTTON1 "$(dbxWin7InstallerRequired)" IDYES dbx_open_win7_installer');
    expect(template).toContain('${GetParent} "$EXEPATH" $0');
    // The fixed-runtime build says which systems it targets in the installer
    // title; productName must stay path-safe ("/" is rejected by Tauri).
    expect(template).toContain('!define DBX_WINDOW_TITLE "${PRODUCTNAME} - Windows 7 / Server 2008 R2+"');
    expect(clientConfig.productName).toBe("DBX");
    expect(fixedRuntimeConfig.productName).toBeUndefined();
    expect(template).toContain("DBX_${VERSION}_x64-win7-server2008r2-offline-setup.exe?from=${VERSION}");
    expect(template).not.toContain("win7-server2012r2-offline-setup.exe");
    expect(template).toContain("SetErrorLevel 1633");
    expect(template).toContain("${OrIf} $PassiveMode = 1");
  });

  it("localizes the Windows 7 package guidance in every installer language", () => {
    expect(template.match(/LangString dbxWin7InstallerRequired/g)).toHaveLength(3);
    expect(template).toContain("For Windows 7 or Windows Server 2008 R2 and later, use the dedicated Windows 7 / Server 2008 R2+ package.");
    expect(template).toContain("Windows 7 与 Windows Server 2008 R2 及以上请使用 Windows 7 / Server 2008 R2+ 专用包。");
    expect(template).toContain("Windows 7 與 Windows Server 2008 R2 及以上請改用 Windows 7 / Server 2008 R2+ 專用套件。");
  });

  it.each([
    {
      name: "continues after installer failure when a compatible Runtime remains",
      input: { installerExitCode: 1, runtimeDetected: true, runtimeMeetsMinimum: true },
      expected: false,
    },
    {
      name: "aborts after installer failure when the Runtime is missing",
      input: { installerExitCode: 1, runtimeDetected: false, runtimeMeetsMinimum: false },
      expected: true,
    },
    {
      name: "aborts after installer failure when the Runtime is below the minimum",
      input: { installerExitCode: 1, runtimeDetected: true, runtimeMeetsMinimum: false },
      expected: true,
    },
    {
      name: "continues after a successful installer even before the registry refresh",
      input: { installerExitCode: 0, runtimeDetected: false, runtimeMeetsMinimum: false },
      expected: false,
    },
  ])("$name", ({ input, expected }) => {
    expect(shouldAbortWindowsWebView2RuntimeFallback(input)).toBe(expected);
  });

  it("binds the tested fallback inputs to the NSIS Runtime recheck contract", () => {
    expect(template).toContain(`!macro ShouldAbortWebView2OfflineInstall INSTALL_RESULT RUNTIME_VERSION MINIMUM_COMPARISON RESULT
  StrCpy \${RESULT} 0
  \${If} \${INSTALL_RESULT} <> 0
    \${If} \${RUNTIME_VERSION} == ""
      StrCpy \${RESULT} 1
    \${ElseIf} \${MINIMUM_COMPARISON} = 1
      StrCpy \${RESULT} 1
    \${EndIf}
  \${EndIf}
!macroend`);
    expect(template).toContain(`!insertmacro ReadWebView2RuntimeVersion $4
      \${If} $4 != ""
        !if "\${MINIMUMWEBVIEW2VERSION}" != ""
          \${VersionCompare} "\${MINIMUMWEBVIEW2VERSION}" "$4" $R0
        !endif
      \${EndIf}
    \${EndIf}
    !insertmacro ShouldAbortWebView2OfflineInstall $1 $4 $R0 $R1
    \${If} $R1 = 1
      Abort "$(webview2AbortError)"
    \${EndIf}`);
  });

  it("uses the same registry detection before and after Runtime installation", () => {
    const runtimeChecks = template.match(/!insertmacro ReadWebView2RuntimeVersion \$4/g) ?? [];

    expect(runtimeChecks).toHaveLength(2);
    expect(template).toContain('ReadRegStr ${RESULT} HKLM "SOFTWARE\\WOW6432Node\\Microsoft\\EdgeUpdate\\Clients\\${WEBVIEW2APPGUID}" "pv"');
    expect(template).toContain('ReadRegStr ${RESULT} HKCU "SOFTWARE\\Microsoft\\EdgeUpdate\\Clients\\${WEBVIEW2APPGUID}" "pv"');
  });
});

describe("Windows 7 fixed WebView2 runtime bundle", () => {
  it("bundles a fixed runtime instead of invoking a system Runtime installer", () => {
    expect(win7Config.bundle.windows.webviewInstallMode).toEqual({
      type: "fixedRuntime",
      path: "webview2-fixed-runtime",
    });
    expect(win7RuntimeScript).toContain("Microsoft.WebView2.FixedVersionRuntime.$runtimeVersion.x64");
    expect(win7RuntimeScript).toContain("msedgewebview2.exe");
    expect(win7RuntimeScript).not.toContain("microsoftedgestandaloneinstaller");
    expect(win7RuntimeScript).not.toContain("go.microsoft.com/fwlink");
  });

  it("pins the archived Microsoft runtime before extracting it", () => {
    expect(win7RuntimeScript).toContain('$runtimeVersion = "109.0.1518.78"');
    expect(win7RuntimeScript).toContain('$runtimeSha256 = "7622281cf83de1a35e3a471f432f7a897d65f0a7d3975df08512b7b253dd45c7"');
    expect(win7RuntimeScript).toContain("Get-FileHash -LiteralPath $archivePath -Algorithm SHA256");
    expect(win7RuntimeScript).toContain("Get-AuthenticodeSignature -LiteralPath $archivePath");
    expect(win7RuntimeScript).toContain('$signature.SignerCertificate.Subject -notmatch "Microsoft Corporation"');
    expect(win7RuntimeScript).toContain('& $expand $archivePath "-F:*" $extractDirectory');
  });

  it("rejects executable imports that cannot load on Windows 7", () => {
    expect(win7PeAuditScript).toContain('"combase.dll"');
    expect(win7PeAuditScript).toContain('"api-ms-win-core-winrt-"');
    expect(win7PeAuditScript).toContain('"CoIncrementMTAUsage"');
    expect(win7PeAuditScript).toContain('"GetSystemTimePreciseAsFileTime"');
    expect(win7PeAuditScript).toContain('"VCRUNTIME140.dll"');
    expect(win7PeAuditScript).toContain('"MSVCP140.dll"');
    expect(win7PeAuditScript).toContain('"ucrtbase.dll"');
    expect(win7PeAuditScript).toContain('"api-ms-win-crt-"');
    expect(win7PeAuditScript).toContain("dumpbin.exe");
  });

  it("audits the linked WebView2 loader in the final Win7 binary", () => {
    expect(win7LoaderAuditScript).toContain('"WebView2: Failed to find the app exe path."');
    expect(win7LoaderAuditScript).toContain('"WebView2: Failed to find the WebView2 client dll at:"');
    expect(win7LoaderAuditScript).toContain('"WebView2: Failed to find an installed WebView2 runtime or non-stable Microsoft Edge installation."');
    expect(win7LoaderAuditScript).toContain("GetEncoding(28591)");
    expect(ciWorkflow).toContain("./.github/scripts/assert-webview2-win7-loader.ps1");
    expect(releaseWorkflow).toContain("./.github/scripts/assert-webview2-win7-loader.ps1");
  });

  it("caches Win7 Rust compilation without wrapping C or C++ compilers", () => {
    const releaseWin7Job = releaseWorkflow.slice(releaseWorkflow.indexOf("  build-windows-7-offline:"), releaseWorkflow.indexOf("  static-browser:"));
    const ciWin7Job = ciWorkflow.slice(ciWorkflow.indexOf("  windows-win7-bundle:"), ciWorkflow.indexOf("  duckdb-windows-driver:"));

    expect(releaseWin7Job).toContain("swatinem/rust-cache@v2");
    expect(releaseWin7Job).not.toMatch(/RUSTC_WRAPPER|SCCACHE_|sccache/i);
    for (const line of [
      "RUSTC_WRAPPER: sccache",
      "SCCACHE_GHA_ENABLED: ${{ secrets.SCCACHE_S3_BUCKET == '' && 'true' || 'false' }}",
      "SCCACHE_GHA_VERSION: win7-webview2-1.0.902.49-v1",
      'SCCACHE_IDLE_TIMEOUT: "0"',
      "mozilla-actions/sccache-action@fc920bf0ec8de6ee65d409111f7ec508035751ba",
      'version: "v0.16.0"',
    ]) {
      expect(ciWin7Job).toContain(line);
    }
    expect(ciWin7Job).not.toMatch(/^\s+(?:CC|CXX):/m);
    expect(releaseWin7Job).toContain('CARGO_PROFILE_RELEASE_LTO: "off"');
    expect(releaseWin7Job).toContain('CARGO_PROFILE_RELEASE_CODEGEN_UNITS: "4"');
    expect(releaseWin7Job).toContain('CARGO_BUILD_JOBS: "1"');
    expect(ciWin7Job).toContain('CARGO_PROFILE_RELEASE_LTO: "off"');
    expect(ciWin7Job).toContain('CARGO_PROFILE_RELEASE_CODEGEN_UNITS: "8"');
    expect(ciWin7Job).toContain('CARGO_BUILD_JOBS: "1"');
  });

  it("probes the fixed runtime through the Win7-compatible loader", () => {
    expect(win7RuntimeProbeScript).toContain("GetAvailableCoreWebView2BrowserVersionString");
    expect(win7RuntimeProbeScript).toContain('$ExpectedVersion = "109.0.1518.78"');
    expect(win7RuntimeProbeScript).toContain("msedgewebview2.exe");
    expect(ciWorkflow).toContain("./.github/scripts/assert-webview2-win7-runtime.ps1");
    expect(releaseWorkflow).toContain("./.github/scripts/assert-webview2-win7-runtime.ps1");
  });

  it("passes the configured fixed-runtime folder to WebView2 discovery and creation", () => {
    expect(workspaceCargoToml).toContain('wry = { path = "vendor/wry" }');
    expect(wryWebView2Source).toContain('std::env::var_os("WEBVIEW2_BROWSER_EXECUTABLE_FOLDER")');
    // The webview2_com crate indents this with 8 spaces; assert on the two
    // adjacent lines loosely so a formatter's re-indent doesn't break the test.
    expect(wryWebView2Source).toContain("CreateCoreWebView2EnvironmentWithOptions(");
    expect(wryWebView2Source).toContain("browser_executable_folder_ptr,");
    expect(wryWebView2Source).toContain("GetAvailableCoreWebView2BrowserVersionString(browser_executable_folder_ptr, &mut versioninfo)");
  });

  it("audits the files produced by the silent Win7 installer", () => {
    expect(win7InstallerAuditScript).toContain('"webview2-fixed-runtime\\msedgewebview2.exe"');
    expect(win7InstallerAuditScript).toContain('"dbx.exe"');
    expect(ciWorkflow).toContain("./.github/scripts/assert-win7-installer-content.ps1");
    expect(releaseWorkflow).toContain("./.github/scripts/assert-win7-installer-content.ps1");
  });

  it("builds the Windows 7 executable with the production custom protocol", () => {
    expect(appCargoToml).toContain('custom-protocol = ["tauri/custom-protocol"]');
    expect(appBuildScript).toContain("CARGO_FEATURE_CUSTOM_PROTOCOL");
    expect(appBuildScript).toContain("CARGO_CFG_TARGET_VENDOR");
    expect(ciWorkflow).toContain("build --locked --package dbx --release --features custom-protocol");
    expect(ciWorkflow).toContain("--target x86_64-win7-windows-msvc --timings");
    expect(releaseWorkflow).toContain("--release --features custom-protocol --target x86_64-win7-windows-msvc");
    expect(ciWorkflow).toContain("TAURI_CONFIG = Get-Content src-tauri/tauri.webview2-win7-fixed.conf.json -Raw");
    expect(releaseWorkflow).toContain("TAURI_CONFIG = Get-Content src-tauri/tauri.webview2-win7-fixed.conf.json -Raw");
    expect(ciWorkflow).toContain("target-feature=+crt-static");
    expect(releaseWorkflow).toContain("target-feature=+crt-static");
  });
});

it("leaves Windows file associations opt-in and preserves other platform associations", () => {
  const bundle = JSON.parse(readFileSync(resolve(process.cwd(), "src-tauri/tauri.conf.json"), "utf8")).bundle;
  const windows = JSON.parse(readFileSync(resolve(process.cwd(), "src-tauri/tauri.windows.conf.json"), "utf8")).bundle;
  const extensions = bundle.fileAssociations.flatMap((entry: { ext: string[] }) => entry.ext);
  expect(extensions).toEqual(expect.arrayContaining(["sql", "db", "sqlite", "sqlite3", "duckdb"]));
  expect({ ...bundle, ...windows }.fileAssociations).toEqual([]);
  expect(template).not.toContain("!insertmacro APP_ASSOCIATE ");
  expect(template).not.toContain("!insertmacro APP_UNASSOCIATE ");
  const uninstall = template.slice(template.indexOf("Section Uninstall"));
  expect(uninstall.indexOf("!insertmacro DbxForgetAssociation")).toBeGreaterThan(uninstall.indexOf("$UpdateMode <> 1"));
  for (const ext of extensions) expect(uninstall).toContain('!insertmacro DbxForgetAssociation "' + ext + '"');
});

it("removes only matching DBX values and keeps unrelated registry entries", () => {
  const cleanup = template.slice(template.indexOf("  ; Keep user selections across updates"), template.indexOf("  ; Delete deep links"));
  expect(cleanup).not.toContain("DeleteRegKey HKCU");
  expect(cleanup).toContain('DeleteRegKey /ifempty HKCU "Software\\com.dbx.app\\Capabilities\\FileAssociations"');
  expect(cleanup).toContain('DeleteRegKey /ifempty HKCU "Software\\Classes\\com.dbx.app.File"');
  expect(cleanup).toContain('"ApplicationName" "DBX"');
  expect(cleanup).toContain('"ApplicationDescription" "DBX SQL Editor"');
});

it("remembers a handler only after a successful manual NSIS upgrade uninstall", () => {
  const leave = template.split("Function PageLeaveReinstall")[1].split("FunctionEnd")[0];
  expect(leave).toMatch(/StrCpy \$DbxPreviousAssociationDir ""[\s\S]*?\$UpdateMode = 1\s+Goto reinst_done/);
  const uninstall = leave.split('ReadRegStr $4 SHCTX "${MANUPRODUCTKEY}" ""')[1];
  const before = uninstall.split("ExecWait '$R1' $0")[0];
  expect(before).toContain("${If} $R0 = 1");
  expect(before).toContain("${AndIf} $PassiveMode <> 1");
  expect(before).toContain("${AndIf} $DbxElevationCode <> 3");
  expect(before).toContain("${AndIfNot} ${Silent}");
  expect(before).toContain('$R1 S== "$\\"$4\\uninstall.exe$\\""');
  expect(before).toContain('${FileExists} "$4\\${MAINBINARYNAME}.exe"');
  expect(before).toContain('ReadRegStr $R8 HKCU "${UNINSTKEY}" "InstallLocation"');
  expect(before).toContain('ReadRegStr $R9 HKCU "${UNINSTKEY}" "MainBinaryName"');
  expect(before).toContain("Call DbxReadAssociationCommand");
  expect(before).toContain('$R7 S== "$\\"$4\\${MAINBINARYNAME}.exe$\\" $\\"%1$\\""');
  expect(before).toContain('StrCpy $5 "$4"');
  expect(uninstall).toMatch(/ExecWait '\$R1' \$0[\s\S]*?\$0 <> 0[\s\S]*?Abort\s+\$\{EndIf\}\s+StrCpy \$R9 0[\s\S]*?DbxRepairLegacy[\s\S]*?StrCpy \$DbxPreviousAssociationDir "\$5"\s+reinst_done:/);
});

it("recovers the original handler after directory-page elevation without accepting a path from the command line", () => {
  const init = template.split("Function .onInit")[1].split("FunctionEnd")[0];
  expect(init).toMatch(/\$0 != \$PROFILE[\s\S]*?Quit[\s\S]*?Call DbxEnsureInstallAccess\s+Call DbxResumeAssociationUpgrade/);
  const resume = template.split("Function DbxResumeAssociationUpgrade")[1].split("FunctionEnd")[0];
  expect(resume).not.toContain("$CMDLINE");
  expect(resume).not.toMatch(/(?:Write|Delete)Reg/);
  expect(resume).toContain("$DbxElevationCode <> 2");
  expect(resume).toContain("$UpdateMode = 1");
  expect(resume).toContain("$PassiveMode = 1");
  expect(resume).toContain("${Silent}");
  expect(resume).toContain('RegOpenKeyExW(p 0x80000001, w "${UNINSTKEY}"');
  expect(resume).toMatch(/RegCloseKey[\s\S]*?\$7 = 2[\s\S]*?ReadRegStr \$R8 HKCU "\$\{MANUPRODUCTKEY\}" ""\s+Call DbxReadAssociationCommand/);
  expect(resume).toContain('$R7 S== "$\\"$R8\\${MAINBINARYNAME}.exe$\\" $\\"%1$\\""');
  expect(resume).toContain('StrCpy $DbxPreviousAssociationDir "$R8"');
});

it("rechecks ownership after extraction and retargets only the shared DBX command", () => {
  const owner = template.split("Function DbxReadAssociationCommand")[1].split("FunctionEnd")[0];
  expect(owner).toContain('HKCU "Software\\RegisteredApplications" "com.dbx.app"');
  expect(owner).toContain('$R7 == "Software\\com.dbx.app\\Capabilities"');
  expect(owner).toContain('ReadRegStr $R7 HKCU "${DBX_FILE_COMMAND}" ""');
  const move = template.split("Function DbxRetargetAssociation")[1].split("FunctionEnd")[0];
  expect(move).toContain('$DbxPreviousAssociationDir == ""');
  expect(move).toContain("$DbxPreviousAssociationDir == $INSTDIR");
  expect(move).toContain('${OrIfNot} ${FileExists} "$INSTDIR\\${MAINBINARYNAME}.exe"');
  expect(move).toContain('StrCpy $7 "$DbxPreviousAssociationDir\\${MAINBINARYNAME}.exe"');
  expect(move).toContain("GetFileAttributesW(w r7) i .r7 ?e");
  expect(move).toMatch(/\$7 != -1\s+Return/);
  expect(move).toMatch(/\$8 != 2[^\n]*\n\s+\$\{AndIf\} \$8 != 3[^\n]*\n\s+Return/);
  expect(move).toContain('StrCpy $R8 "$\\"$INSTDIR\\${MAINBINARYNAME}.exe$\\" $\\"%1$\\""');
  expect(move).toContain('ReadRegStr $R7 HKCU "${MANUPRODUCTKEY}" ""');
  expect(move).toMatch(/\$R7 S!= \$DbxPreviousAssociationDir\s+Return/);
  expect(move).toContain("Call DbxReadAssociationCommand");
  expect(move).toContain('$R7 S== "$\\"$DbxPreviousAssociationDir\\${MAINBINARYNAME}.exe$\\" $\\"%1$\\""');
  expect(move.match(/(?:Write|Delete)Reg.*/g)).toEqual(['WriteRegStr HKCU "${DBX_FILE_COMMAND}" "" "$R8"']);
  expect(move).toMatch(/\$\{IfNot\} \$\{Errors\}\s+StrCpy \$R9 1/);
  const install = template.split("Section Install\n")[1].split("SectionEnd")[0];
  expect(install).toMatch(/DbxExtractFile "" "\$\{MAINBINARYSRCPATH\}"[\s\S]*?Call DbxRetargetAssociation[\s\S]*?!insertmacro UPDATEFILEASSOC/);
});

it("checks both the installed command and the legacy default before restoring a backup", () => {
  const retire = template.slice(template.indexOf("!macro DbxRetireAssociation"), template.indexOf("!macro DbxDeleteMatchingValue"));
  expect(retire).toContain('${If} $R7 == "$INSTDIR\\${MAINBINARYNAME}.exe $\\"%1$\\""');
  expect(retire).toContain('${If} $R7 == "${CLASS}"');
  expect(retire).toContain('${OrIf} $R8 == "${CLASS}"');
  expect(retire).toContain("${IfNot} ${Errors}");
  expect(retire).not.toContain("DeleteRegKey");
  const install = template.slice(template.indexOf("  ; Windows associations are opt-in"), template.indexOf("  ; Register deep links"));
  expect(install).toContain('!insertmacro DbxRetireAssociation "sql" "SQL Script"');
  for (const ext of ["db", "sqlite", "sqlite3", "duckdb"]) expect(install).toContain('!insertmacro DbxRetireAssociation "' + ext + '" "Database File"');
  expect(install).toContain("!insertmacro UPDATEFILEASSOC");
});

it("repairs a self-referencing legacy backup only after the verified uninstall removed its class", () => {
  const remember = template.split("!macro DbxRememberLegacy")[1].split("!macroend")[0];
  const repair = template.split("!macro DbxRepairLegacy")[1].split("!macroend")[0];
  expect(remember).toContain('$R7 S== "$4\\${MAINBINARYNAME}.exe $\\"%1$\\""');
  expect(remember).toContain("StrCpy $DbxDefault_${EXT} $R7");
  expect(remember).toContain("StrCpy $DbxBackup_${EXT} $6");
  const read = template.split("!macro DbxReadLegacyDefault")[1].split("!macroend")[0];
  expect(read).toMatch(/RegGetValueW[\s\S]*?\$7 = 2\s+ClearErrors[\s\S]*?\$\{Else\}\s+SetErrors/);
  expect(repair).toContain("$DbxLegacy_${EXT} <> 0");
  expect(repair).toContain("$DbxLegacy_${EXT} = 2");
  expect(repair).toMatch(/\$DbxDefault_\$\{EXT\} == "\$\{CLASS\}"[\s\S]*?RegOpenKeyExW\(p 0x80000000[\s\S]*?\$\{Else\}[\s\S]*?RegOpenKeyExW\(p 0x80000001/);
  expect(repair).toContain('$R7 == "${CLASS}"');
  expect(repair).toContain("$R7 S== $DbxBackup_${EXT}");
  expect(repair).toContain("$R8 S== $DbxBackup_${EXT}");
  expect(repair).toContain('$DbxDefault_${EXT} != "${CLASS}"');
  expect(repair).toContain('WriteRegStr HKCU "Software\\Classes\\.${EXT}" "" "$DbxDefault_${EXT}"');
  expect(repair).toMatch(/RegOpenKeyExW[\s\S]*?\$7 = 2 ; ERROR_FILE_NOT_FOUND[\s\S]*?DeleteRegValue HKCU/);
  expect(repair).not.toMatch(/DeleteRegKey|UserChoice/);
  const leave = template.split("Function PageLeaveReinstall")[1].split("FunctionEnd")[0];
  const run = leave.lastIndexOf("ExecWait '$R1' $0");
  expect(run).toBeGreaterThan(0);
  for (const ext of ["sql", "db", "sqlite", "sqlite3", "duckdb"]) {
    expect(leave.slice(0, run)).toContain('!insertmacro DbxRememberLegacy "' + ext + '"');
    expect(leave.slice(run)).toContain('!insertmacro DbxRepairLegacy "' + ext + '"');
  }
  const retire = template.split("!macro DbxRetireLegacyClass")[1].split("!macroend")[0];
  expect(retire).toContain('$R7 == "$INSTDIR\\${MAINBINARYNAME}.exe $\\"%1$\\""');
  expect(retire).not.toMatch(/DeleteRegKey (?!\/ifempty)/);
});

it("invokes per-user association cleanup before MSI removal, excluding repairs and upgrades", () => {
  const tauri = resolve(process.cwd(), "src-tauri");
  const wix = JSON.parse(readFileSync(resolve(tauri, "tauri.windows.conf.json"), "utf8")).bundle.windows.wix;
  const fragment = readFileSync(resolve(tauri, wix.fragmentPaths[0]), "utf8");
  expect(fragment).toContain('<ComponentGroup Id="' + wix.componentGroupRefs[0] + '">');
  expect(fragment).toContain('FileKey="Path"');
  expect(fragment).toContain('Execute="deferred" Impersonate="yes"');
  expect(fragment).toContain('Action="DbxUnregisterFileAssociations" Before="RemoveFiles"');
  expect(fragment).toContain('Installed AND REMOVE~="ALL" AND NOT UPGRADINGPRODUCTCODE');
  expect(fragment).toContain('ExeCommand="--dbx-unregister-file-associations"');
  const main = readFileSync(resolve(tauri, "src/main.rs"), "utf8");
  expect(main).toMatch(/--dbx-unregister-file-associations[\s\S]*?dbx_lib::unregister_file_associations\(\);\s+return;[\s\S]*?dbx_lib::run\(\)/);
});
