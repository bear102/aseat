# Creates "ASEAT" (Another Shitty Electron Agent Terminal) shortcuts in the Start Menu (so Windows search finds it) and on the Desktop.
# Run again any time; it overwrites the shortcuts. Usage: npm run shortcuts
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$electron = Join-Path $root 'node_modules\electron\dist\electron.exe'
if (-not (Test-Path $electron)) { throw "Electron not found at $electron. Run npm install first." }
$icon = Join-Path $root 'assets\icon.ico'
if (-not (Test-Path $icon)) { $icon = $electron }

$dirs = @([Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('Desktop'))
$targets = $dirs | ForEach-Object { Join-Path $_ 'ASEAT.lnk' }
# Remove shortcuts left from the old name.
foreach ($d in $dirs) { $old = Join-Path $d 'Agent Terminal.lnk'; if (Test-Path $old) { Remove-Item $old; Write-Output "removed $old" } }
# The shortcut carries the app's AppUserModelID (set in src/main.js), so the taskbar shows this
# shortcut's icon for the running window instead of electron.exe's.
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class Aumid {
  [ComImport, Guid("00021401-0000-0000-C000-000000000046")] class CShellLink {}
  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("0000010b-0000-0000-C000-000000000046")]
  interface IPersistFile { void GetClassID(out Guid c); [PreserveSig] int IsDirty();
    void Load([MarshalAs(UnmanagedType.LPWStr)] string f, uint mode); void Save([MarshalAs(UnmanagedType.LPWStr)] string f, bool remember);
    void SaveCompleted([MarshalAs(UnmanagedType.LPWStr)] string f); void GetCurFile([MarshalAs(UnmanagedType.LPWStr)] out string f); }
  [StructLayout(LayoutKind.Sequential, Pack = 4)] public struct PropertyKey { public Guid fmtid; public uint pid; }
  [StructLayout(LayoutKind.Sequential)] public struct PropVariant { public ushort vt; ushort r1, r2, r3; public IntPtr p; IntPtr p2; }
  [ComImport, InterfaceType(ComInterfaceType.InterfaceIsIUnknown), Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99")]
  interface IPropertyStore { void GetCount(out uint n); void GetAt(uint i, out PropertyKey k); void GetValue(ref PropertyKey k, out PropVariant v);
    void SetValue(ref PropertyKey k, ref PropVariant v); void Commit(); }
  public static void Set(string lnk, string id) {
    var link = new CShellLink();
    ((IPersistFile)link).Load(lnk, 2);
    var key = new PropertyKey { fmtid = new Guid("9F4C2855-9F79-4B39-A8D0-E1D42DE1D5F3"), pid = 5 };
    var v = new PropVariant { vt = 31, p = Marshal.StringToCoTaskMemUni(id) };
    try { var ps = (IPropertyStore)link; ps.SetValue(ref key, ref v); ps.Commit(); ((IPersistFile)link).Save(lnk, true); }
    finally { Marshal.FreeCoTaskMem(v.p); Marshal.ReleaseComObject(link); }
  }
}
'@
$shell = New-Object -ComObject WScript.Shell
foreach ($lnk in $targets) {
  $s = $shell.CreateShortcut($lnk)
  $s.TargetPath = $electron
  $s.Arguments = '"' + $root + '"'
  $s.WorkingDirectory = $root
  $s.IconLocation = "$icon,0"
  $s.Description = 'Another Shitty Electron Agent Terminal: Claude Code and Codex sessions'
  $s.Save()
  [Aumid]::Set($lnk, 'ASEAT')
  Write-Output "created $lnk"
}
