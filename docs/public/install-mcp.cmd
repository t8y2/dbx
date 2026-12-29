@echo off
setlocal EnableExtensions DisableDelayedExpansion
set "ERRORLEVEL="
set "RANDOM="
set "sys=%SystemRoot%\System32"
set "arch=%PROCESSOR_ARCHITECTURE%"
rem A 32-bit CMD on x64 redirects System32 to SysWOW64.
if defined PROCESSOR_ARCHITEW6432 (
  set "arch=%PROCESSOR_ARCHITEW6432%"
  set "sys=%SystemRoot%\Sysnative"
)
if /i not "%arch%"=="AMD64" (
  echo Only Windows x64 is supported. 1>&2
  exit /b 1
)
if not defined USERPROFILE exit /b 1
for %%T in (curl certutil tar findstr find) do if not exist "%sys%\%%T.exe" (
  echo Missing system tool: %%T.exe 1>&2
  exit /b 1
)
set "candidate=%~1"
call :validate
if errorlevel 1 (
  echo Usage: install-mcp.cmd 0.4.154 1>&2
  exit /b 1
)
set "target=%candidate%"
set "asset=dbx-mcp-win32-x64.zip"
set "release=https://github.com/t8y2/dbx/releases/download/packages-v%target%"
set "bin=%USERPROFILE%\.dbx\bin"
set "exe=%bin%\dbx-mcp.exe"
set "marker=%bin%\.dbx-mcp-version"
if not exist "%bin%\" (
  mkdir "%bin%" || exit /b 1
)
if exist "%exe%\" exit /b 1
if exist "%marker%\" exit /b 1

rem Use the 32-hex suffix recognized by Desktop cleanup for abandoned stages.
rem Keep the final move on the same volume.
set "id=%RANDOM%%RANDOM%%RANDOM%%RANDOM%%RANDOM%%RANDOM%%RANDOM%%RANDOM%%RANDOM%%RANDOM%%RANDOM%%RANDOM%"
set "stage=%bin%\.dbx-mcp-install.%id:~0,32%"
mkdir "%stage%" || exit /b 1
pushd "%stage%" || (
  rd "%stage%"
  exit /b 1
)
set "preserve="
rem Let CMD hold the lock while checking versions and replacing both files.
rem A relative name avoids CALL expanding percent signs in the profile twice.
set "acquired="
call :install 9>>"..\.dbx-mcp-install.lock"
set "result=%errorlevel%"
if not defined acquired (
  echo Cannot lock the MCP installation. Check permissions or retry later. 1>&2
  set "result=1"
) else (
  del /q "..\.dbx-mcp-install.lock" 2>nul
)
popd
if defined preserve (
  echo Restore the previous version marker from "%stage%\previous-version". 1>&2
  exit /b 1
)
rd /s /q "%stage%"
if not "%result%"=="0" exit /b 1
echo MCP command: "%exe%"
exit /b 0

:install
set "acquired=1"
if not exist "%exe%" goto download
set "current="
"%exe%" --version <nul > current.txt 2>nul
if not "%errorlevel%"=="0" goto legacy
call :single current.txt || goto legacy
call :normalize current.txt || goto legacy
"%sys%\findstr.exe" /r /x /c:"dbx-mcp [0-9.][0-9.]*" normalized.txt > parsed.txt
if errorlevel 1 goto legacy
for /f "tokens=2" %%V in (parsed.txt) do set "current=%%V"
set "candidate=%current%"
call :validate
if not errorlevel 1 goto compareInstalled

:legacy
set "candidate="
if exist "%marker%" (
  call :single ..\.dbx-mcp-version && set /p "candidate="<"%marker%"
)
call :validate
if errorlevel 1 (
  echo Cannot determine installed version. Check the existing installation. 1>&2
  exit /b 1
)
set "current=%candidate%"

:compareInstalled
call :compare
if errorlevel 2 (
  echo Keeping newer version %current%.
  exit /b 0
)
if errorlevel 1 (
  echo Already up to date: %current%.
  exit /b 0
)

:download
call :fetch SHA256SUMS || goto unavailable
call :fetch %asset% || goto unavailable
call :normalize SHA256SUMS || goto invalid
rem Reject duplicate entries even when one of them has the right hash.
"%sys%\findstr.exe" /e /l /c:" %asset%" /c:"*%asset%" normalized.txt > entry.txt
call :single entry.txt || goto invalid
"%sys%\certutil.exe" -hashfile "%asset%" SHA256 > hash.txt || goto invalid
"%sys%\findstr.exe" /r /x /c:"[a-fA-F0-9][a-fA-F0-9]*" hash.txt > digest.txt
call :single digest.txt || goto invalid
set "hash="
set /p "hash="<digest.txt
if not defined hash goto invalid
if "%hash:~63,1%"=="" goto invalid
if not "%hash:~64%"=="" goto invalid
"%sys%\findstr.exe" /i /l /x /c:"%hash%  %asset%" /c:"%hash% *%asset%" entry.txt >nul || goto invalid

"%sys%\tar.exe" -tf "%asset%" > members.txt || goto invalid
call :single members.txt || goto invalid
call :normalize members.txt || goto invalid
"%sys%\findstr.exe" /l /x /c:"dbx-mcp.exe" normalized.txt >nul || goto invalid
rem Stream the one member to a regular file. Never extract archive paths or links.
"%sys%\tar.exe" -xOf "%asset%" dbx-mcp.exe > dbx-mcp.exe || goto invalid
".\dbx-mcp.exe" --version <nul > version.txt || goto invalid
call :single version.txt || goto invalid
call :normalize version.txt || goto invalid
"%sys%\findstr.exe" /l /x /c:"dbx-mcp %target%" normalized.txt >nul || goto invalid
>new-version echo %target%
"%sys%\findstr.exe" /l /x /c:"%target%" new-version >nul || goto invalid

rem Publish the marker first. The final same-volume move is the commit point.
rem Keep the old executable in place until every other operation has succeeded.
if exist "%marker%" (
  copy /b /y "%marker%" previous-version >nul || goto markerFailed
)
move /y new-version "%marker%" >nul || goto markerFailed
move /y dbx-mcp.exe "%exe%" >nul || goto rollback
echo Installed dbx-mcp %target%.
exit /b 0

:markerFailed
echo Cannot update the version marker. The executable is unchanged. 1>&2
exit /b 1

:rollback
echo Cannot replace dbx-mcp.exe. Close clients using it and try again. 1>&2
if exist previous-version (
  move /y previous-version "%marker%" >nul || set "preserve=1"
) else (
  del /q "%marker%"
  if exist "%marker%" echo Could not remove the new version marker. 1>&2
)
exit /b 1

:normalize
rem Rust and GitHub can emit LF only. Give findstr /x and /e CRLF lines.
>normalized.txt (
  for /f "usebackq delims=" %%L in ("%~1") do echo(%%L
) || exit /b 1
exit /b 0

:fetch
"%sys%\curl.exe" -q -fsSL --proto "=https" --proto-redir "=https" --max-time 180 -o "%~1" "%release%/%~1"
exit /b %errorlevel%

:single
"%sys%\find.exe" /v /c "" < "%~1" > count.txt
if not "%errorlevel%"=="0" exit /b 1
"%sys%\findstr.exe" /x /c:"1" count.txt >nul
exit /b %errorlevel%

:unavailable
echo Cannot download release %target% from GitHub. 1>&2
exit /b 1

:invalid
echo Release checksum, archive or executable validation failed. 1>&2
exit /b 1

:validate
rem Reject leading zeroes and components longer than six digits before IF compares numbers.
2>nul set candidate| "%sys%\findstr.exe" /i /r /x /c:"candidate=[0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*" | "%sys%\findstr.exe" /v /r /c:"=0[0-9]" /c:"\.0[0-9]" /c:"[0-9][0-9][0-9][0-9][0-9][0-9][0-9]" >nul
if errorlevel 1 exit /b 1
exit /b 0

:compare
for /f "tokens=1-6 delims=." %%a in ("%current%.%target%") do (
    if %%a lss %%d exit /b 0
    if %%a gtr %%d exit /b 2
    if %%b lss %%e exit /b 0
    if %%b gtr %%e exit /b 2
    if %%c lss %%f exit /b 0
    if %%c gtr %%f exit /b 2
)
exit /b 1
