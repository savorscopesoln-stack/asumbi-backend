@echo off
rem Run ONCE on the invigilator laptop: lets student laptops reach port 8443.
cd /d "%~dp0"
net session >nul 2>&1
if errorlevel 1 (
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)
netsh advfirewall firewall delete rule name="Invigilator app (exams)" >nul 2>&1
netsh advfirewall firewall add rule name="Invigilator app (exams)" dir=in action=allow protocol=TCP localport=8443 profile=any
if errorlevel 1 (
  echo Could not add the firewall rule.
) else (
  echo Done. Student laptops can now reach this laptop on port 8443.
)
pause
