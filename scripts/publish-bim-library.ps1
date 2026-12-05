param([switch]$DryRun)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$release = Join-Path $repo ("output/bim-public-release-" + [Guid]::NewGuid().ToString('N'))

& python (Join-Path $PSScriptRoot 'stage-public-bim.py') --output $release
if ($LASTEXITCODE -ne 0) { throw 'Public BIM staging failed' }

$deploy = @('--offline', 'wrangler@4.170.0', 'deploy', '--config',
    (Join-Path $repo 'deploy/bim-motion/wrangler.jsonc'), '--assets', $release)
if ($DryRun) { $deploy += '--dry-run' }
Push-Location -LiteralPath $repo
try {
    & npx @deploy
    if ($LASTEXITCODE -ne 0) { throw 'BIM Worker deployment failed' }
} finally {
    Pop-Location
}
