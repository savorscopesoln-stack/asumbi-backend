@echo off
rem Run ONCE on each Windows student laptop (and lab PC). Needs an administrator.
rem Installs the school's exam-room certificate so Safe Exam Browser trusts
rem the invigilator laptop's https address. It cannot be used for any website:
rem the invigilator certificates it signs only cover private Wi-Fi addresses.
cd /d "%~dp0"
net session >nul 2>&1
if errorlevel 1 (
  echo Asking for administrator permission...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)
if not exist "school-exams-ca.crt" (
  echo school-exams-ca.crt is missing. Keep it in the same folder as this file.
  pause
  exit /b 1
)
certutil -addstore -f Root "school-exams-ca.crt"
if errorlevel 1 (
  echo.
  echo The certificate was NOT installed.
) else (
  echo.
  echo Certificate installed. Close and reopen Safe Exam Browser.
)
pause
