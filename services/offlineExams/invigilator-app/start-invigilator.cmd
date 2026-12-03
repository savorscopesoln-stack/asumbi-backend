@echo off
rem Invigilator app - double-click to start. Keep this window open during the exam.
cd /d "%~dp0"
title Invigilator app - keep this window open
where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo Node.js is not installed on this laptop.
  echo Install the LTS version from https://nodejs.org then double-click this file again.
  start "" https://nodejs.org/en/download
  pause
  exit /b 1
)
node app.js
echo.
echo The invigilator app has stopped.
pause
