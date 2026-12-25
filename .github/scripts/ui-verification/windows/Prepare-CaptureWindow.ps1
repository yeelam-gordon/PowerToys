# Copyright (c) Microsoft Corporation. Licensed under the MIT license.
param(
    [Parameter(Mandatory)][ValidateRange(1, 2147483647)][int]$AppPid
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

# No title/name matching, keystrokes, global shortcuts, or fallback to another process.
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class PTCaptureWindow {
    [StructLayout(LayoutKind.Sequential)]
    public struct RECT { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")] public static extern bool ShowWindowAsync(IntPtr hwnd, int command);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hwnd, out RECT rect);
    [DllImport("user32.dll")] public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
}
'@

$process = [Diagnostics.Process]::GetProcessById($AppPid)
$birth = $process.StartTime.ToUniversalTime().Ticks
$clock = [Diagnostics.Stopwatch]::StartNew()
$hwnd = [IntPtr]::Zero
$previousDpi = [PTCaptureWindow]::SetThreadDpiAwarenessContext([IntPtr]::new(-4))
try {
    # MainWindowHandle is PID-specific. Making it foreground lets winapp's -a PID
    # resolver prefer this window when that PID has multiple top-level windows.
    while ($clock.ElapsedMilliseconds -lt 10000) {
        $process.Refresh()
        if ($process.HasExited) { throw 'Launched PID exited while preparing capture' }
        if ($process.StartTime.ToUniversalTime().Ticks -ne $birth) { throw 'Launched PID identity changed' }
        $hwnd = $process.MainWindowHandle
        if ($hwnd -ne [IntPtr]::Zero -and [PTCaptureWindow]::IsWindowVisible($hwnd)) { break }
        Start-Sleep -Milliseconds 100
    }
    if ($hwnd -eq [IntPtr]::Zero) { throw 'Launched PID has no main window within 10 seconds' }

    function Assert-ExactWindow {
        $process.Refresh()
        [uint32]$owner = 0
        $null = [PTCaptureWindow]::GetWindowThreadProcessId($hwnd, [ref]$owner)
        if ($process.HasExited -or $process.StartTime.ToUniversalTime().Ticks -ne $birth -or
            -not [PTCaptureWindow]::IsWindow($hwnd) -or $owner -ne $AppPid -or
            $process.MainWindowHandle -ne $hwnd) { throw 'Launched PID/window changed during capture preparation' }
    }

    Assert-ExactWindow
    $null = [PTCaptureWindow]::ShowWindowAsync($hwnd, 3) # SW_MAXIMIZE, targeted HWND only.
    $null = [PTCaptureWindow]::SetForegroundWindow($hwnd)
    $clock.Restart()
    $previous = $null
    while ($clock.ElapsedMilliseconds -lt 10000) {
        Assert-ExactWindow
        $rect = [PTCaptureWindow+RECT]::new()
        $valid = [PTCaptureWindow]::GetWindowRect($hwnd, [ref]$rect)
        $bounds = @{
            x = $rect.Left; y = $rect.Top
            width = $rect.Right - $rect.Left; height = $rect.Bottom - $rect.Top
        }
        $signature = "$($rect.Left),$($rect.Top),$($rect.Right),$($rect.Bottom)"
        if ($valid -and $bounds.width -gt 0 -and $bounds.height -gt 0 -and
            [PTCaptureWindow]::IsZoomed($hwnd) -and [PTCaptureWindow]::IsWindowVisible($hwnd) -and
            [PTCaptureWindow]::GetForegroundWindow() -eq $hwnd) {
            # Revalidate after layout/activation settles: two matching physical-pixel samples.
            if ($previous -eq $signature) {
                Assert-ExactWindow
                @{ appPid = $AppPid; hwnd = $hwnd.ToInt64().ToString(); bounds = $bounds } |
                    ConvertTo-Json -Compress -Depth 4
                return
            }
            $previous = $signature
        } else { $previous = $null }
        Start-Sleep -Milliseconds 200
    }
    throw 'Exact launched window did not settle maximized and foreground within 10 seconds'
} finally {
    if ($previousDpi -ne [IntPtr]::Zero) { $null = [PTCaptureWindow]::SetThreadDpiAwarenessContext($previousDpi) }
    $process.Dispose()
}
