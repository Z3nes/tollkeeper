// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
import {decodeBuildOutput} from './build-output-encoding.ts';
import fs from 'node:fs';
import path from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {loadConfig,PROJECT} from '../config.ts';
import {jsonSafe} from '../security.ts';
import {copyRunProject,resolveRunProject} from './run-project.ts';
import {SCRATCH_DIRECTORIES} from './sandbox-profile.ts';
import {assertUe5BuildPaths,engineSourceDirectory,resolveUe5Project,ue5BuildCmdArgs} from './ue5.ts';
import type {Ue5Project} from './ue5.ts';
import {ue5HostBuildEnvironment} from './ue5-host-build.ts';

const DIAGNOSE_TIMEOUT_MS=180_000;
const KNOWN_CODES:Record<number,string>={
  0xE0434352:'CLR_UNHANDLED_EXCEPTION (.NET)',
  0xC0000142:'STATUS_DLL_INIT_FAILED',
  0xC0000005:'STATUS_ACCESS_VIOLATION',
  0x80070005:'E_ACCESSDENIED',
  0x80131500:'COR_E_EXCEPTION',
  0x80131623:'COR_E_FAILFAST',
};

export interface Ue5DiagnoseCommand {
  name:string;
  args:string[];
  cwd:string;
  env:NodeJS.ProcessEnv;
  useJob:boolean;
  timeoutMs:number;
}
export interface Ue5DiagnoseExecResult {
  exitCode:number|null;
  failure:string|null;
  durationMs:number;
  rawOutput:string;
  eventLog?:string;
}
export type Ue5DiagnoseRunner=(cmd:Ue5DiagnoseCommand,signal:AbortSignal)=>Promise<Ue5DiagnoseExecResult>;

export interface Ue5DiagnoseVariantResult {
  id:string;
  label:string;
  passed:boolean;
  exitCode:number|null;
  hresult:string|null;
  failure:string|null;
  durationMs:number;
  logFile:string;
  exceptionLines:string[];
}
export interface Ue5EnvBisectHit {
  variable:string;
  change:'removed'|'changed'|'added';
  fixed:boolean;
  exitCode:number|null;
  hresult:string|null;
  logFile:string;
}
export interface Ue5DiagnoseReport {
  runDir:string;
  project:string;
  engineRoot:string;
  variants:Ue5DiagnoseVariantResult[];
  firstFailure:string|null;
  bisect:Ue5EnvBisectHit[];
  fixingVariables:string[];
  passed:boolean;
}

export function decodeExitCode(exitCode:number|null):string|null {
  if(exitCode===null||exitCode===0)return null;
  const u32=exitCode>>>0;
  const hex='0x'+u32.toString(16).toUpperCase().padStart(8,'0');
  const label=KNOWN_CODES[u32];
  return label?`${hex} (${label})`:(u32>=0x80000000?hex:`${exitCode} (${hex})`);
}

export function extractExceptionLines(rawOutput:string,eventLog?:string,maxLines=12):string[] {
  const combined=[rawOutput,eventLog??''].filter(Boolean).join('\n');
  const lines=combined.split(/\r?\n/).map(line=>line.trimEnd()).filter(Boolean);
  if(!lines.length)return [];
  const idx=lines.findIndex(line=>/Unhandled exception|Exception:|Error:|Fatal error|StackTrace|at [A-Za-z0-9_.]+\(/i.test(line));
  if(idx>=0)return lines.slice(idx,idx+maxLines);
  return lines.slice(-Math.min(6,lines.length));
}

function queryDotNetEventLog(sinceIso:string):string {
  if(process.platform!=='win32')return '';
  const win=process.env.SystemRoot??'C:\\Windows';
  const ps=path.join(win,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const script=`$s=[datetime]::Parse('${sinceIso}'); Get-WinEvent -FilterHashtable @{LogName='Application';ProviderName='.NET Runtime';StartTime=$s} -MaxEvents 3 -ErrorAction SilentlyContinue | ForEach-Object { $_.Message }`;
  const res=spawnSync(ps,['-NoProfile','-NonInteractive','-Command',script],{encoding:'utf8',windowsHide:true,timeout:5_000,maxBuffer:256*1024});
  return res.status===0?res.stdout.trim():'';
}

function runInWindowsJob(executable:string,args:string[],cwd:string,env:NodeJS.ProcessEnv,timeoutMs:number,signal:AbortSignal):Promise<Ue5DiagnoseExecResult> {
  const started=Date.now();
  const win=process.env.SystemRoot??'C:\\Windows';
  const ps=path.join(win,'System32','WindowsPowerShell','v1.0','powershell.exe');
  // Create an unnamed Windows Job Object with JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE (0x2000), matching native-run-job.ps1.
  const script=[
    "$ErrorActionPreference='Stop'",
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.ComponentModel;',
    'using System.Diagnostics;',
    'using System.Runtime.InteropServices;',
    'public static class Ue5DiagJob {',
    '  [StructLayout(LayoutKind.Sequential)] struct Basic { public long a,b; public uint flags; public UIntPtr c,d; public uint e; public UIntPtr f; public uint g,h; }',
    '  [StructLayout(LayoutKind.Sequential)] struct Ext { public Basic basic; public ulong r1,r2,r3,r4,r5,r6; public UIntPtr m1,m2,m3,m4; }',
    '  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateJobObjectW(IntPtr attr, string name);',
    '  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref Ext data, int len);',
    '  [DllImport("kernel32.dll", SetLastError=true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr proc);',
    '  [DllImport("kernel32.dll", SetLastError=true)] static extern bool TerminateJobObject(IntPtr job, uint code);',
    '  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);',
    '  public static int Run(string exe, string argLine, string cwd, int timeoutMs) {',
    '    IntPtr job = CreateJobObjectW(IntPtr.Zero, null);',
    '    if (job == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());',
    '    try {',
    '      var ext = new Ext(); ext.basic.flags = 0x2000;',
    '      if (!SetInformationJobObject(job, 9, ref ext, Marshal.SizeOf(typeof(Ext)))) throw new Win32Exception(Marshal.GetLastWin32Error());',
    '      var psi = new ProcessStartInfo(exe, argLine) { WorkingDirectory = cwd, UseShellExecute = false, CreateNoWindow = true };',
    '      foreach (var k in new[] { "UE5_DIAG_EXE", "UE5_DIAG_ARGS", "UE5_DIAG_CWD", "UE5_DIAG_TIMEOUT" }) psi.EnvironmentVariables.Remove(k);',
    '      using (var p = Process.Start(psi)) {',
    '        if (!AssignProcessToJobObject(job, p.Handle)) throw new Win32Exception(Marshal.GetLastWin32Error());',
    '        if (!p.WaitForExit(timeoutMs)) { TerminateJobObject(job, 1); return -2; }',
    '        return p.ExitCode;',
    '      }',
    '    } finally { CloseHandle(job); }',
    '  }',
    '}',
    '"@',
    '$code = [Ue5DiagJob]::Run($env:UE5_DIAG_EXE, $env:UE5_DIAG_ARGS, $env:UE5_DIAG_CWD, [int]$env:UE5_DIAG_TIMEOUT)',
    'exit $code',
  ].join('\n');
  const childEnv:NodeJS.ProcessEnv={...env,UE5_DIAG_EXE:executable,UE5_DIAG_ARGS:args.join(' '),UE5_DIAG_CWD:cwd,UE5_DIAG_TIMEOUT:String(timeoutMs)};
  return spawnAndCapture(ps,['-NoProfile','-NonInteractive','-Command',script],cwd,childEnv,timeoutMs+15_000,false,signal,started);
}

function spawnAndCapture(executable:string,args:string[],cwd:string,env:NodeJS.ProcessEnv,timeoutMs:number,
  verbatim:boolean,signal:AbortSignal,started=Date.now()):Promise<Ue5DiagnoseExecResult> {
  return new Promise(resolve=>{
    const chunks:Buffer[]=[];
    let failure:string|null=null,settled=false;
    const child=spawn(executable,args,{cwd,env,shell:false,windowsHide:true,stdio:['ignore','pipe','pipe'],...(verbatim?{windowsVerbatimArguments:true}:{})});
    const timer=setTimeout(()=>{failure??='TIMEOUT';child.kill();},timeoutMs);
    const onAbort=()=>{failure??='CANCELLED';child.kill();};
    signal.addEventListener('abort',onAbort,{once:true});
    const finish=(exitCode:number|null)=>{
      if(settled)return;settled=true;
      clearTimeout(timer);signal.removeEventListener('abort',onAbort);
      resolve({exitCode,failure,durationMs:Date.now()-started,rawOutput:decodeBuildOutput(Buffer.concat(chunks))});
    };
    child.stdout.on('data',(d:Buffer)=>chunks.push(d));
    child.stderr.on('data',(d:Buffer)=>chunks.push(d));
    child.on('error',()=>{failure??='SPAWN_FAILED';finish(null);});
    child.on('close',code=>finish(code));
  });
}

export const defaultUe5DiagnoseRunner:Ue5DiagnoseRunner=async (cmd,signal)=>{
  const startedIso=new Date(Date.now()-1000).toISOString();
  const comspec=cmd.env.COMSPEC??process.env.COMSPEC??path.join(process.env.SystemRoot??'C:\\Windows','System32','cmd.exe');
  const env:NodeJS.ProcessEnv={...cmd.env,DOTNET_EnableCrashReport:'1'};
  const res=cmd.useJob
    ?await runInWindowsJob(comspec,cmd.args,cmd.cwd,env,cmd.timeoutMs,signal)
    :await spawnAndCapture(comspec,cmd.args,cmd.cwd,env,cmd.timeoutMs,true,signal);
  let eventLog='';
  if((res.exitCode!==0||res.failure)&&!extractExceptionLines(res.rawOutput).some(line=>/Exception|Unhandled/i.test(line))){
    eventLog=queryDotNetEventLog(startedIso);
  }
  return {...res,...(eventLog?{eventLog}:{})};
};

export interface EnvDiffEntry {
  variable:string;
  change:'removed'|'changed'|'added';
  restoreEnv:NodeJS.ProcessEnv;
}

export function diffEnvironments(userEnv:NodeJS.ProcessEnv,hostEnv:NodeJS.ProcessEnv):EnvDiffEntry[] {
  const userMap=new Map<string,{key:string;value:string}>();
  const hostMap=new Map<string,{key:string;value:string}>();
  for(const [k,v] of Object.entries(userEnv))if(v!==undefined)userMap.set(k.toLowerCase(),{key:k,value:v});
  for(const [k,v] of Object.entries(hostEnv))if(v!==undefined)hostMap.set(k.toLowerCase(),{key:k,value:v});
  const diffs:EnvDiffEntry[]=[];
  for(const [lower,u] of userMap){
    const h=hostMap.get(lower);
    if(!h){
      diffs.push({variable:u.key,change:'removed',restoreEnv:{...hostEnv,[u.key]:u.value}});
    }else if(h.value!==u.value){
      const next={...hostEnv};
      delete next[h.key];
      next[u.key]=u.value;
      diffs.push({variable:u.key,change:'changed',restoreEnv:next});
    }
  }
  for(const [lower,h] of hostMap){
    if(!userMap.has(lower)){
      const next={...hostEnv};
      delete next[h.key];
      diffs.push({variable:h.key,change:'added',restoreEnv:next});
    }
  }
  return diffs.sort((a,b)=>a.variable.localeCompare(b.variable,'en'));
}

export async function runUe5DiagnoseVariants(options:{
  project:Ue5Project;
  copyDir:string;
  runDir:string;
  userEnv:NodeJS.ProcessEnv;
  hostEnv:NodeJS.ProcessEnv;
  signal:AbortSignal;
  runner?:Ue5DiagnoseRunner;
  log?:(line:string)=>void;
}):Promise<Ue5DiagnoseReport> {
  const {project,copyDir,runDir,userEnv,hostEnv,signal,log}=options;
  const runner=options.runner??defaultUe5DiagnoseRunner;
  const cwd=engineSourceDirectory(project);
  const queryFlag='-Mode=QueryTargets';

  const variantSpecs=[
    {id:'V1',label:t("ue5Diagnose.1"),extraFlags:[queryFlag],env:userEnv,useJob:false},
    {id:'V2',label:'V1 + Windows Job Object',extraFlags:[queryFlag],env:userEnv,useJob:true},
    {id:'V3',label:t("ue5Diagnose.2"),extraFlags:[queryFlag],env:hostEnv,useJob:true},
  ];

  const variants:Ue5DiagnoseVariantResult[]=[];
  let firstFailure:string|null=null;
  for(const spec of variantSpecs){
    if(signal.aborted)break;
    log?.(t("ue5Diagnose.3", { p0: spec.id, p1: spec.label }));
    const args=ue5BuildCmdArgs(project,copyDir,spec.extraFlags);
    const res=await runner({name:spec.id,args,cwd,env:spec.env,useJob:spec.useJob,timeoutMs:DIAGNOSE_TIMEOUT_MS},signal);
    const logFile=path.join(runDir,`${spec.id}.log`);
    const fullLog=[res.rawOutput,res.eventLog?`\n--- Windows .NET Runtime Event Log ---\n${res.eventLog}`:''].join('');
    fs.writeFileSync(logFile,fullLog,'utf8');
    const passed=res.failure===null&&res.exitCode===0;
    const hresult=decodeExitCode(res.exitCode);
    const exceptionLines=passed?[]:extractExceptionLines(res.rawOutput,res.eventLog);
    variants.push({id:spec.id,label:spec.label,passed,exitCode:res.exitCode,hresult,failure:res.failure,durationMs:res.durationMs,logFile,exceptionLines});
    log?.(t("ue5Diagnose.4", { p0: spec.id, p1: passed?t("ue5Diagnose.5"):t("ue5Diagnose.6"), p2: res.exitCode, p3: hresult?` ${hresult}`:'', p4: res.durationMs }));
    if(!passed){
      firstFailure=spec.id;
      break;
    }
  }

  const bisect:Ue5EnvBisectHit[]=[];
  const fixingVariables:string[]=[];
  if(firstFailure==='V3'&&!signal.aborted){
    const diffs=diffEnvironments(userEnv,hostEnv);
    log?.(t("ue5Diagnose.7", { p0: diffs.length }));
    const v3Args=ue5BuildCmdArgs(project,copyDir,[queryFlag]);
    for(const [index,diff] of diffs.entries()){
      if(signal.aborted)break;
      const res=await runner({name:`V3-bisect-${diff.variable}`,args:v3Args,cwd,env:diff.restoreEnv,useJob:true,timeoutMs:DIAGNOSE_TIMEOUT_MS},signal);
      const safeName=diff.variable.replace(/[^A-Za-z0-9_.-]/g,'_');
      const logFile=path.join(runDir,`V3-bisect-${String(index+1).padStart(2,'0')}-${safeName}.log`);
      const fullLog=[res.rawOutput,res.eventLog?`\n--- Windows .NET Runtime Event Log ---\n${res.eventLog}`:''].join('');
      fs.writeFileSync(logFile,fullLog,'utf8');
      const fixed=res.failure===null&&res.exitCode===0;
      const hresult=decodeExitCode(res.exitCode);
      bisect.push({variable:diff.variable,change:diff.change,fixed,exitCode:res.exitCode,hresult,logFile});
      if(fixed){
        fixingVariables.push(diff.variable);
        log?.(t("ue5Diagnose.8", { p0: diff.variable, p1: diff.change }));
      }
    }
  }

  const report:Ue5DiagnoseReport={
    runDir,project:project.projectFile,engineRoot:project.engineRoot,
    variants,firstFailure,bisect,fixingVariables,passed:firstFailure===null,
  };
  fs.writeFileSync(path.join(runDir,'diagnose.json'),jsonSafe(report)+'\n','utf8');
  return report;
}

export async function runUe5Diagnose(projectInput:string,signal:AbortSignal,runsRoot=path.join(PROJECT,'runs','native'),log?:(line:string)=>void):Promise<Ue5DiagnoseReport> {
  const original=resolveRunProject(projectInput,runsRoot);
  const stamp=new Date().toISOString().replace(/[:.]/g,'-')+'-'+randomBytes(3).toString('base64url');
  const runDir=path.join(runsRoot,'ue5-diagnose-'+stamp);
  const copyDir=path.join(runDir,'project');
  const hostScratch=path.join(runDir,'host-scratch');
  fs.mkdirSync(runDir,{recursive:true});
  for(const dir of [...SCRATCH_DIRECTORIES,'ubt','packages'])fs.mkdirSync(path.join(hostScratch,dir),{recursive:true});
  log?.(t("ue5Diagnose.9", { p0: copyDir }));
  copyRunProject(original,copyDir,'ue5');
  const config=loadConfig(PROJECT);
  const ue5=resolveUe5Project(copyDir,original,config.ue5?.engineRoots);
  assertUe5BuildPaths(copyDir,runDir,hostScratch);
  const hostEnv=ue5HostBuildEnvironment(process.env,copyDir,hostScratch);
  return runUe5DiagnoseVariants({project:ue5,copyDir,runDir,userEnv:{...process.env},hostEnv,signal,log});
}

export function formatUe5DiagnoseSummary(report:Ue5DiagnoseReport):string[] {
  const lines=[
    t("ue5Diagnose.10", { p0: report.project, p1: report.passed?t("ue5Diagnose.11"):t("ue5Diagnose.12")+report.firstFailure }),
    t("ue5Diagnose.13", { p0: report.runDir }),
  ];
  for(const v of report.variants){
    lines.push(t("ue5Diagnose.14", { p0: v.id, p1: v.passed?'OK':'HATA', p2: v.label, p3: v.exitCode, p4: v.hresult?' '+v.hresult:'', p5: v.durationMs, p6: v.logFile }));
    for(const ex of v.exceptionLines.slice(0,5))lines.push(`      ${ex}`);
  }
  if(report.bisect.length){
    lines.push(t("ue5Diagnose.15", { p0: report.fixingVariables.length?t("ue5Diagnose.16")+report.fixingVariables.join(', '):t("ue5Diagnose.17") }));
  }
  return lines;
}
