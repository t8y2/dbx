@echo off
setlocal

if defined DBX_JAVA_BIN (
    if exist "%DBX_JAVA_BIN%" (
        set "JAVA_BIN=%DBX_JAVA_BIN%"
        goto :run
    )
)

if defined JAVA_HOME (
    if exist "%JAVA_HOME%\bin\java.exe" (
        set "JAVA_BIN=%JAVA_HOME%\bin\java.exe"
        goto :run
    )
)

rem Check each exit code on its own line: inside a ( ) block %errorlevel% is
rem expanded before the block runs, so a failing "java -version" went unnoticed.
where java >nul 2>nul
if %errorlevel% neq 0 goto :java_missing
java -version >nul 2>nul
if %errorlevel% neq 0 goto :java_missing
set "JAVA_BIN=java"
goto :run

:java_missing
echo Java runtime not found. Install Java or the optional DBX JDBC runtime. >&2
exit /b 127

:run
"%JAVA_BIN%" -Dfile.encoding=UTF-8 -Dsun.stdout.encoding=UTF-8 -Dsun.stderr.encoding=UTF-8 -cp "%~dp0..\lib\dbx-jdbc-plugin.jar" app.dbx.jdbc.maven.DbxMavenResolver %*
