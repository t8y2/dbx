$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

function Get-Download([string]$Url, [string]$Destination) {
    try {
        Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $Destination -TimeoutSec 120 | Out-Null
        return $true
    } catch { return $false }
}
function Test-Version([string]$Value) { return $Value -cmatch '^[0-9]+\.[0-9]+\.[0-9]+$' }
function Read-Json([string]$Path) {
    try { return Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json } catch { return $null }
}
function Get-InstalledVersion([string]$Binary, [string]$Marker) {
    if (!(Test-Path -LiteralPath $Binary -PathType Leaf)) { return '' }
    $process = New-Object System.Diagnostics.Process
    try {
        $process.StartInfo = New-Object System.Diagnostics.ProcessStartInfo
        $process.StartInfo.FileName = $Binary
        $process.StartInfo.Arguments = '--version'
        $process.StartInfo.UseShellExecute = $false
        $process.StartInfo.CreateNoWindow = $true
        $process.StartInfo.RedirectStandardInput = $true
        $process.StartInfo.RedirectStandardOutput = $true
        $process.StartInfo.RedirectStandardError = $true
        [void]$process.Start()
        $process.StandardInput.Close()
        if (!$process.WaitForExit(3000)) { $process.Kill(); $process.WaitForExit() }
        if ($process.ExitCode -eq 0) {
            $reported = $process.StandardOutput.ReadToEnd().Trim() -replace '^dbx-mcp ', ''
            if (Test-Version $reported) { return $reported }
        }
    } catch {} finally { $process.Dispose() }
    if (Test-Path -LiteralPath $Marker -PathType Leaf) {
        $reported = (Get-Content -LiteralPath $Marker -Raw).Trim()
        if (Test-Version $reported) { return $reported }
    }
    return ''
}
function Move-Atomic([string]$Source, [string]$Destination) {
    if ([IO.File]::Exists($Destination)) { [IO.File]::Replace($Source, $Destination, [NullString]::Value) }
    else { [IO.File]::Move($Source, $Destination) }
}
function Remove-McpReplacementTempFiles([string]$Directory) {
    try {
        $item = Get-Item -LiteralPath $Directory -Force -ErrorAction Stop
        if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) { return }
        Get-ChildItem -LiteralPath $Directory -Force -ErrorAction Stop | Where-Object {
            !$_.PSIsContainer -and !($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -and
            $_.Name -imatch '\Adbx-mcp\.exe[~.]RF[0-9a-f]+\.TMP\z'
        } | ForEach-Object {
            # A running MCP process may still hold the old executable; retry on the next run.
            # A READONLY attribute makes [IO.File]::Delete throw, so one read-only
            # leftover would otherwise survive every install; clear it first.
            try { $_.Attributes = $_.Attributes -band (-bnot [IO.FileAttributes]::ReadOnly) } catch {}
            try { [IO.File]::Delete($_.FullName) } catch {}
        }
    } catch {}
}
function Send-EnvironmentChangeNotification {
    try {
        if (!('DbxInstaller.NativeMethods' -as [type])) {
            Add-Type -Namespace DbxInstaller -Name NativeMethods -MemberDefinition @'
[DllImport("user32.dll", CharSet = CharSet.Auto, SetLastError = true)]
public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);
'@
        }
        $notified = [UIntPtr]::Zero
        # HWND_BROADCAST (0xffff), WM_SETTINGCHANGE (0x1a), SMTO_ABORTIFHUNG (0x2).
        # [Environment]::SetEnvironmentVariable sent this automatically; the raw
        # registry write below has to do it itself or running apps never learn.
        [void][DbxInstaller.NativeMethods]::SendMessageTimeout([IntPtr]0xffff, 0x1a, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$notified)
    } catch {}
}
function Get-UpdatedUserPath([string]$Raw, [string]$Directory) {
    # Returns the text to store, or nothing when $Directory is already listed.
    # Works on the raw registry text, so %VAR% references stay unexpanded.
    $target = $Directory.TrimEnd('\')
    foreach ($entry in @($Raw -split ';')) {
        $trimmed = $entry.Trim().TrimEnd('\')
        if ($trimmed -eq $target) { return }
        if ([Environment]::ExpandEnvironmentVariables($trimmed).TrimEnd('\') -eq $target) { return }
    }
    "$Directory;$Raw"
}
function Set-InstallPath([string]$Directory) {
    try {
        $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
        try {
            # Edit the raw value: GetEnvironmentVariable returns %VAR% references already
            # expanded, and SetEnvironmentVariable writes REG_SZ, which froze references
            # such as %JAVA_HOME%\bin and downgraded the value type.
            $options = [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames
            $raw = [string]$key.GetValue('Path', '', $options)
            $updated = Get-UpdatedUserPath $raw $Directory
            if ($null -ne $updated) {
                # Keep the value's existing type, e.g. REG_EXPAND_SZ.
                $kind = [Microsoft.Win32.RegistryValueKind]::String
                try { $kind = $key.GetValueKind('Path') } catch {}
                $key.SetValue('Path', $updated, $kind)
                Send-EnvironmentChangeNotification
            }
        } finally { $key.Dispose() }
        if (($env:Path -split ';') -notcontains $Directory) { $env:Path = "$Directory;$env:Path" }
    } catch { Write-Warning "Could not update user PATH. Client configs use the absolute path: $Directory" }
}
function Show-Configs([string]$Binary) {
    Write-Output "`nClaude Code (.mcp.json), Cursor (.cursor/mcp.json), ZCode config, generic JSON:"
    @{ mcpServers = @{ dbx = @{ command = $Binary } } } | ConvertTo-Json -Depth 5
    $quoted = ConvertTo-Json -InputObject $Binary -Compress
    Write-Output "`nCodex (~/.codex/config.toml):`n[mcp_servers.dbx]`ncommand = $quoted"
    $launcher = Get-Command dbx-mcp-server -ErrorAction SilentlyContinue
    if ($launcher) {
        Write-Output "`nExisting npm launcher: $($launcher.Source)"
        Write-Output "Replace its command with $quoted and remove Node/npx arguments; preserve env."
        Write-Output 'Optional cleanup: npm rm -g @dbx-app/mcp-server'
    }
}

function Get-McpPlatform {
    if ([Environment]::OSVersion.Platform -ne [PlatformID]::Win32NT) { throw 'Use install-mcp on macOS or Linux.' }
    try { $architecture = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString() }
    catch { $architecture = $env:PROCESSOR_ARCHITEW6432; if (!$architecture) { $architecture = $env:PROCESSOR_ARCHITECTURE } }
    switch ($architecture) {
        { $_ -in 'Arm64', 'ARM64' } { return 'win32-arm64' }
        { $_ -in 'X64', 'AMD64' } { return 'win32-x64' }
        default { throw 'Unsupported CPU architecture; Windows x64 or ARM64 is required.' }
    }
}

function Install-DbxMcp {
    $platform = Get-McpPlatform
    $installDir = [IO.Path]::GetFullPath((Join-Path $HOME '.dbx\bin'))
    [IO.Directory]::CreateDirectory($installDir) | Out-Null
    $binary = Join-Path $installDir 'dbx-mcp.exe'
    $marker = Join-Path $installDir '.dbx-mcp-version'
    $workDir = Join-Path $installDir ('.dbx-mcp-install.' + [Guid]::NewGuid().ToString('N'))
    [IO.Directory]::CreateDirectory($workDir) | Out-Null
    # The CMD installer holds this file open while it checks and publishes both files.
    $lockPath = Join-Path $installDir '.dbx-mcp-install.lock'
    $installLock = $null
    try {
        try {
            $installLock = [IO.File]::Open($lockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
        } catch [IO.IOException] {
            throw 'Cannot lock the MCP installation. Check permissions or retry later.'
        }
        $metadataFile = Join-Path $workDir 'metadata.json'
        $registries = @('https://registry.npmjs.org', 'https://registry.npmmirror.com')
        $version = ''
        foreach ($registry in $registries) {
            if (Get-Download "$registry/@dbx-app/mcp-server/latest" $metadataFile) {
                $candidate = (Read-Json $metadataFile).version
                if (Test-Version $candidate) { $version = $candidate; break }
            }
        }
        if (!$version -and (Get-Download 'https://api.github.com/repos/t8y2/dbx/git/matching-refs/tags/packages-v' $metadataFile)) {
            $tags = @(Read-Json $metadataFile)
            # Windows PowerShell 5.1's ConvertFrom-Json emits a JSON array as a single
            # Object[] item; flatten it so every tag is matched below.
            if ($tags.Count -eq 1 -and $tags[0] -is [array]) { $tags = [Object[]]$tags[0] }
            $versions = @($tags | ForEach-Object {
                if ($_.ref -cmatch '^refs/tags/packages-v([0-9]+\.[0-9]+\.[0-9]+)$') { [version]$Matches[1] }
            } | Sort-Object -Descending)
            if ($versions) { $version = [string]@($versions)[0] }
        }
        if (!(Test-Version $version)) { throw 'Unable to resolve a release (offline or registries unavailable); existing installation unchanged.' }
        $current = Get-InstalledVersion $binary $marker
        if ($current -eq $version) {
            Write-Output "dbx-mcp $version already up to date"
            Set-InstallPath $installDir
            Show-Configs $binary
            return
        }
        if ((Test-Version $current) -and [version]$current -gt [version]$version) {
            Write-Output "dbx-mcp $current is newer than available $version; keeping current installation"
            Set-InstallPath $installDir
            Show-Configs $binary
            return
        }
        $archive = Join-Path $workDir 'archive.tgz'
        $stagedBinary = Join-Path $workDir 'dbx-mcp.exe'
        $downloaded = $false
        foreach ($registry in $registries) {
            if (!(Get-Command tar.exe -ErrorAction SilentlyContinue)) { break }
            if (!(Get-Download "$registry/@dbx-app/mcp-$platform/$version" $metadataFile)) { continue }
            $integrity = (Read-Json $metadataFile).dist.integrity
            if ($integrity -cnotmatch '^sha512-[A-Za-z0-9+/]{86}==$') { continue }
            if (!(Get-Download "$registry/@dbx-app/mcp-$platform/-/mcp-$platform-$version.tgz" $archive)) { continue }
            $stream = [IO.File]::OpenRead($archive)
            $hasher = [Security.Cryptography.SHA512]::Create()
            try { $actual = 'sha512-' + [Convert]::ToBase64String($hasher.ComputeHash($stream)) }
            finally { $stream.Dispose(); $hasher.Dispose() }
            if ($actual -cne $integrity) { throw "Integrity verification failed for $registry; refusing to install." }
            # GNU tar (Git for Windows / MSYS2) parses an absolute archive path such as
            # C:\...\archive.tgz as a remote "host:file" operand and fails with
            # "tar (child): Cannot connect to C: resolve failed". Extract through a
            # relative archive name from inside the work directory so both GNU tar and
            # the bsdtar shipped with Windows treat it as a local file.
            Push-Location $workDir
            try {
                & tar.exe -xzf 'archive.tgz' -C '.' 'package/bin/dbx-mcp.exe' 2>$null
            } finally {
                Pop-Location
            }
            if ($LASTEXITCODE -ne 0) { throw 'Binary missing from npm archive.' }
            [IO.File]::Move((Join-Path $workDir 'package\bin\dbx-mcp.exe'), $stagedBinary)
            $downloaded = $true
            break
        }
        if (!$downloaded) {
            $asset = "dbx-mcp-$platform.zip"
            $release = "https://github.com/t8y2/dbx/releases/download/packages-v$version"
            $checksums = Join-Path $workDir 'SHA256SUMS'
            if (!(Get-Download "$release/SHA256SUMS" $checksums) -or !(Get-Download "$release/$asset" $archive)) {
                throw 'All download sources unavailable; existing installation unchanged.'
            }
            $hashes = @(Get-Content -LiteralPath $checksums | ForEach-Object {
                if ($_ -match ('^([a-fA-F0-9]{64})\s+\*?' + [regex]::Escape($asset) + '$')) { $Matches[1] }
            })
            if ($hashes.Count -ne 1 -or (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $hashes[0]) {
                throw 'SHA256 verification failed; refusing to install.'
            }
            Add-Type -AssemblyName System.IO.Compression.FileSystem
            $zip = [IO.Compression.ZipFile]::OpenRead($archive)
            try {
                $entry = $zip.GetEntry('dbx-mcp.exe')
                if (!$entry) { throw 'Binary missing from Release archive.' }
                [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $stagedBinary)
            } finally { $zip.Dispose() }
        }
        $staged = Get-Item -LiteralPath $stagedBinary
        if (!$staged.Length -or ($staged.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'Downloaded binary is empty or a link.' }
        $stagedMarker = Join-Path $workDir 'version'
        [IO.File]::WriteAllText($stagedMarker, "$version`n", (New-Object Text.UTF8Encoding($false)))
        Move-Atomic $stagedBinary $binary
        Move-Atomic $stagedMarker $marker
        Set-InstallPath $installDir
        Write-Output "Installed dbx-mcp $version at $binary"
        Show-Configs $binary
    } finally {
        Remove-Item -LiteralPath $workDir -Recurse -Force -ErrorAction SilentlyContinue
        if ($null -ne $installLock) {
            try { Remove-McpReplacementTempFiles $installDir }
            finally {
                $installLock.Dispose()
                Remove-Item -LiteralPath $lockPath -Force -ErrorAction SilentlyContinue
            }
        }
    }
}

Install-DbxMcp
