@echo off
rem Removes the school's exam-room certificate (after exams, or a laptop leaves the school).
cd /d "%~dp0"
net session >nul 2>&1
if errorlevel 1 (
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)
for /f "usebackq delims=" %%T in (`powershell -NoProfile -Command "(New-Object System.Security.Cryptography.X509Certificates.X509Certificate2 '%~dp0school-exams-ca.crt').Thumbprint"`) do set THUMB=%%T
if "%THUMB%"=="" (
  echo school-exams-ca.crt is missing.
) else (
  certutil -delstore Root %THUMB%
)
pause
