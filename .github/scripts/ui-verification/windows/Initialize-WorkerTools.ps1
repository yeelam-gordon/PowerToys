# Copyright (c) Microsoft Corporation. Licensed under the MIT license.
param(
    [Parameter(Mandatory)][string]$TrustedRoot,
    [Parameter(Mandatory)][string]$ToolsRoot,
    [string]$DiagnosticRoot = $ToolsRoot
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
. "$PSScriptRoot\ProcessEnvironment.ps1"
. "$PSScriptRoot\WorkerPrerequisites.ps1"
Remove-CandidateSecrets
$null = New-Item -ItemType Directory -Path $ToolsRoot -Force
$null = New-Item -ItemType Directory -Path $DiagnosticRoot -Force
$report = [ordered]@{ status = 'running'; phase = 'visual-studio'; required = @(); missing = @() }
try {
$vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
$vs = & $vswhere -latest -prerelease -products '*' -property installationPath
if ($LASTEXITCODE -ne 0 -or -not $vs) { throw 'Hosted Visual Studio installation not found' }
$components = @(Get-WorkerVisualStudioComponents -TrustedRoot $TrustedRoot)
$missing = @($components | Where-Object {
    $installed = & $vswhere -latest -prerelease -products '*' -requires $_ -property installationPath
    if ($LASTEXITCODE -ne 0) { throw "VS component discovery failed: $_" }
    $installed -ine $vs
})
$report.visualStudio = $vs
$report.required = $components
$report.missing = $missing
$report | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath (Join-Path $DiagnosticRoot 'setup-attempt.json') -Encoding utf8NoBOM
Write-Host "[UI-SETUP] Missing x64 build components: $($missing -join ', ')"
if ($missing.Count) {
    $installer = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vs_installer.exe"
    $signature = Get-AuthenticodeSignature -LiteralPath $installer
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch 'CN=Microsoft Corporation(,|$)') { throw 'VS installer is not valid Microsoft-signed code' }
    $arguments = @('modify', '--installPath', "`"$vs`"", '--quiet', '--norestart')
    foreach ($component in $missing) { $arguments += @('--add', $component) }
    $process = Start-Process -FilePath $installer -ArgumentList $arguments -PassThru `
        -RedirectStandardOutput (Join-Path $DiagnosticRoot 'vs-setup.stdout.log') `
        -RedirectStandardError (Join-Path $DiagnosticRoot 'vs-setup.stderr.log')
    if (-not $process.WaitForExit(20 * 60000)) {
        & "$env:SystemRoot\System32\taskkill.exe" /PID $process.Id /T /F | Out-Null
        throw 'VS component provisioning exceeded 20 minutes'
    }
    if ($process.ExitCode -in @(3010, 1641)) { throw 'VS component setup requires reboot; this hosted run is BLOCKED' }
    if ($process.ExitCode -ne 0) { throw "VS component setup failed: $($process.ExitCode)" }
}
$ready = & $vswhere -latest -prerelease -products '*' -requires $components -property installationPath
if ($LASTEXITCODE -ne 0 -or $ready -ine $vs) { throw 'Required x64 build components remain missing' }
$report.phase = 'media-foundation'
$mediaLibraries = @('mfplat.dll', 'mfreadwrite.dll')
if (@($mediaLibraries | Where-Object { -not (Test-Path -LiteralPath (Join-Path "$env:SystemRoot\System32" $_)) }).Count) {
    Import-Module ServerManager -ErrorAction Stop
    $feature = Install-WindowsFeature -Name Server-Media-Foundation -ErrorAction Stop
    if (-not $feature.Success -or $feature.RestartNeeded -eq 'Yes') { throw 'Media Foundation setup failed or requires reboot; recording is BLOCKED' }
}
foreach ($library in $mediaLibraries) {
    if (-not (Test-Path -LiteralPath (Join-Path "$env:SystemRoot\System32" $library))) { throw "Required native recording runtime missing: $library" }
}
$report.phase = 'winappcli'
. (Join-Path $TrustedRoot '.pipelines\WinAppCli.Common.ps1')
$release = Save-WinAppCliRelease -Platform x64 -Destination (Join-Path $ToolsRoot 'winapp') -WorkRoot $ToolsRoot
@{
    visualStudio = $ready; components = $components; winapp = $release; mediaFoundation = $mediaLibraries
    winappPath = (Join-Path $ToolsRoot 'winapp\winapp.exe')
} | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath (Join-Path $ToolsRoot 'setup.json') -Encoding utf8NoBOM
$report.status = 'PASS'
} catch {
    $report.status = 'BLOCKED'
    $report.reason = "$_"
    throw
} finally {
    $report | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath (Join-Path $DiagnosticRoot 'setup-attempt.json') -Encoding utf8NoBOM
}
