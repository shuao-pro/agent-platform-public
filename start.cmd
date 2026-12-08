@echo off
rem One-click launcher for Windows: double-click this file.
rem Keep this file ASCII-only on purpose: cmd.exe under a legacy code page
rem mangles UTF-8, and a mis-parsed line here is a launcher that will not start.
setlocal
cd /d "%~dp0"
chcp 65001 >nul 2>&1

set "NODE_EXE="
for /f "delims=" %%i in ('where node 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%i"
if not defined NODE_EXE if exist "%USERPROFILE%\.dsh\dsh-runtimes\dsh-next-primary-runtime\dependencies\node\bin\node.exe" set "NODE_EXE=%USERPROFILE%\.dsh\dsh-runtimes\dsh-next-primary-runtime\dependencies\node\bin\node.exe"

if not defined NODE_EXE (
  echo [start] Node.js 24+ was not found on PATH.
  echo [start] Install it, or set AP_NODE to a node.exe and run this file again.
  pause
  exit /b 1
)

"%NODE_EXE%" "%~dp0bin\start.mjs" %*
set "RC=%ERRORLEVEL%"
if not "%RC%"=="0" pause
exit /b %RC%
