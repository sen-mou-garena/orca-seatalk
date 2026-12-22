@echo off
rem orca-seatalk launcher for Windows: runs dist\orca-seatalk.mjs on Orca's built-in runtime
rem (Orca.exe run as Node, as VS Code's code.cmd does), so nothing else needs installing.
setlocal
set "BUNDLE=%~dp0..\dist\orca-seatalk.mjs"
set "ORCA_SEATALK_LAUNCHER=%~f0"
if exist "%BUNDLE%" goto find_orca
echo orca-seatalk: %BUNDLE% is missing; this checkout is incomplete. 1>&2
exit /b 1

:find_orca
set "ORCA_EXE="
rem ORCA_BIN, when set, is <install dir>\resources\bin\orca.exe: Orca.exe is three levels up.
if defined ORCA_BIN for %%I in ("%ORCA_BIN%\..\..\..") do if exist "%%~fI\Orca.exe" set "ORCA_EXE=%%~fI\Orca.exe"
if not defined ORCA_EXE if exist "%LOCALAPPDATA%\Programs\Orca\Orca.exe" set "ORCA_EXE=%LOCALAPPDATA%\Programs\Orca\Orca.exe"
if not defined ORCA_EXE if exist "%ProgramFiles%\Orca\Orca.exe" set "ORCA_EXE=%ProgramFiles%\Orca\Orca.exe"
if defined ORCA_EXE goto run
echo orca-seatalk: Orca.exe was not found in %LOCALAPPDATA%\Programs\Orca or %ProgramFiles%\Orca. Install Orca first, or set ORCA_BIN to its resources\bin\orca.exe. 1>&2
exit /b 1

:run
set "ELECTRON_RUN_AS_NODE=1"
"%ORCA_EXE%" "%BUNDLE%" %*
exit /b %ERRORLEVEL%
