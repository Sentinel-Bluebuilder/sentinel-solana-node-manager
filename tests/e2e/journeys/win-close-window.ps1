# Windows twin of x11-close-window.py: sends a top-level window what Windows itself sends it.
# Usage: win-close-window.ps1 -Title <exact title> [-How close|endsession] [-List]
#   close      = the title bar's X: WM_SYSCOMMAND SC_CLOSE (DefWindowProc turns it into WM_CLOSE, Electron's 'close').
#   endsession = a log-off or shutdown: WM_QUERYENDSESSION, then WM_ENDSESSION(TRUE, ENDSESSION_LOGOFF) if it agreed.
# Exit 0 = sent to >= 1 window, 2 = no window with that title. Hidden windows count (a window in the tray is hidden).
param(
  [Parameter(Mandatory = $true)][string]$Title,
  [ValidateSet('close', 'endsession')][string]$How = 'close',
  [switch]$List
)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class JourneyWin {
  delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern IntPtr SendMessageTimeout(IntPtr h, uint m, IntPtr w, IntPtr l, uint flags, uint ms, out IntPtr result);
  public static List<IntPtr> Find(string title, bool list) {
    var found = new List<IntPtr>();
    EnumWindows((h, l) => {
      var t = new StringBuilder(512); GetWindowText(h, t, 512);
      var c = new StringBuilder(256); GetClassName(h, c, 256);
      if (list && t.Length > 0) Console.WriteLine("0x" + h.ToString("x") + " " + c + " " + t);
      if (t.ToString() == title && c.ToString().StartsWith("Chrome_WidgetWin")) found.Add(h);
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
'@
$WM_SYSCOMMAND = 0x0112; $SC_CLOSE = 0xF060
$WM_QUERYENDSESSION = 0x0011; $WM_ENDSESSION = 0x0016; $ENDSESSION_LOGOFF = 0x80000000
$SMTO_ABORTIFHUNG = 0x0002
$wins = [JourneyWin]::Find($Title, [bool]$List)
foreach ($h in $wins) {
  if ($How -eq 'close') {
    if (-not [JourneyWin]::PostMessage($h, $WM_SYSCOMMAND, [IntPtr]$SC_CLOSE, [IntPtr]::Zero)) { throw "PostMessage failed for $h" }
  } else {
    $r = [IntPtr]::Zero
    [void][JourneyWin]::SendMessageTimeout($h, $WM_QUERYENDSESSION, [IntPtr]::Zero, [IntPtr][int64]$ENDSESSION_LOGOFF, $SMTO_ABORTIFHUNG, 5000, [ref]$r)
    Write-Output "WM_QUERYENDSESSION answered $r"
    # Like Windows: an app that answers 0 ("not yet", e.g. nodes still stopping) is not told the session ended; Windows
    # waits on its "apps are preventing shutdown" screen and goes on when the app has exited by itself.
    if ($r -ne [IntPtr]::Zero) {
      [void][JourneyWin]::SendMessageTimeout($h, $WM_ENDSESSION, [IntPtr]1, [IntPtr][int64]$ENDSESSION_LOGOFF, $SMTO_ABORTIFHUNG, 5000, [ref]$r)
    }
  }
}
Write-Output "$How sent to $($wins.Count) window(s) titled '$Title'"
if ($wins.Count -eq 0) { exit 2 }
exit 0
