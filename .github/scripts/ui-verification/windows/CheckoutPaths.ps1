# Copyright (c) Microsoft Corporation. Licensed under the MIT license.
function Assert-CheckoutPaths {
    param([Parameter(Mandatory)][string]$Root, [switch]$AllowInternalLinks)
    $item = Get-Item -LiteralPath $Root -Force -ErrorAction Stop
    if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Reparse root: $Root" }
    $boundary = $item.FullName.TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
    foreach ($link in Get-ChildItem -LiteralPath $Root -Force -Recurse -Attributes ReparsePoint -ErrorAction Stop) {
        if (-not $AllowInternalLinks) { throw "Reparse point: $($link.FullName)" }
        $target = $link.ResolveLinkTarget($true)
        if (-not $target -or -not $target.FullName.StartsWith($boundary, [StringComparison]::OrdinalIgnoreCase)) {
            throw "Link escapes checkout: $($link.FullName)"
        }
    }
}
