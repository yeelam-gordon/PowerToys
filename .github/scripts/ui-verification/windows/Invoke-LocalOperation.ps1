# Copyright (c) Microsoft Corporation. Licensed under the MIT license.
param(
    [Parameter(Mandatory)][string]$ConfigPath,
    [Parameter(Mandatory)][string]$RequestBase64
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
. "$PSScriptRoot\ProcessEnvironment.ps1"
Remove-CandidateSecrets
$config = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
$requestJson = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($RequestBase64))
$request = $requestJson | ConvertFrom-Json
if ($request.receiptId -notmatch '^[a-f0-9-]{36}$') { throw 'Invalid receipt ID' }
$operationRoot = Join-Path $config.outputRoot $request.receiptId
$null = New-Item -ItemType Directory -Path $operationRoot
$requestPath = Join-Path $operationRoot 'request.json'
$responsePath = Join-Path $operationRoot 'response.json'
$requestJson | Set-Content -LiteralPath $requestPath -Encoding utf8NoBOM
if ($request.action -eq 'powershell') { $request.script | Set-Content -LiteralPath (Join-Path $operationRoot 'agent-script.ps1') -Encoding utf8NoBOM }
# Production always uses this fixed driver. Integration fixtures replace machine boundaries before import.
& "$PSScriptRoot\LocalDriver.ps1" -ConfigPath $ConfigPath -RequestPath $requestPath -ResponsePath $responsePath
if (-not (Test-Path -LiteralPath $responsePath)) { throw 'Operation produced no response' }
$response = Get-Content -LiteralPath $responsePath -Raw | ConvertFrom-Json
if ($response.receiptId -cne $request.receiptId) { throw 'Rejected stale response identity' }
$artifacts = @()
if ($request.action -eq 'ui' -and $request.args[0] -eq 'screenshot' -and $response.exitCode -eq 0) {
    if (-not (Test-Path -LiteralPath (Join-Path $operationRoot 'screenshot.png'))) { throw 'Screenshot missing' }
    $artifacts += @{ name = 'screenshot.png' }
}
$response | Add-Member -NotePropertyName artifacts -NotePropertyValue $artifacts
$response | ConvertTo-Json -Depth 30 -Compress
