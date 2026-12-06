@echo off
setlocal
cd /d "%~dp0"
powershell -NoProfile -Command "$url='http://127.0.0.1:4328'; try { $null=Invoke-RestMethod ($url+'/classroom-assets/index.json') -TimeoutSec 2 -ErrorAction Stop } catch { Start-Process node -ArgumentList 'scripts/start-bim-lookup.mjs' -WorkingDirectory (Get-Location).Path -WindowStyle Hidden; $online=$false; foreach ($attempt in 1..30) { Start-Sleep -Milliseconds 400; try { $null=Invoke-RestMethod ($url+'/classroom-assets/index.json') -TimeoutSec 1 -ErrorAction Stop; $online=$true; break } catch {} }; if (-not $online) { Write-Error 'Close the old BIM server on port 4328 and start the classroom again.'; exit 1 } }; Start-Process ($url+'/classroom.html')"
if errorlevel 1 pause
