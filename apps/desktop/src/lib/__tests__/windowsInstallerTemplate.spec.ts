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

describe("optional per-user DBX data directory", () => {
  it("keeps the choice scoped to the installation and does not clear it on silent upgrade", () => {
    const choose = template.indexOf("Page custom DbxDataPage DbxDataLeave");
    expect(choose).toBeGreaterThan(template.indexOf("!insertmacro MUI_PAGE_DIRECTORY"));
    expect(choose).toBeLessThan(template.indexOf("!insertmacro MUI_PAGE_INSTFILES"));
    expect(template).toContain('ReadRegStr $DbxDataDirectory HKCU "${DBX_DATADIRS_KEY}" "$INSTDIR"');
    expect(template).toContain('WriteRegStr HKCU "${DBX_DATADIRS_KEY}" "$INSTDIR" "$DbxDataDirectory"');
    expect(template.indexOf("WriteUninstaller")).toBeLessThan(template.indexOf("${If} $DbxDataDirectoryFor == $INSTDIR"));
    expect(template).not.toMatch(/RMDir.*\$DbxDataDirectory/);
  });

  it("forgets this installation's mapping only on a real uninstall without deleting the selected data", () => {
    const uninstall = template.slice(template.indexOf("Section Uninstall"));
    expect(uninstall).toContain('${If} $UpdateMode <> 1\n    DeleteRegValue HKCU "${DBX_DATADIRS_KEY}" "$INSTDIR"');
    expect(uninstall).not.toMatch(/DeleteRegKey.*DBX_DATADIRS_KEY|RMDir.*DbxDataDirectory/i);
  });

  const leave = template.slice(template.indexOf("Function DbxDataLeave"), template.indexOf("; 6. Start menu shortcut page"));

  const commands = leave.replace(/\s+/g, " ");

  it("allows the current admin token only when TokenElevationType confirms there is no linked token", () => {
    expect(commands).toContain("StrCpy $6 0 Call DbxUpdateElevationStatus ${If} $DbxIsAdmin != 0");
    expect(commands).toContain(
      "GetTokenInformation(p r1, i 18, *i .r6, i 4, *i .r3) i .r0' " +
        "${If} $0 = 0 ${OrIf} $3 != 4 System::Call 'kernel32::CloseHandle(p r1)' Goto dbx_data_invalid",
    );
    expect(commands).toContain("${Else} System::Call 'kernel32::CloseHandle(p r1)' ${If} $6 != 1 Goto dbx_data_invalid");
    expect(commands).toContain("IsUserAnAdmin() i .r0' ${If} $0 = 0 ${OrIf} $6 = 1 System::Call 'shell32::SHCreateDirectoryExW");
  });

  it("requires a successful limited-token probe after UAC elevation and always reverts it", () => {
    expect(leave).toContain("PathIsUNCW");
    expect(leave).toContain("PathGetDriveNumberW");
    expect(commands).toContain(
      "${ElseIf} $6 = 2 System::Call 'advapi32::GetTokenInformation(p r1, i 19, *p .r2, i ${NSIS_PTR_SIZE}, *i .r3) i .r0' " +
        "System::Call 'kernel32::CloseHandle(p r1)' ${If} $0 = 0 Goto dbx_data_invalid",
    );
    expect(leave).toContain("ImpersonateLoggedOnUser");
    const probe = leave.slice(leave.indexOf("ImpersonateLoggedOnUser"), leave.indexOf("RevertToSelf"));
    expect(probe).toMatch(/IsUserAnAdmin[^]*\$0 = 0[^]*SHCreateDirectoryExW[^]*GetTempFileNameW[^]*DeleteFileW/);
    expect(leave).toMatch(/ImpersonateLoggedOnUser[^]*\$0 = 0\s+Goto dbx_data_invalid/);
    expect(leave).toMatch(/\$\{If\} \$6 = 2\s+System::Call 'advapi32::RevertToSelf[^]*\$0 = 0[^]*Quit/);
    expect(probe.slice(probe.indexOf("IsUserAnAdmin"))).not.toMatch(/Goto|Abort|Return|MessageBox/);
  });
});
