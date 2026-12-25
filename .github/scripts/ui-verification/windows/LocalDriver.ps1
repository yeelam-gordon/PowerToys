# Copyright (c) Microsoft Corporation. Licensed under the MIT license.
param(
    [Parameter(Mandatory)][string]$ConfigPath,
    [Parameter(Mandatory)][string]$RequestPath,
    [Parameter(Mandatory)][string]$ResponsePath
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
. "$PSScriptRoot\ProcessEnvironment.ps1"
Remove-CandidateSecrets
$config = Get-Content -LiteralPath $ConfigPath -Raw | ConvertFrom-Json
$source = $config.sourceRoot
$trusted = $config.trustedRoot
$env:WINAPP_CLI_PATH = $config.winappPath
$env:WINAPP_UI_WORKFLOW_ID = $config.workflowId
$env:PATH = "$(Split-Path $config.winappPath);$env:PATH"
$request = Get-Content -LiteralPath $RequestPath -Raw | ConvertFrom-Json
$response = @{ receiptId = $request.receiptId; exitCode = 0; output = ''; data = @{}; screenshots = @() }
$responseRoot = Split-Path -Parent $ResponsePath
$log = Join-Path $responseRoot 'operation.log'
Remove-Item -LiteralPath $log -Force -ErrorAction SilentlyContinue
$collectionErrors = @()

function Resolve-SourceFile([string]$Relative) {
    $full = [IO.Path]::GetFullPath((Join-Path $source $Relative))
    if (-not $full.StartsWith("$source\", [StringComparison]::OrdinalIgnoreCase)) { throw 'Path outside candidate source' }
    return $full
}
function Invoke-Logged([string]$File, [string[]]$Arguments) {
    Remove-CandidateSecrets
    $stdout = Join-Path $responseRoot 'stdout.log'
    $stderr = Join-Path $responseRoot 'stderr.log'
    $commandPath = Join-Path $responseRoot 'command.json'
    $command = [ordered]@{
        receiptId = $request.receiptId; action = $request.action; executable = $File
        arguments = $Arguments; startedAt = [DateTime]::UtcNow.ToString('o')
        endedAt = $null; durationMs = $null; exitCode = $null; state = 'running'
    }
    # Persist before launching: hard transport/job termination can skip PowerShell finally.
    $command | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $commandPath -Encoding utf8NoBOM
    $clock = [Diagnostics.Stopwatch]::StartNew()
    try {
        $PSNativeCommandUseErrorActionPreference = $false
        $global:LASTEXITCODE = $null
        $commandInfo = Get-Command -Name $File -ErrorAction Stop
        if ($commandInfo.CommandType -eq 'Application') {
            # PowerShell's native stderr redirection buffers lines until process exit.
            # Copy raw streams directly to unbuffered files so a killed/hung CLI retains
            # bytes already emitted. Drain BOTH streams concurrently (no pipe deadlock).
            $start = [Diagnostics.ProcessStartInfo]::new()
            $start.FileName = $commandInfo.Source
            $start.WorkingDirectory = $source
            $start.UseShellExecute = $false
            $start.RedirectStandardOutput = $true
            $start.RedirectStandardError = $true
            $start.RedirectStandardInput = $true
            foreach ($argument in $Arguments) { $start.ArgumentList.Add($argument) }
            $outFile = [IO.FileStream]::new($stdout, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::ReadWrite, 1)
            $errFile = [IO.FileStream]::new($stderr, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::ReadWrite, 1)
            try {
                $native = [Diagnostics.Process]::Start($start)
                $native.StandardInput.Close()
                $outTask = $native.StandardOutput.BaseStream.CopyToAsync($outFile)
                $errTask = $native.StandardError.BaseStream.CopyToAsync($errFile)
                $native.WaitForExit()
                $command.exitCode = $native.ExitCode
                $null = $outTask.GetAwaiter().GetResult()
                $null = $errTask.GetAwaiter().GetResult()
            } finally {
                $outFile.Dispose()
                $errFile.Dispose()
                if ($native) { $native.Dispose() }
            }
        } else {
            & $File @Arguments 1> $stdout 2> $stderr
            $command.exitCode = $LASTEXITCODE
        }
        $command.state = 'completed'
    } finally {
        $command.endedAt = [DateTime]::UtcNow.ToString('o')
        $command.durationMs = $clock.ElapsedMilliseconds
        if ($command.state -eq 'running') { $command.state = 'interrupted' }
        $response.command = $command
        try {
            $command | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $commandPath -Encoding utf8NoBOM
        } catch { $script:collectionErrors += "Command diagnostic collection: $_" }
        $response.output = ((Get-Content -LiteralPath $stdout -Raw -ErrorAction SilentlyContinue),
            (Get-Content -LiteralPath $stderr -Raw -ErrorAction SilentlyContinue)) -join "`n"
    }
    if ($command.exitCode -ne 0) { throw "Command exited $($command.exitCode).`n$($response.output)" }
}
try {
    Set-Location $source
    switch ($request.action) {
        'health' {
            $sessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId
            if ($sessionId -eq 0) { throw 'Session 0 cannot verify live UI' }
            Add-Type 'using System; using System.Runtime.InteropServices; public class PTDesktop { [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll",SetLastError=true)] public static extern IntPtr OpenInputDesktop(uint f,bool i,uint a); [DllImport("user32.dll")] public static extern bool CloseDesktop(IntPtr h); }'
            $desktop = [PTDesktop]::OpenInputDesktop(0, $false, 0x0100)
            if ($desktop -eq [IntPtr]::Zero) { throw 'No accessible interactive input desktop' }
            $null = [PTDesktop]::CloseDesktop($desktop)
            if ([PTDesktop]::GetForegroundWindow() -eq [IntPtr]::Zero) { throw 'No foreground window; hosted desktop is not ready/unlocked' }
            if (-not (Get-Process explorer -ErrorAction SilentlyContinue | Where-Object SessionId -EQ $sessionId)) { throw 'Explorer is not in the worker interactive session' }
            $sdk = (Get-Content -LiteralPath (Join-Path $source 'global.json') -Raw | ConvertFrom-Json).sdk.version
            $actual = & dotnet.exe --version
            if ($LASTEXITCODE -ne 0 -or $actual -cne $sdk) { throw "Exact candidate global.json SDK missing: $sdk" }
            $nodeVersion = & node.exe --version
            if ($LASTEXITCODE -ne 0 -or [int]($nodeVersion -replace '^v(\d+).*', '$1') -lt 20) { throw 'Node.js 20+ missing' }
            $response.data = @{ sessionId = $sessionId; desktop = $true; sdk = $sdk; sourceRoot = $source }
        }
        'read_source' { $response.output = [IO.File]::ReadAllText((Resolve-SourceFile $request.path)) }
        'essentials' {
            Invoke-Logged $config.pwsh @('-NoLogo', '-NoProfile', '-File', "$source\tools\build\build-essentials.ps1", '-Platform', 'x64', '-Configuration', 'Debug')
            $response.data = @{ sourceRoot = $source; configuration = 'Debug'; platform = 'x64' }
        }
        'build' {
            $metadataPath = Join-Path $responseRoot 'build-output.json'
            Remove-Item -LiteralPath $metadataPath -Force -ErrorAction SilentlyContinue
            Invoke-Logged $config.pwsh @('-NoLogo', '-NoProfile', '-File', "$PSScriptRoot\Build-ScopedProject.ps1",
                '-Project', $request.project, '-SourceRoot', $source, '-TrustedRoot', $trusted, '-OutputPath', $metadataPath)
            $built = Get-Content -LiteralPath $metadataPath -Raw | ConvertFrom-Json
            $response.data = @{ sourceRoot = $source; project = $request.project; projectTargetPath = $built.projectTargetPath }
        }
        'test' {
            $assembly = Resolve-SourceFile $request.assembly
            $trx = Join-Path $responseRoot 'tests.trx'
            Remove-Item -LiteralPath $trx -Force -ErrorAction SilentlyContinue
            if ($request.project -like '*.csproj') {
                Invoke-Logged $assembly @('--report-trx', '--report-trx-filename', 'tests.trx', '--results-directory', $responseRoot, '--timeout', '8m')
            } else {
                $vswhere = "${env:ProgramFiles(x86)}\Microsoft Visual Studio\Installer\vswhere.exe"
                $vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
                Invoke-Logged "$vs\Common7\IDE\Extensions\TestPlatform\vstest.console.exe" @($assembly, '/Platform:x64', '/Logger:trx;LogFileName=tests.trx', "/ResultsDirectory:$responseRoot")
            }
            [xml]$result = Get-Content -LiteralPath $trx -Raw
            $counters = $result.TestRun.ResultSummary.Counters
            if (-not $counters -or [int]$counters.total -lt 1 -or [int]$counters.passed -ne [int]$counters.total) { throw 'Tests failed, skipped, or none discovered' }
            $response.data = @{ assembly = $assembly; project = $request.project; passedTests = [int]$counters.passed; failedTests = [int]$counters.failed; skippedTests = [int]$counters.total - [int]$counters.executed }
        }
        'launch' {
            $executable = Resolve-SourceFile $request.executable
            Remove-CandidateSecrets
            $process = Start-Process -FilePath $executable -WorkingDirectory (Split-Path $executable) -PassThru
            $ready = $false
            for ($attempt = 0; $attempt -lt 30; $attempt++) {
                Start-Sleep -Seconds 1
                $process.Refresh()
                if ($process.HasExited) { throw "Launched PID $($process.Id) exited before readiness" }
                if ($process.MainWindowHandle -ne 0 -and $process.Responding) { $ready = $true; break }
            }
            if (-not $ready -or $process.Path -ine $executable) { throw 'No responsive exact-path process within 30 seconds; delegated-process apps need an adapter' }
            if ($process.SessionId -ne [Diagnostics.Process]::GetCurrentProcess().SessionId) { throw 'App is outside worker interactive session' }
            $response.data = @{ appPid = $process.Id; executable = $process.Path; ready = $true; hwnd = $process.MainWindowHandle.ToInt64(); sessionId = $process.SessionId }
        }
        'ui' {
            $arguments = @('ui') + @($request.args)
            # v0.7.1 logs to Console.Out/Error (no native file sink). Debug diagnostics use
            # the real global --verbose flag; JSON/quiet are mutually exclusive with it.
            if (-not (@($request.args) -match '^(--json|--quiet|-q|--verbose|-v)(=|$)')) { $arguments += '--verbose' }
            if ($request.args[0] -eq 'screenshot') {
                $image = Join-Path $responseRoot 'screenshot.png'
                Remove-Item -LiteralPath $image -Force -ErrorAction SilentlyContinue
                $arguments += @('-o', $image)
                $response.screenshots = @($image)
            }
            Invoke-Logged $config.winappPath $arguments
            foreach ($image in $response.screenshots) {
                if (-not (Test-Path -LiteralPath $image -PathType Leaf)) { throw 'winapp did not produce screenshot' }
            }
        }
        'powershell' {
            Invoke-Logged $config.pwsh @('-NoLogo', '-NoProfile', '-File', (Join-Path (Split-Path $RequestPath) 'agent-script.ps1'))
        }
        default { throw 'Unknown local operation' }
    }
} catch {
    $response.exitCode = 1
    $response.output = "$_`n$($response.output)"
} finally {
    if ($request.action -in @('build', 'essentials')) {
        $projects = if ($request.action -eq 'build') {
            @([IO.Path]::GetFileNameWithoutExtension($request.project))
        } else { @('runner', 'PowerToys.Settings', 'PowerToys') }
        $index = 0
        foreach ($projectName in $projects) {
            try {
                $buildLog = Join-Path $source "artifacts\logs\$projectName\build.Debug.x64.errors.log"
                if (Test-Path -LiteralPath $buildLog -PathType Leaf) {
                    Copy-Item -LiteralPath $buildLog -Destination (Join-Path $responseRoot "build-errors.$index.log") -Force
                }
            } catch { $collectionErrors += "Build error log collection: $_" }
            $index++
        }
    }
    $response.collectionErrors = $collectionErrors
    if ($collectionErrors.Count -and $response.exitCode -eq 0) { $response.exitCode = 1 }
    $response.output = [string]$response.output
    if ($response.output.Length -gt 64000) { $response.output = $response.output.Substring($response.output.Length - 64000) }
    $response | ConvertTo-Json -Depth 20 -Compress | Set-Content -LiteralPath $ResponsePath -Encoding utf8NoBOM
}
