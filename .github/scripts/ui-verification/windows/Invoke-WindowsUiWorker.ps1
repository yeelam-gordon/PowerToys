# Copyright (c) Microsoft Corporation. Licensed under the MIT license.
<#
.SYNOPSIS
Bounded live UI verification on one ephemeral hosted Windows runner; no VM or credential isolation.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$GatePath,
    [Parameter(Mandatory)][string]$SourcePath,
    [Parameter(Mandatory)][string]$TrustedRoot,
    [Parameter(Mandatory)][string]$WorkRoot,
    [Parameter(Mandatory)][string]$CopilotPath,
    [Parameter(Mandatory)][string]$ResultPath,
    [string]$EvidencePath
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$modelToken = $env:COPILOT_GITHUB_TOKEN
. "$PSScriptRoot\ProcessEnvironment.ps1"
Remove-CandidateSecrets
. "$PSScriptRoot\CheckoutPaths.ps1"
$WorkRoot = [IO.Path]::GetFullPath($WorkRoot)
$runRoot = Join-Path $WorkRoot ([guid]::NewGuid().ToString())
$outputRoot = if ($EvidencePath) { [IO.Path]::GetFullPath($EvidencePath) } else { Join-Path $runRoot 'evidence' }
foreach ($checkout in @($SourcePath, $TrustedRoot)) {
    $checkout = [IO.Path]::GetFullPath($checkout)
    if ($outputRoot -ieq $checkout -or $outputRoot.StartsWith("$checkout\", [StringComparison]::OrdinalIgnoreCase)) {
        throw 'EvidencePath must be outside both checkouts'
    }
}
if (Test-Path -LiteralPath $outputRoot) { throw 'Evidence directory must be new (no stale diagnostics)' }
$null = New-Item -ItemType Directory -Path $outputRoot -Force
$toolsRoot = Join-Path $runRoot 'tools'
$configPath = Join-Path $runRoot 'bridge.json'
$succeeded = $false
$cleanupErrors = @()
$runStarted = Get-Date
$gate = $null
try {
    if (-not $modelToken) { throw 'COPILOT_GITHUB_TOKEN is required for the native agent invocation' }
    if (-not $IsWindows -or $PSVersionTable.PSVersion.Major -lt 7) { throw 'Windows PowerShell 7 required' }
    $pwsh = (Get-Command pwsh.exe -ErrorAction Stop).Source
    $node = (Get-Command node.exe -ErrorAction Stop).Source
    foreach ($key in @('GatePath', 'SourcePath', 'TrustedRoot', 'CopilotPath')) {
        Set-Variable -Name $key -Value (Resolve-Path -LiteralPath (Get-Variable -Name $key -ValueOnly)).ProviderPath
    }
    if ($SourcePath -ieq $TrustedRoot -or $SourcePath.StartsWith("$TrustedRoot\", [StringComparison]::OrdinalIgnoreCase) -or
        $TrustedRoot.StartsWith("$SourcePath\", [StringComparison]::OrdinalIgnoreCase)) { throw 'Candidate and trusted checkouts must be separate, non-nested paths' }
    Assert-CheckoutPaths -Root $SourcePath -AllowInternalLinks
    Assert-CheckoutPaths -Root $TrustedRoot -AllowInternalLinks
    $gate = Get-Content -LiteralPath $GatePath -Raw | ConvertFrom-Json
    & $node --input-type=module -e 'import {pathToFileURL} from "node:url"; import fs from "node:fs"; const m=await import(pathToFileURL(process.argv[1])); m.validateGate(JSON.parse(fs.readFileSync(process.argv[2],"utf8")));' (Join-Path $PSScriptRoot 'contracts.mjs') $GatePath
    if ($LASTEXITCODE -ne 0) { throw 'Invalid gate schema' }
    $trustedHead = & git -C $TrustedRoot -c core.fsmonitor=false rev-parse HEAD
    $expectedTrustedSha = if ($gate.trustedSha -match '^[a-f0-9]{40}$') { $gate.trustedSha } else { $gate.base }
    if ($LASTEXITCODE -ne 0 -or $trustedHead -cne $expectedTrustedSha) { throw 'Trusted checkout SHA differs from admitted trusted policy SHA' }
    $dirty = & git -C $TrustedRoot -c core.fsmonitor=false status --porcelain --untracked-files=normal
    if ($LASTEXITCODE -ne 0 -or $dirty) { throw 'Trusted checkout must be clean at startup' }
    if (-not $PSScriptRoot.StartsWith("$TrustedRoot\", [StringComparison]::OrdinalIgnoreCase)) { throw 'Run this worker from trusted checkout, never candidate code' }
    $null = New-Item -ItemType Directory -Path $WorkRoot -Force
    $WorkRoot = (Resolve-Path -LiteralPath $WorkRoot).ProviderPath
    if ($WorkRoot -ieq $SourcePath -or $WorkRoot -ieq $TrustedRoot -or
        $WorkRoot.StartsWith("$SourcePath\", [StringComparison]::OrdinalIgnoreCase) -or
        $WorkRoot.StartsWith("$TrustedRoot\", [StringComparison]::OrdinalIgnoreCase)) { throw 'WorkRoot must be outside both checkouts' }
    Assert-CheckoutPaths -Root $WorkRoot
    # Trusted provisioning occurs without model/auth/CI-secret environment variables.
    & $pwsh -NoLogo -NoProfile -File (Join-Path $PSScriptRoot 'Initialize-WorkerTools.ps1') `
        -TrustedRoot $TrustedRoot -ToolsRoot $toolsRoot -DiagnosticRoot $outputRoot
    if ($LASTEXITCODE -ne 0) { throw 'Hosted tool setup failed' }
    $setup = Get-Content -LiteralPath (Join-Path $toolsRoot 'setup.json') -Raw | ConvertFrom-Json
    Copy-Item -LiteralPath (Join-Path $toolsRoot 'setup.json') -Destination (Join-Path $outputRoot 'setup.json')
    $trustedGate = Join-Path $runRoot 'gate.json'
    $gate | ConvertTo-Json -Depth 30 | Set-Content -LiteralPath $trustedGate -Encoding utf8NoBOM
    @{
        sourceRoot = $SourcePath; trustedRoot = $TrustedRoot; outputRoot = $outputRoot
        gatePath = $trustedGate; pwsh = $pwsh; copilotPath = $CopilotPath; winappPath = $setup.winappPath
        workflowId = [guid]::NewGuid().ToString()
    } | ConvertTo-Json | Set-Content -LiteralPath $configPath -Encoding utf8NoBOM
    $health = @{ action = 'health'; receiptId = [guid]::NewGuid().ToString() } | ConvertTo-Json -Compress
    $healthResult = & $pwsh -NoLogo -NoProfile -File (Join-Path $PSScriptRoot 'Invoke-LocalOperation.ps1') -ConfigPath $configPath -RequestBase64 ([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($health)))
    if ($LASTEXITCODE -ne 0) { throw 'Interactive desktop probe failed' }
    $healthResult | Set-Content -LiteralPath (Join-Path $outputRoot 'desktop-health.json') -Encoding utf8NoBOM
    if (($healthResult | ConvertFrom-Json).exitCode -ne 0) { throw 'No usable live hosted desktop/toolchain; see desktop-health.json' }
    # Keep the reviewed wrappers; project/imported code remains the actual admitted candidate.
    Copy-Item -LiteralPath (Join-Path $TrustedRoot 'tools\build\build-essentials.ps1') -Destination (Join-Path $SourcePath 'tools\build\build-essentials.ps1') -Force
    Copy-Item -LiteralPath (Join-Path $TrustedRoot 'tools\build\build-common.ps1') -Destination (Join-Path $SourcePath 'tools\build\build-common.ps1') -Force
    $start = [Diagnostics.ProcessStartInfo]::new()
    $start.FileName = $node
    $start.UseShellExecute = $false
    $start.WorkingDirectory = $TrustedRoot
    $start.ArgumentList.Add((Join-Path $PSScriptRoot 'run-agent.mjs'))
    $start.ArgumentList.Add($configPath)
    $start.Environment['COPILOT_GITHUB_TOKEN'] = $modelToken
    $agent = [Diagnostics.Process]::Start($start)
    $null = $start.Environment.Remove('COPILOT_GITHUB_TOKEN')
    $modelToken = $null
    if (-not $agent.WaitForExit(82 * 60000)) {
        & "$env:SystemRoot\System32\taskkill.exe" /PID $agent.Id /T /F | Out-Null
        throw 'Agent exceeded hosted worker budget'
    }
    if ($agent.ExitCode -ne 0) { throw 'Native agent did not produce validated passing evidence' }
    $succeeded = $true
} catch {
    @{ status = 'BLOCKED'; head = $gate.head; base = $gate.base; pr = $gate.pr; uiFingerprint = $gate.uiFingerprint; reason = "$_" } |
        ConvertTo-Json -Depth 10 | Set-Content -LiteralPath (Join-Path $outputRoot 'worker-failure.json') -Encoding utf8NoBOM
    throw
} finally {
    $modelToken = $null
    $receiptsPath = Join-Path $outputRoot 'receipts.jsonl'
    if (Test-Path -LiteralPath $receiptsPath) {
        foreach ($line in Get-Content -LiteralPath $receiptsPath) {
            try {
                $receipt = $line | ConvertFrom-Json
                if ($receipt.request.action -eq 'launch' -and $receipt.data.appPid) {
                    $process = Get-Process -Id $receipt.data.appPid -ErrorAction SilentlyContinue
                    if ($process -and $process.StartTime -ge $runStarted -and $process.Path.StartsWith("$SourcePath\", [StringComparison]::OrdinalIgnoreCase)) {
                        Stop-Process -Id $process.Id -Force -ErrorAction Stop
                    }
                }
            } catch { $cleanupErrors += "$_" }
        }
    }
    Remove-Item -LiteralPath $configPath -Force -ErrorAction SilentlyContinue
    @{
        status = $(if ($succeeded -and $cleanupErrors.Count -eq 0) { 'PASS' } else { 'BLOCKED' })
        head = $gate.head; base = $gate.base; pr = $gate.pr; uiFingerprint = $gate.uiFingerprint
        evidenceDirectory = $outputRoot; result = (Join-Path $outputRoot 'worker-result.json'); cleanupErrors = $cleanupErrors
    } | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $ResultPath -Encoding utf8NoBOM
    Write-Host "Evidence directory: $outputRoot (validated=$succeeded). Ephemeral runner teardown remains mandatory."
    if ($cleanupErrors.Count) {
        # Do not mask an original test/agent failure with a secondary cleanup exception.
        if ($succeeded) { throw 'Tracked app cleanup failed; reject run' }
        Write-Warning 'Tracked app cleanup also failed; see cleanupErrors in worker receipt'
    }
}
