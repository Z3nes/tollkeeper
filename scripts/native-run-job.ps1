# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Zekeriye Enes Akçimen

param(
  [switch]$Snapshot,
  [string]$Node,
  [string]$Entry,
  [string]$Run,
  [ValidateSet('live','scripted')][string]$Mode
)
$ErrorActionPreference = 'Stop'
if ($Snapshot) {
  function Get-ProviderSnapshot([string]$Name) {
    return @(
      foreach ($process in [Diagnostics.Process]::GetProcessesByName($Name)) {
        try {
          # Process.Handle pins the object while its creation time and liveness are read.
          $null = $process.Handle
          $created = $process.StartTime.ToFileTimeUtc().ToString([Globalization.CultureInfo]::InvariantCulture)
          if (!$process.HasExited) { @{ pid = $process.Id; createdFileTime = $created } }
        } catch {
          if (!$process.HasExited) { throw }
        } finally { $process.Dispose() }
      }
    )
  }
  $result = @{
    codex = @(Get-ProviderSnapshot 'codex')
    claude = @(Get-ProviderSnapshot 'claude')
    agy = @(Get-ProviderSnapshot 'agy')
  }
  ConvertTo-Json -InputObject $result -Depth 4 -Compress
  exit 0
}

Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;

public static class NativeDemoJob {
    [StructLayout(LayoutKind.Sequential)] struct BasicLimits {
        public long processTime, jobTime;
        public uint flags;
        public UIntPtr minWorking, maxWorking;
        public uint active;
        public UIntPtr affinity;
        public uint priority, scheduling;
    }
    [StructLayout(LayoutKind.Sequential)] struct ExtendedLimits {
        public BasicLimits basic;
        public ulong readCount, writeCount, otherCount, readBytes, writeBytes, otherBytes;
        public UIntPtr processMemory, jobMemory, peakProcess, peakJob;
    }
    [StructLayout(LayoutKind.Sequential)] struct Accounting {
        public long user, kernel, periodUser, periodKernel;
        public uint faults, total, active, terminated;
    }
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, ref ExtendedLimits data, int length);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool QueryInformationJobObject(IntPtr job, int kind, out Accounting data, int length, out int written);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool TerminateJobObject(IntPtr job, uint code);
    [DllImport("kernel32.dll")]
    static extern bool CloseHandle(IntPtr handle);

    static void Check(bool ok) {
        if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error());
    }
    static uint Active(IntPtr job) {
        Accounting data;
        int written;
        Check(QueryInformationJobObject(job, 1, out data, Marshal.SizeOf(typeof(Accounting)), out written));
        return data.active;
    }
    public static int[] Run(ProcessStartInfo info) {
        // The unnamed handle is private to this launcher. The coordinator waits on stdin and
        // cannot start a provider or any other child until the kernel has assigned it to the Job.
        IntPtr job = CreateJobObjectW(IntPtr.Zero, null);
        Check(job != IntPtr.Zero);
        try {
            var limits = new ExtendedLimits();
            limits.basic.flags = 0x2000; // Kill on last handle close, with no breakaway flags.
            Check(SetInformationJobObject(job, 9, ref limits, Marshal.SizeOf(typeof(ExtendedLimits))));
            using (var root = Process.Start(info)) {
                Check(AssignProcessToJobObject(job, root.Handle));
                root.StandardInput.WriteLine("RUN");
                root.StandardInput.Close();
                root.WaitForExit();
                int exitCode = root.ExitCode;
                // WaitForExit can return before Windows updates job accounting for exiting processes.
                // Give natural shutdown a short deadline, then count and terminate any real leftovers.
                var drain = Stopwatch.StartNew();
                uint remaining = Active(job);
                while (remaining != 0 && drain.ElapsedMilliseconds < 2000) {
                    Thread.Sleep(20);
                    remaining = Active(job);
                }
                if (remaining != 0) {
                    Check(TerminateJobObject(job, 1));
                    var timer = Stopwatch.StartNew();
                    while (Active(job) != 0 && timer.ElapsedMilliseconds < 6000) Thread.Sleep(20);
                }
                return new[] { exitCode, checked((int)remaining), checked((int)Active(job)) };
            }
        } finally { CloseHandle(job); }
    }
}
'@

$info = New-Object Diagnostics.ProcessStartInfo
$info.FileName = $Node
$info.Arguments = '--disable-warning=ExperimentalWarning "' + $Entry + '" --job-child "' + $Run + '" ' + $Mode
$info.UseShellExecute = $false
$info.RedirectStandardInput = $true
$info.CreateNoWindow = $true
$result = [NativeDemoJob]::Run($info)
@{ exitCode = $result[0]; leftoverOwnProcesses = $result[1]; remainingAfterCleanup = $result[2] } | ConvertTo-Json -Compress
