# Copyright (c) Microsoft Corporation. Licensed under the MIT license.
# Test only: replace all candidate/OS process launches before importing actual transport/driver.
param([string]$ConfigPath, [string]$RequestBase64, [string]$FixtureRoot, [string]$Mode = 'pass')
$ErrorActionPreference = 'Stop'
$parent = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..\..\..'))
if ((Split-Path -Parent $FixtureRoot) -ne $parent -or (Split-Path -Leaf $FixtureRoot) -notlike '.windows-integration-*') { throw 'Fixture must use dedicated repository-local directory' }
if ($Mode -notin @('pass', 'build-failed', 'stale-response', 'stale-trx', 'ui-failed')) { throw 'Unknown fixture mode' }
$fixtureConfig = Microsoft.PowerShell.Management\Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
$fixtureRequest = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($RequestBase64)) | ConvertFrom-Json
if ($fixtureRequest.action -notin @('essentials', 'build', 'test', 'launch', 'ui', 'read_source', 'powershell')) { throw 'Operation not mocked' }
$operationRoot = Join-Path $fixtureConfig.outputRoot $fixtureRequest.receiptId
$env:COPILOT_GITHUB_TOKEN = 'fixture-token-must-not-leak'
$env:ACTIONS_RUNTIME_TOKEN = 'fixture-actions-token-must-not-leak'
function Assert-CleanEnvironment {
    if ($env:COPILOT_GITHUB_TOKEN -or $env:ACTIONS_RUNTIME_TOKEN) { throw 'Candidate child inherited auth token' }
}
function Start-Sleep { param($Milliseconds, $Seconds) }
function Start-Process {
    param($FilePath, $WorkingDirectory, [switch]$PassThru)
    Assert-CleanEnvironment
    if ($FilePath -ne (Join-Path $fixtureConfig.sourceRoot 'x64\Debug\App.exe')) { throw 'Unexpected real process launch' }
    $process = [pscustomobject]@{ Id = 4123; HasExited = $false; MainWindowHandle = [IntPtr]42;
        Responding = $true; Path = $FilePath; SessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId }
    $process | Add-Member -MemberType ScriptMethod -Name Refresh -Value {}
    return $process
}
function Invoke-FixturePowerShell {
    Assert-CleanEnvironment
    $global:LASTEXITCODE = 0
    if ($args -contains '-Platform') {
        if (($args -join '|') -notlike '*build-essentials.ps1|-Platform|x64|-Configuration|Debug') { throw 'Wrong essentials argv' }
        'essentials mocked'
    } elseif ($args -contains '-Project') {
        $project = $args[($args.IndexOf('-Project') + 1)]
        $output = $args[($args.IndexOf('-OutputPath') + 1)]
        $name = if ($project -like '*Tests*') { 'Tests' } else { 'App' }
        @{ projectTargetPath = (Join-Path $fixtureConfig.sourceRoot "x64\Debug\$name.dll") } | ConvertTo-Json |
            Microsoft.PowerShell.Management\Set-Content -LiteralPath $output -Encoding utf8NoBOM
        if ($Mode -eq 'build-failed') { $global:LASTEXITCODE = 7 }
        'build mocked'
    } elseif ($args -contains (Join-Path $operationRoot 'agent-script.ps1')) {
        'SOURCE-OUTPUT-SENTINEL'
    } else { throw 'Unexpected PowerShell process' }
}
function global:Invoke-FixtureTests {
    Assert-CleanEnvironment
    $global:LASTEXITCODE = 0
    if (($args -join '|') -ne "--report-trx|--report-trx-filename|tests.trx|--results-directory|$operationRoot|--timeout|8m") { throw 'Wrong MTP argv' }
    if (Test-Path -LiteralPath (Join-Path $operationRoot 'tests.trx')) { throw 'Stale TRX not removed' }
    if ($Mode -ne 'stale-trx') {
        '<TestRun><ResultSummary><Counters total="2" passed="2" failed="0" executed="2" /></ResultSummary></TestRun>' |
            Microsoft.PowerShell.Management\Set-Content -LiteralPath (Join-Path $operationRoot 'tests.trx')
    }
    'tests mocked'
}
function New-Item {
    param($ItemType, $Path)
    $created = Microsoft.PowerShell.Management\New-Item -ItemType $ItemType -Path $Path
    if ($Mode -eq 'stale-trx' -and $fixtureRequest.action -eq 'test') {
        '<TestRun><ResultSummary><Counters total="9" passed="9" failed="0" executed="9" /></ResultSummary></TestRun>' |
            Microsoft.PowerShell.Management\Set-Content -LiteralPath (Join-Path $Path 'tests.trx')
    }
    return $created
}
function Get-Content {
    param($LiteralPath, [switch]$Raw, $ErrorAction)
    $text = Microsoft.PowerShell.Management\Get-Content -LiteralPath $LiteralPath -Raw:$Raw -ErrorAction Stop
    if ($Mode -eq 'stale-response' -and $LiteralPath -like '*response.json') {
        $stale = $text | ConvertFrom-Json
        $stale.receiptId = '00000000-0000-0000-0000-000000000000'
        return ($stale | ConvertTo-Json -Depth 20)
    }
    return $text
}
Set-Alias -Name (Join-Path $fixtureConfig.sourceRoot 'x64\Debug\Tests.exe') -Value Invoke-FixtureTests
. "$PSScriptRoot\Invoke-LocalOperation.ps1" -ConfigPath $ConfigPath -RequestBase64 $RequestBase64
