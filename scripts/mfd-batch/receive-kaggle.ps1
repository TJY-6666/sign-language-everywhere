param(
    [Parameter(Mandatory)][string]$KernelVersion,
    [Parameter(Mandatory)][string]$Assignment,
    [Parameter(Mandatory)][string]$Destination,
    [Parameter(Mandatory)][string]$Python,
    [switch]$PassesOnly,
    [switch]$CheckOnly
)

$ErrorActionPreference = 'Stop'
Set-Location (Join-Path $PSScriptRoot '../..')
$env:PYTHONUTF8 = '1'
$env:PYTHONIOENCODING = 'utf-8'
if ($KernelVersion -notmatch '^([a-zA-Z0-9_-]+/[a-zA-Z0-9_-]+)/[1-9][0-9]*$') {
    throw 'Supply an exact Kaggle notebook version in owner/notebook/version form.'
}
$notebook = $Matches[1]
$archiveName = 'mfd-cpu-pilot-results.zip'
$archive = Join-Path $Destination $archiveName
New-Item -ItemType Directory -Path $Destination -Force | Out-Null

$lastStatus = ''
$queryFailures = 0
$authFailedAt = $null
while ($true) {
    $status = uvx --python 3.13 --with six --from kaggle kaggle kernels status $notebook 2>&1
    if ($LASTEXITCODE -ne 0) {
        $problem = $status -join "`n"
        if ($problem -match "Authentication required|Permission 'kernels\.get' was denied") {
            if ($null -eq $authFailedAt) {
                $authFailedAt = [DateTime]::UtcNow
                Write-Output 'Kaggle sign-in is temporarily unavailable. Waiting for the CLI to refresh it.'
            }
            if (([DateTime]::UtcNow - $authFailedAt).TotalMinutes -ge 35) {
                throw "Kaggle is still denying status access for $notebook after 35 minutes."
            }
            Start-Sleep -Seconds 45
            continue
        }
        Write-Error -Message $problem -ErrorAction Continue
        $queryFailures++
        if ($queryFailures -ge 5) { throw 'Kaggle status remained unavailable after five attempts.' }
        Start-Sleep -Seconds 30
        continue
    }
    $authFailedAt = $null
    $queryFailures = 0
    if ($status -ne $lastStatus) {
        Write-Output $status
        $lastStatus = $status
    }
    if ($status -match 'KernelWorkerStatus\.COMPLETE"') { break }
    if ($status -notmatch 'KernelWorkerStatus\.(QUEUED|RUNNING)"') { throw "Kaggle stopped with status $status" }
    Start-Sleep -Seconds 45
}

for ($attempt = 1; $attempt -le 5; $attempt++) {
    uvx --python 3.13 --with six --from kaggle kaggle kernels output $KernelVersion -p $Destination --file-pattern '^mfd-cpu-pilot-results\.zip$'
    if ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $archive -PathType Leaf)) { break }
    if ($attempt -eq 5) { throw 'Kaggle did not return the result archive after five attempts.' }
    Start-Sleep -Seconds 20
}

$importFlags = @()
if ($PassesOnly) { $importFlags += '--passes-only' }
if ($CheckOnly) { $importFlags += '--check' }
& $Python -X utf8 (Join-Path $PSScriptRoot 'import-kaggle.py') $archive --assignment $Assignment @importFlags
if ($LASTEXITCODE -ne 0) { throw 'Kaggle result verification or import failed.' }
