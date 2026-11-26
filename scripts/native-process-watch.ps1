# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Zekeriye Enes Akçimen

param([Parameter(Mandatory=$true)][uint32]$RootPid, [Parameter(Mandatory=$true)][string]$StopFile, [int]$MaxSeconds = 120, [string]$ProtocolNonce = '', [string]$HostTempRoot = '')
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
# Host only: observes which processes appear beneath one root process and reads their kernel token flags.
# No process is modified, no command line or environment is read; only image file names and token booleans are reported.
if($HostTempRoot) {
  # The Host has created/validated this invocation's protected ACL and copied the pinned script bytes here.
  # No compiler activity occurs until all three artifact locations match. Legacy direct model-free tests omit this.
  $temp=[IO.Path]::Combine($HostTempRoot,'temp')
  if([IO.Path]::GetFullPath($env:TEMP) -cne $temp -or [IO.Path]::GetFullPath($env:TMP) -cne $temp -or
     [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($StopFile)) -cne $HostTempRoot -or
     [IO.Path]::GetFullPath($PSScriptRoot) -cne $HostTempRoot) { throw 'WATCH_HOST_TEMP_MISMATCH' }
}
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class NativeProcessWatch {
  [StructLayout(LayoutKind.Sequential)]
  struct ProcessHeader {
    public uint next, threads;
    public long workingSetPrivate, hardFaultsAndHighWatermark, cycleTime, created, userTime, kernelTime;
    public ushort nameLength, nameCapacity;
    public IntPtr name;
    public int priority;
    public IntPtr pid, parent;
  }
  [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int kind, IntPtr buffer, int length, out int returned);
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, uint id);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
  [DllImport("advapi32.dll", SetLastError=true)] static extern bool GetTokenInformation(IntPtr token, int infoClass, out uint value, uint size, out uint length);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetProcessTimes(IntPtr process, out long creation, out long exit, out long kernel, out long user);
  // Kernel creation time, or -1 when it cannot be read (the link is then kept: unknown never hides a process).
  static long Created(uint pid) {
    var p=OpenProcess(0x1000, false, pid);
    if(p==IntPtr.Zero) return -1;
    try { long c,e,k,u; return GetProcessTimes(p,out c,out e,out k,out u)?c:-1; } finally { CloseHandle(p); }
  }
  // See Microsoft Learn: NtQuerySystemInformation, SystemProcessInformation. Read PID, parent and
  // creation time from one kernel record. Opening a PID after enumeration races process exit and reuse.
  static Dictionary<uint,ProcessHeader> Snapshot(ref IntPtr buffer, ref int capacity, out int used) {
    const int maxCapacity=32*1024*1024;
    while(true) {
      int status=NtQuerySystemInformation(5,buffer,capacity,out used);
      if(status==0)break;
      if(status!=unchecked((int)0xc0000004)||capacity>=maxCapacity||used>maxCapacity)
        throw new InvalidOperationException("WATCH_SNAPSHOT_FAILED");
      capacity=Math.Min(maxCapacity,Math.Max(capacity*2,used));
      buffer=Marshal.ReAllocHGlobal(buffer,new IntPtr(capacity));
    }
    var rows=new Dictionary<uint,ProcessHeader>();
    int minimum=Marshal.SizeOf(typeof(ProcessHeader)), offset=0;
    while(true) {
      if(offset<0||used>capacity||offset>used-minimum)throw new InvalidOperationException("WATCH_SNAPSHOT_INCOMPLETE");
      var row=(ProcessHeader)Marshal.PtrToStructure(IntPtr.Add(buffer,offset),typeof(ProcessHeader));
      rows.Add(checked((uint)row.pid.ToInt64()),row);
      if(row.next==0)return rows;
      if(row.next<minimum||row.next>used-offset-minimum)throw new InvalidOperationException("WATCH_SNAPSHOT_INCOMPLETE");
      offset+=(int)row.next;
    }
  }
  static string Image(ProcessHeader row,IntPtr buffer,int used) {
    long offset=row.name.ToInt64()-buffer.ToInt64();
    if(row.nameLength==0||row.nameLength>520||row.nameLength%2!=0||offset<0||offset>used-row.nameLength)
      throw new InvalidOperationException("WATCH_SNAPSHOT_INCOMPLETE");
    return Marshal.PtrToStringUni(row.name,row.nameLength/2);
  }
  public class Seen { public uint pid; public uint parent; public string createdFileTime; public string parentCreatedFileTime; public string image; public int depth; public long firstSeenMs;
    public bool queryOk; public bool isAppContainer; public bool isSandboxed; public int error; }
  public class Status { public uint rootPid; public string rootCreatedFileTime; public int samples; public long elapsedMs; public bool stopped; public bool afterStop; public string stopNonce; }
  static void Token(Seen s, long expectedCreation) {
    var p=OpenProcess(0x1000, false, s.pid);
    if(p==IntPtr.Zero){s.error=Marshal.GetLastWin32Error();return;}
    IntPtr t=IntPtr.Zero;
    try {
      long created,exit,kernel,user;
      if(!GetProcessTimes(p,out created,out exit,out kernel,out user)||created!=expectedCreation){s.error=87;return;}
      if(!OpenProcessToken(p,8,out t)){s.error=Marshal.GetLastWin32Error();return;}
      uint container,sandboxed,length;
      if(!GetTokenInformation(t,29,out container,4,out length)||!GetTokenInformation(t,47,out sandboxed,4,out length)){s.error=Marshal.GetLastWin32Error();return;}
      s.isAppContainer=container!=0; s.isSandboxed=sandboxed!=0; s.queryOk=true;
    } finally { if(t!=IntPtr.Zero)CloseHandle(t); CloseHandle(p); }
  }
  public static List<Seen> Watch(uint root, string stopFile, int maxSeconds, Action<string,object> emit) {
    var seen=new Dictionary<string,Seen>(); var order=new List<Seen>();
    var watch=System.Diagnostics.Stopwatch.StartNew();
    long rootCreated=Created(root);
    if(rootCreated<0 || maxSeconds<1 || System.IO.File.Exists(stopFile)) throw new InvalidOperationException("WATCH_INIT_FAILED");
    var status=new Status(); status.rootPid=root; status.rootCreatedFileTime=rootCreated.ToString();
    int capacity=1024*1024;
    IntPtr buffer=Marshal.AllocHGlobal(capacity);
    try {
      while(watch.ElapsedMilliseconds<maxSeconds*1000L) {
        // A stop request is acknowledged only AFTER one more successful snapshot. No grace-period timer.
        bool stopping=false; string stopNonce=null;
        // A stop file that is still open for writing (or empty) is not yet a request: it is read again next sample.
        // The Host alone judges the nonce; a wrong one is refused there, so retrying here cannot hide a stop.
        if(System.IO.File.Exists(stopFile)) { try { stopNonce=System.IO.File.ReadAllText(stopFile); } catch(System.IO.IOException) { stopNonce=null; }
          stopping=!String.IsNullOrEmpty(stopNonce); if(!stopping) stopNonce=null; }
        int used;
        var rows=Snapshot(ref buffer,ref capacity,out used);
        ProcessHeader rootRow;
        // Cross-check the snapshot layout and root identity with the documented process-handle API.
        if(!rows.TryGetValue(root,out rootRow)||rootRow.created!=rootCreated||Created(root)!=rootCreated)
          throw new InvalidOperationException("WATCH_ROOT_CHANGED");
        var discovered=new List<Seen>();
        foreach(var entry in rows) {
          if(entry.Key==root||entry.Key==0) continue;
          var row=entry.Value;
          int depth=0; bool under=false;
          var cursor=row;
          while(depth<16 && cursor.parent!=IntPtr.Zero) {
            uint parent=checked((uint)cursor.parent.ToInt64());
            ProcessHeader up;
            // Reject a stale edge to a newer process that reused the parent's PID.
            if(!rows.TryGetValue(parent,out up)||up.created>cursor.created)break;
            depth++;
            if(parent==root){under=true;break;}
            cursor=up;
          }
          if(!under)continue;
          uint directParent=checked((uint)row.parent.ToInt64());
          string key=entry.Key+":"+row.created;
          if(seen.ContainsKey(key)) continue;
          var observed=new Seen();
          observed.pid=entry.Key; observed.parent=directParent;
          observed.createdFileTime=row.created.ToString(); observed.parentCreatedFileTime=rows[directParent].created.ToString();
          observed.image=Image(row,buffer,used); observed.depth=depth; observed.firstSeenMs=watch.ElapsedMilliseconds;
          Token(observed,row.created); seen[key]=observed; order.Add(observed); discovered.Add(observed);
        }
        status.samples++; status.elapsedMs=watch.ElapsedMilliseconds;
        // The first successful enumeration (including root identity validation), not Add-Type, establishes readiness.
        if(emit!=null && status.samples==1) emit("ready",status);
        if(emit!=null) foreach(var s in discovered) emit("process",s);
        if(stopping) { status.stopped=true; status.afterStop=true; status.stopNonce=stopNonce; break; }
        System.Threading.Thread.Sleep(8);
      }
    } finally { Marshal.FreeHGlobal(buffer); }
    status.elapsedMs=watch.ElapsedMilliseconds;
    if(emit!=null) emit("complete",status);
    return order;
  }
}
'@
if($ProtocolNonce) {
  $emit = [Action[string,object]] { param($kind,$data)
    [Console]::Out.WriteLine((ConvertTo-Json -InputObject @{type=$kind;version=1;nonce=$ProtocolNonce;data=$data} -Compress -Depth 6))
    [Console]::Out.Flush()
  }
  $null = [NativeProcessWatch]::Watch($RootPid, $StopFile, $MaxSeconds, $emit)
} else {
  # Compatibility for direct model-free callers: the original array surface, with strict snapshot failures.
  ConvertTo-Json -InputObject @([NativeProcessWatch]::Watch($RootPid, $StopFile, $MaxSeconds, $null)) -Compress
}
