// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
/** Host compilation resources, never a session's MXC-writable scratch. No provider or sandbox is launched here.
 * The ACL is defence in depth; actual denial by the pinned MXC token still needs separate qualification.
 * Arbitrary unsandboxed code running as the Host user is outside this application's trust boundary. */
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {SafeError,assertUnlinked} from '../security.ts';

const project=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'../..');
const cache=path.join(project,'.cache');
// Updated only with a reviewed current-source change. Never read a task-selected script after verification.
export const WATCHER_SCRIPT_SHA256='261db76d3711bf48ca30549cf1c40cf620b43db80799b4cd49010bb2bb251c00';
const sha=(b:Buffer)=>createHash('sha256').update(b).digest('hex');
const fail=(code:string):never=>{throw new SafeError(code,t("watcherTemp.1"));};
const cancelled=(signal:AbortSignal)=>{if(signal.aborted)fail('CANCELLED');};
const overlaps=(a:string,b:string)=>{const x=path.resolve(a).replace(/[\\/]$/,'').toLowerCase(),y=path.resolve(b).replace(/[\\/]$/,'').toLowerCase();return x===y||x.startsWith(y+path.sep)||y.startsWith(x+path.sep);};

function plain(file:string):void {
  if(!path.win32.isAbsolute(file)||! /^[a-z]:[\\/]/i.test(file)||file.slice(2).includes(':')||
    file.slice(3).split(/[\\/]/).some(s=>/[. ]$|[<>"|?*\x00-\x1f]|~[0-9]/.test(s)||/^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(s)))fail('PROCESS_WATCH_TEMP_IDENTITY');
  assertUnlinked(file);
  if(fs.existsSync(file)&&fs.realpathSync.native(file).toLowerCase()!==path.resolve(file).toLowerCase())fail('PROCESS_WATCH_TEMP_IDENTITY');
}
function directory(file:string):string {
  plain(file);const s=fs.lstatSync(file,{bigint:true});if(!s.isDirectory())fail('PROCESS_WATCH_TEMP_IDENTITY');
  return String(s.dev)+':'+String(s.ino)+':'+String(s.birthtimeNs);
}
function content(file:string):{bytes:Buffer;identity:string} {
  plain(file);const fd=fs.openSync(file,'r');
  try{
    const a=fs.fstatSync(fd,{bigint:true});
    if(!a.isFile()||a.nlink!==1n||a.size>262144n)fail('PROCESS_WATCH_SCRIPT_INTEGRITY');
    const bytes=fs.readFileSync(fd),b=fs.fstatSync(fd,{bigint:true}),n=fs.lstatSync(file,{bigint:true});
    const id=(s:typeof a)=>[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':');
    if(!a.isFile()||a.nlink!==1n||b.nlink!==1n||n.nlink!==1n||n.isSymbolicLink()||id(a)!==id(b)||id(a)!==id(n)||a.size!==BigInt(bytes.length))fail('PROCESS_WATCH_SCRIPT_INTEGRITY');
    return {bytes,identity:id(a)+':'+sha(bytes)};
  }finally{fs.closeSync(fd);}
}

// This bootstrap DOES NOT compile anything. DirectorySecurity is supplied at directory creation, not applied after
// creating a permissive directory. App package deny ACEs include WRITE_DAC/DELETE; OWNER RIGHTS suppresses the owner's
// implicit WRITE_DAC. Only this Windows user and SYSTEM receive full control. No global/profile settings are changed.
const aclScript=String.raw`
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$spec=$env:TOLLKEEPER_ACL_SPEC | ConvertFrom-Json
$id=[Security.Principal.WindowsIdentity]::GetCurrent()
$sid=$id.User.Value
$tokenOwner=$id.Owner.Value
$isAdmin=([Security.Principal.WindowsPrincipal]$id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$sddl='O:'+$sid+'D:P(D;OICI;FA;;;S-1-15-2-1)(D;OICI;FA;;;S-1-15-2-2)(A;OICI;RC;;;OW)(A;OICI;FA;;;SY)(A;OICI;FA;;;'+$sid+')'
$security=New-Object Security.AccessControl.DirectorySecurity
$security.SetSecurityDescriptorSddlForm($sddl)
$sections=[Security.AccessControl.AccessControlSections]'Access,Owner'
$expected=$security.GetSecurityDescriptorSddlForm($sections)
function Plain([string]$p) {
  for($q=$p; $q; $q=[IO.Path]::GetDirectoryName($q)) {
    if(([IO.File]::GetAttributes($q) -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'REPARSE' }
    if([IO.Path]::GetPathRoot($q) -eq $q) { break }
  }
}
Plain ([IO.Path]::GetDirectoryName([string]$spec.root))
if($spec.create) {
  if([IO.Directory]::Exists($spec.root) -or [IO.File]::Exists($spec.root)) { throw 'EXISTS' }
  $null=[IO.Directory]::CreateDirectory([string]$spec.root,$security)
  $null=[IO.Directory]::CreateDirectory([IO.Path]::Combine($spec.root,'temp'),$security)
}
foreach($p in @([string]$spec.root,[IO.Path]::Combine($spec.root,'temp'))) {
  Plain $p
  $actual=[IO.Directory]::GetAccessControl($p,$sections)
  if(-not $actual.AreAccessRulesProtected -or $actual.GetSecurityDescriptorSddlForm($sections) -cne $expected) { throw 'ACL' }
}
# Validate every related artifact without following a reparse point. Never enumerate a substituted directory.
$pending=New-Object 'Collections.Generic.Queue[string]'
$pending.Enqueue([string]$spec.root)
$count=0
while($pending.Count) {
  $p=$pending.Dequeue(); Plain $p
  if(++$count -gt 512) { throw 'LIMIT' }
  $isDir=([IO.File]::GetAttributes($p) -band [IO.FileAttributes]::Directory) -ne 0
  if($isDir) { $acl=[IO.Directory]::GetAccessControl($p,$sections) } else { $acl=[IO.File]::GetAccessControl($p,$sections) }
  $owner=$acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
  if($owner -cne $sid -and $owner -cne $tokenOwner) { throw 'OWNER' }
  $rules=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier]))
  $keys=@($rules | ForEach-Object {
    if(($_.PropagationFlags -band [Security.AccessControl.PropagationFlags]::InheritOnly) -ne 0) { throw 'INHERIT_ONLY' }
    $_.IdentityReference.Value+':'+[string]$_.AccessControlType+':'+[int]$_.FileSystemRights
  } | Sort-Object)
  $wanted=@('S-1-15-2-1:Deny:2032127','S-1-15-2-2:Deny:2032127','S-1-3-4:Allow:131072','S-1-5-18:Allow:2032127',($sid+':Allow:2032127')) | Sort-Object
  $compilerAcl=@()
  if($isAdmin -and $p.StartsWith([IO.Path]::Combine([string]$spec.root,'temp')+'\', [StringComparison]::OrdinalIgnoreCase)){
    $compilerAcl=@(($sid+':Deny:65536'),'S-1-5-32-544:Allow:2032127') | Sort-Object
  }
  $joined=$keys -join '|'
  if($joined -cne ($wanted -join '|') -and (-not $compilerAcl.Count -or $joined -cne ($compilerAcl -join '|'))) { throw ('ARTIFACT_ACL:'+[IO.Path]::GetFileName($p)+':'+$joined) }
  if($isDir) { foreach($entry in [IO.Directory]::EnumerateFileSystemEntries($p)) { $pending.Enqueue($entry) } }
}
[Console]::Out.WriteLine('HOST_WATCH_TEMP_OK')
`;
export function hostPowerShellEnv(extra:Record<string,string>={}):NodeJS.ProcessEnv {
  const skip=new Set(Object.keys(extra).map(k=>k.toUpperCase()));
  const env:NodeJS.ProcessEnv={};
  for(const [k,v] of Object.entries(process.env)){
    if(v===undefined||skip.has(k.toUpperCase()))continue;
    env[k]=v;
  }
  return {...env,...extra};
}
function windowsAcl(root:string,create:boolean):void {
  if(process.platform!=='win32')fail('PROCESS_WATCH_TEMP_UNSUPPORTED');
  const win=process.env.SystemRoot??'C:\\Windows';
  try{
    const output=execFileSync(path.join(win,'System32/WindowsPowerShell/v1.0/powershell.exe'),
      ['-NoLogo','-NoProfile','-NonInteractive','-InputFormat','None','-EncodedCommand',Buffer.from(aclScript,'utf16le').toString('base64')],
      {encoding:'utf8',timeout:15000,maxBuffer:65536,windowsHide:true,
        env:hostPowerShellEnv({TOLLKEEPER_ACL_SPEC:JSON.stringify({root,create})}),stdio:['ignore','pipe','pipe']});
    if(output.trim()!=='HOST_WATCH_TEMP_OK')fail('PROCESS_WATCH_TEMP_ACL');
  }catch(e){if(e instanceof SafeError)throw e;const err=new SafeError('PROCESS_WATCH_TEMP_ACL',t("watcherTemp.1"));(err as any).cause=String((e as any)?.stderr??(e as any)?.message??e).slice(0,400);throw err;}
}

/** A private lease owns exactly one fresh invocation directory. No caller-selected TEMP root or reuse API. */
export class HostWatcherTemp {
  readonly root:string;readonly temp:string;readonly script:string;readonly stopFile:string;
  #parent:string;#root:string;#temp:string;#script:string;#removed=false;
  private constructor(root:string,parent:string){
    this.root=root;this.temp=path.join(root,'temp');this.script=path.join(root,'watcher.ps1');this.stopFile=path.join(root,'watch.stop');
    this.#parent=parent;this.#root=directory(root);this.#temp=directory(this.temp);this.#script='';
  }
  static allocate(script:string,writableRoots:readonly string[],signal:AbortSignal):HostWatcherTemp {
    cancelled(signal);
    if(process.platform!=='win32')fail('PROCESS_WATCH_TEMP_UNSUPPORTED');
    const source=content(script);
    if(sha(source.bytes)!==WATCHER_SCRIPT_SHA256)fail('PROCESS_WATCH_SCRIPT_INTEGRITY');
    plain(cache);
    if(!fs.existsSync(cache))fs.mkdirSync(cache,{mode:0o700});
    const parent=directory(cache),root=path.join(cache,'host-watch-'+randomUUID());
    if(!writableRoots.length||writableRoots.some(r=>{plain(r);return overlaps(r,root);}))fail('PROCESS_WATCH_TEMP_CONFLICT');
    // Do not remove anything if allocation/ACL verification fails: ownership may not have been established.
    windowsAcl(root,true);
    if(directory(cache)!==parent)fail('PROCESS_WATCH_TEMP_IDENTITY');
    const lease=new HostWatcherTemp(root,parent);
    try{
      fs.writeFileSync(lease.script,source.bytes,{flag:'wx',mode:0o600});
      lease.#script=content(lease.script).identity;
      lease.assertIntact();cancelled(signal);return lease;
    }catch(e){lease.dispose(true);throw e;}
  }
  assertIntact():void {
    if(this.#removed||directory(cache)!==this.#parent||directory(this.root)!==this.#root||directory(this.temp)!==this.#temp)fail('PROCESS_WATCH_TEMP_IDENTITY');
    if(this.#script&&content(this.script).identity!==this.#script)fail('PROCESS_WATCH_SCRIPT_INTEGRITY');
    windowsAcl(this.root,false);
  }
  /** Retain resources when closure or ownership is uncertain. Failure is visible to the caller, never success. */
  dispose(closed:boolean):void {
    if(this.#removed)return;
    if(!closed)fail('CLEANUP_UNVERIFIED');
    try{
      this.assertIntact();
      const visit=(p:string)=>{plain(p);const s=fs.lstatSync(p);if(s.isDirectory())for(const n of fs.readdirSync(p))visit(path.join(p,n));else if(!s.isFile()||s.nlink!==1)fail('PROCESS_WATCH_TEMP_IDENTITY');};
      visit(this.root);
      if(path.dirname(this.root)!==cache||!/^host-watch-[a-f0-9-]{36}$/.test(path.basename(this.root)))fail('PROCESS_WATCH_TEMP_IDENTITY');
      fs.rmSync(this.root,{recursive:true,maxRetries:5,retryDelay:100});this.#removed=true;
    }catch(e){const err=new SafeError('PROCESS_WATCH_TEMP_CLEANUP',t("watcherTemp.1"));(err as any).cause=e;throw err;}
  }
}
