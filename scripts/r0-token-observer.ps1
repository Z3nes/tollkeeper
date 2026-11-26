# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Zekeriye Enes Akçimen

param([Parameter(Mandatory=$true)][string]$Ids, [Parameter(Mandatory=$true)][string]$ExpectedImage)
$ErrorActionPreference = 'Stop'
if ($Ids -notmatch '^\d+(,\d+){0,2}$') { exit 2 }
# Host only: read process identity and kernel token flags; no process mutation or environment dump.
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public static class R0TokenObserver {
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint id);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool QueryFullProcessImageName(IntPtr process, uint flags, StringBuilder name, ref uint size);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool GetTokenInformation(IntPtr token, int infoClass, out uint value, uint size, out uint length);
  public class Observation {
    public uint pid; public bool running; public bool queryOk; public bool imageMatches;
    public bool isAppContainer; public bool isSandboxed; public bool isAppSilo;
    public long created; public int error;
  }
  public static Observation Read(uint id, string expected) {
    var r=new Observation(); r.pid=id;
    var p=OpenProcess(0x1000, false, id); // PROCESS_QUERY_LIMITED_INFORMATION
    if(p==IntPtr.Zero){r.error=Marshal.GetLastWin32Error(); return r;}
    r.running=true; IntPtr t=IntPtr.Zero;
    try {
      var name=new StringBuilder(32768); uint size=32768;
      if(!QueryFullProcessImageName(p,0,name,ref size)){r.error=Marshal.GetLastWin32Error();return r;}
      r.imageMatches=String.Equals(name.ToString(),expected,StringComparison.OrdinalIgnoreCase);
      long exited,kernel,user;
      if(!GetProcessTimes(p,out r.created,out exited,out kernel,out user)){r.error=Marshal.GetLastWin32Error();return r;}
      if(exited!=0){r.running=false;return r;}
      if(!OpenProcessToken(p,8,out t)){r.error=Marshal.GetLastWin32Error();return r;}
      uint container,sandboxed,silo,length;
      // TOKEN_INFORMATION_CLASS: 29, 47 and 48 in the Windows SDK.
      if(!GetTokenInformation(t,29,out container,4,out length) ||
         !GetTokenInformation(t,47,out sandboxed,4,out length) ||
         !GetTokenInformation(t,48,out silo,4,out length)){r.error=Marshal.GetLastWin32Error();return r;}
      r.isAppContainer=container!=0; r.isSandboxed=sandboxed!=0; r.isAppSilo=silo!=0;
      r.queryOk=true; return r;
    } finally {if(t!=IntPtr.Zero)CloseHandle(t);CloseHandle(p);}
  }
}
'@
$observations = @($Ids.Split(',') | ForEach-Object { [R0TokenObserver]::Read([uint32]::Parse($_), $ExpectedImage) })
ConvertTo-Json -InputObject $observations -Compress
