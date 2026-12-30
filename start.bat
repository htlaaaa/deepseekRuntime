@echo off
setlocal enableextensions
cd /d "%~dp0"

rem ==== locate a Node.js 22.13+ (24 recommended) ================================
set "NODE=D:\nvm\v24.21.0\node.exe"
if not exist "%NODE%" set "NODE=D:\nvm4w\nodejs\node.exe"
if not exist "%NODE%" (
  for /f "delims=" %%i in ('where node 2^>nul') do (
    set "NODE=%%i"
    goto :haveNode
  )
)
:haveNode

"%NODE%" -e "process.exit(require('node:sqlite').DatabaseSync?0:1)" >nul 2>nul
if errorlevel 1 (
  echo.
  echo [ERROR] Node.js 22.13+ required ^(24 recommended^). Found:
  "%NODE%" -v 2>nul
  echo.
  echo Fix: point the NODE path near the top of this file at a Node 24 node.exe.
  pause
  exit /b 1
)

rem ==== defaults (override by setting the env var before running) =============
if not defined PLATFORM_PORT set "PLATFORM_PORT=8790"
if not defined RUNTIME_OPEN_BROWSER set "RUNTIME_OPEN_BROWSER=1"

if not defined PLATFORM_DATA_DIR set "PLATFORM_DATA_DIR=runtime\data\dev"
if not defined PLATFORM_TOKEN set "PLATFORM_LOCAL_SESSION=1"
echo Starting deepseekRuntime Platform...
echo Data: %PLATFORM_DATA_DIR%
echo Local console: http://127.0.0.1:%PLATFORM_PORT%/
echo Legacy chat is available via start-legacy.bat
"%NODE%" -v
echo Browser will open automatically when the server is ready.
echo To disable that, run:  set RUNTIME_OPEN_BROWSER=0  before this script.
echo Press Ctrl+C to stop.
echo.

"%NODE%" "runtime\platform\server.mjs"
set "CODE=%ERRORLEVEL%"

echo.
echo Server exited with code %CODE%.
pause
