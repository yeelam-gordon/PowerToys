# Copyright (c) Microsoft Corporation. Licensed under the MIT license.
function Get-WorkerVisualStudioComponents {
    param([Parameter(Mandatory)][string]$TrustedRoot)
    [xml]$props = Get-Content -LiteralPath (Join-Path $TrustedRoot 'Cpp.Build.props') -Raw
    $sdk = $props.SelectSingleNode('//*[local-name()="PropertyGroup" and @Label="Globals"]/*[local-name()="WindowsTargetPlatformVersion"]').InnerText
    if ($sdk -notmatch '^10\.0\.(\d+)\.0$') { throw "Unsupported trusted Windows SDK: $sdk" }
    @(
        'Microsoft.Component.MSBuild'
        'Microsoft.VisualStudio.Component.VC.Tools.x86.x64'
        'Microsoft.VisualStudio.Component.VC.ATL'
        "Microsoft.VisualStudio.Component.Windows11SDK.$($Matches[1])"
        'Microsoft.VisualStudio.Workload.ManagedDesktop'
        'Microsoft.VisualStudio.Component.WindowsAppSdkSupport.CSharp'
    )
}
