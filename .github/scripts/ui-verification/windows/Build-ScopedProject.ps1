# Copyright (c) Microsoft Corporation. Licensed under the MIT license.
param(
    [Parameter(Mandatory)][string]$Project,
    [Parameter(Mandatory)][string]$SourceRoot,
    [Parameter(Mandatory)][string]$TrustedRoot,
    [Parameter(Mandatory)][string]$OutputPath
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\ProcessEnvironment.ps1"
Remove-CandidateSecrets
$source = $SourceRoot
Set-Location $source
. (Join-Path $TrustedRoot 'tools\build\build-common.ps1')
$script:RepoRoot = $source
if (-not (Ensure-VsDevEnvironment)) { exit 1 }
RunMSBuild (Join-Path $source $Project) "/m /restore /p:SolutionDir=$source\" 'x64' 'Debug'
$targetPath = & msbuild.exe (Join-Path $source $Project) /nologo /getProperty:TargetPath /p:Platform=x64 /p:Configuration=Debug "/p:SolutionDir=$source\"
if ($LASTEXITCODE -ne 0) { exit 1 }
$targetPath = ([string]($targetPath -join "`n")).Trim()
if (-not [IO.Path]::IsPathRooted($targetPath) -or -not (Test-Path -LiteralPath $targetPath -PathType Leaf)) {
    throw 'Build did not resolve an existing individual project TargetPath'
}
@{ projectTargetPath = [IO.Path]::GetFullPath($targetPath) } | ConvertTo-Json |
    Set-Content -LiteralPath $OutputPath -Encoding utf8NoBOM
