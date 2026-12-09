param([long]$Hwnd = 0)
$ErrorActionPreference = 'SilentlyContinue'

Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class FgWin {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll", EntryPoint="GetWindowLongPtrW")] public static extern IntPtr GetWindowLongPtr(IntPtr hWnd, int nIndex);
  [DllImport("user32.dll", EntryPoint="SetWindowLongPtrW")] public static extern IntPtr SetWindowLongPtr(IntPtr hWnd, int nIndex, IntPtr dwNewLong);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);

  public static void StripCaption(long rawHwnd) {
    if (rawHwnd == 0) return;
    IntPtr h = new IntPtr(rawHwnd);
    long style = GetWindowLongPtr(h, -16).ToInt64();
    // Remove WS_CAPTION (0x00C00000), WS_THICKFRAME (0x00040000), WS_BORDER (0x00800000), WS_DLGFRAME (0x00400000)
    style &= ~(0x00C00000L | 0x00040000L | 0x00800000L | 0x00400000L);
    SetWindowLongPtr(h, -16, new IntPtr(style));
    // SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED
    SetWindowPos(h, IntPtr.Zero, 0, 0, 0, 0, 0x0002 | 0x0001 | 0x0004 | 0x0010 | 0x0020);
  }
}
"@

if ($Hwnd -ne 0) {
  try { [FgWin]::StripCaption($Hwnd) } catch {}
}

$smtcReady = $false
$mgr = $null
try {
  Add-Type -AssemblyName System.Runtime.WindowsRuntime | Out-Null
  $null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime]
  $null = [Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties, Windows.Media.Control, ContentType=WindowsRuntime]
  $asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
  })[0]
  function Await-WinRT($WinRtTask, $ResultType) {
    $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
    $netTask = $asTask.Invoke($null, @($WinRtTask))
    $netTask.Wait(1200) | Out-Null
    return $netTask.Result
  }
  $mgr = Await-WinRT ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
  $smtcReady = ($null -ne $mgr)
} catch {
  $smtcReady = $false
}

$lastPid = [uint32]0
$lastAppName = ""
$lastPayload = ""

while ($true) {
  $appName = $lastAppName
  $playing = $false
  $track = ""

  try {
    $h = [FgWin]::GetForegroundWindow()
    [uint32]$p = 0
    [void][FgWin]::GetWindowThreadProcessId($h, [ref]$p)
    if ($p -ne $lastPid) {
      $lastPid = $p
      $appName = ""
      if ($p -gt 0) {
        $proc = Get-Process -Id $p -ErrorAction SilentlyContinue
        if ($proc) { $appName = $proc.ProcessName.ToLower() }
      }
      $lastAppName = $appName
    }
  } catch {}

  if ($smtcReady -and $mgr) {
    try {
      $sessions = $mgr.GetSessions()
      foreach ($session in $sessions) {
        $info = $session.GetPlaybackInfo()
        if ($info -and $info.PlaybackStatus.ToString() -eq 'Playing') {
          $playing = $true
          try {
            $props = Await-WinRT ($session.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
            if ($props -and $props.Title) {
              $track = $props.Title
              if ($props.Artist) { $track = "$($props.Title) - $($props.Artist)" }
            }
          } catch {}
          break
        }
      }
    } catch {
      # Se o SessionManager invalidou, recria na próxima iteração
      try {
        $mgr = Await-WinRT ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
      } catch {}
    }
  }

  $payload = @{ app = $appName; music = $playing; track = $track } | ConvertTo-Json -Compress
  if ($payload -ne $lastPayload) {
    $lastPayload = $payload
    [Console]::WriteLine($payload)
    [Console]::Out.Flush()
  }

  Start-Sleep -Milliseconds 2500
}
