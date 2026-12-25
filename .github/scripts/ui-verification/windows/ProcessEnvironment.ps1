# Copyright (c) Microsoft Corporation. Licensed under the MIT license.
function Remove-CandidateSecrets {
    # Environment minimization only: same-user processes/profile/files are NOT isolated.
    $allow = Get-Content -LiteralPath (Join-Path $PSScriptRoot 'process-environment.json') -Raw | ConvertFrom-Json
    foreach ($entry in Get-ChildItem Env:) {
        if ($entry.Name -notin $allow) { [Environment]::SetEnvironmentVariable($entry.Name, $null, 'Process') }
    }
}
