@echo off
setlocal
cd /d "%~dp0"
set HOST=127.0.0.1
set PORT=4327
set CLASSROOM_LOCAL=1
powershell -NoProfile -Command "$url='http://127.0.0.1:4327'; try { $null=Invoke-RestMethod ($url+'/classroom-assets/index.json') -TimeoutSec 2 -ErrorAction Stop } catch { Start-Process node -ArgumentList 'server/index.mjs' -WorkingDirectory (Get-Location).Path -WindowStyle Hidden; $online=$false; foreach ($attempt in 1..30) { Start-Sleep -Milliseconds 400; try { $null=Invoke-RestMethod ($url+'/classroom-assets/index.json') -TimeoutSec 1 -ErrorAction Stop; $online=$true; break } catch {} }; if (-not $online) { Write-Error 'Classroom server failed to start on port 4327.'; exit 1 } }; Start-Process ($url+'/classroom.html')"
if errorlevel 1 pause
