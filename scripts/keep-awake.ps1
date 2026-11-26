# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Zekeriye Enes Akçimen

$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class KeepAwakeNative {
    public const uint ES_CONTINUOUS = 0x80000000;
    public const uint ES_SYSTEM_REQUIRED = 0x00000001;

    [DllImport("kernel32.dll", SetLastError = true)]
    public static extern uint SetThreadExecutionState(uint esFlags);
}
'@

$prev = [KeepAwakeNative]::SetThreadExecutionState([KeepAwakeNative]::ES_CONTINUOUS -bor [KeepAwakeNative]::ES_SYSTEM_REQUIRED)
if ($prev -eq 0) {
  [Console]::Error.WriteLine('SetThreadExecutionState failed')
  exit 1
}

try {
  [Console]::Out.WriteLine('AWAKE')
  [Console]::Out.Flush()
  while ($true) {
    $line = [Console]::In.ReadLine()
    if ($null -eq $line -or $line -eq 'STOP') {
      break
    }
  }
} finally {
  $null = [KeepAwakeNative]::SetThreadExecutionState([KeepAwakeNative]::ES_CONTINUOUS)
}
