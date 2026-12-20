@echo off
rem Double-click to start Perspective Art Generator on this computer: it opens in your browser at http://localhost:4731/
setlocal
title Perspective Art Generator
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo Perspective Art Generator needs Node.js. Install the LTS version from https://nodejs.org and run this again.
  pause
  exit /b 1
)

if not exist "node_modules\vite" (
  echo Installing packages, only needed the first time...
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    echo.
    echo Installing the packages failed, see the messages above.
    pause
    exit /b 1
  )
)

node tools\start.mjs
if errorlevel 1 pause
