// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
/** Host-only observation protocol. The observer is operational BEFORE the monitored executable is spawned.
 * It watches this Host's descendants, then selects only the session's branch using PID + kernel creation times.
 * Polling is a finite detection witness, not a containment boundary or a guarantee of seeing every short-lived child. */
import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {SafeError,assertUnlinked} from '../security.ts';
import {startNativeProcess} from './process.ts';
import type {NativeProcessOptions} from './process.ts';
import {HostWatcherTemp} from './watcher-temp.ts';

export interface ProcessIdentity {pid:number;createdFileTime:string;}
export interface WatchedProcess extends ProcessIdentity {
  parent:number;parentCreatedFileTime:string;image:string;depth:number;firstSeenMs:number;
  queryOk:boolean;isAppContainer:boolean;isSandboxed:boolean;error:number;
}
interface Status {rootPid:number;rootCreatedFileTime:string;samples:number;elapsedMs:number;stopped:boolean;afterStop:boolean;stopNonce:string|null;}
const identity=(v:unknown):v is string=>typeof v==='string'&&/^[1-9][0-9]{0,19}$/.test(v);
export function validIdentity(value:unknown):boolean {
  const v=value as Partial<ProcessIdentity>|null;
  return typeof v?.pid==='number'&&Number.isSafeInteger(v.pid)&&v.pid>0&&identity(v.createdFileTime);
}
/** FILETIME stays decimal text: it exceeds JavaScript's safe integer range. */
export const sameProcess=(a:ProcessIdentity,b:ProcessIdentity)=>validIdentity(a)&&validIdentity(b)&&a.pid===b.pid&&a.createdFileTime===b.createdFileTime;
const count=(v:unknown)=>Number.isSafeInteger(v)&&(v as number)>=0;
const problem=(code:string)=>new SafeError(code,t("processWatch.1"));

export interface ProcessWatch {
  /** Resolves on ANY premature watcher exit/protocol failure. It never rejects without a consumer. */
  failed:Promise<SafeError>;
  /** Take synchronously BEFORE spawning the command. Windows reuses PIDs: a row delivered before this mark belongs to
   * an earlier process and can never be the command, whatever its PID. */
  spawnMark:()=>number;
  bind:(pid:number,mark:number)=>Promise<void>;
  finish:()=>Promise<WatchedProcess[]>;
  dispose:()=>Promise<void>;
}
export interface WatchOptions {script:string;scratch:string;signal:AbortSignal;timeoutMs:number;initializationMs?:number;
  /** All writable roots of the current sandbox. The session supplies workspace + scratch; no TEMP path override. */
  writableRoots?:readonly string[];}

export async function startProcessWatch(o:WatchOptions):Promise<ProcessWatch> {
  const win=process.env.SystemRoot??'C:\\Windows',nonce=randomUUID();
  const lease=HostWatcherTemp.allocate(o.script,[o.scratch,...(o.writableRoots??[])],o.signal);
  let watch:ProcessWatch|undefined;
  try{
    watch=await initializeProcessWatch({executable:path.join(win,'System32','WindowsPowerShell','v1.0','powershell.exe'),
      args:['-NoLogo','-NoProfile','-NonInteractive','-InputFormat','None','-File',lease.script,'-RootPid',String(process.pid),'-StopFile',lease.stopFile,
        '-MaxSeconds',String(Math.ceil(o.timeoutMs/1000)+60),'-ProtocolNonce',nonce,'-HostTempRoot',lease.root],
      cwd:lease.root,env:{
        SystemRoot:win,WINDIR:win,
        SystemDrive:process.env.SystemDrive??win.slice(0,2),
        ComSpec:process.env.ComSpec??path.join(win,'System32','cmd.exe'),
        PATH:path.join(win,'System32'),
        PATHEXT:process.env.PATHEXT??'.COM;.EXE;.BAT;.CMD',
        PSModulePath:path.join(win,'System32','WindowsPowerShell','v1.0','Modules'),
        ...(process.env.USERPROFILE?{USERPROFILE:process.env.USERPROFILE}:{}),
        ...(process.env.APPDATA?{APPDATA:process.env.APPDATA}:{}),
        ...(process.env.LOCALAPPDATA?{LOCALAPPDATA:process.env.LOCALAPPDATA}:{}),
        ...(process.env.ProgramFiles?{ProgramFiles:process.env.ProgramFiles}:{}),
        TEMP:lease.temp,TMP:lease.temp,
      },
      signal:o.signal}, {nonce,stopFile:lease.stopFile,rootPid:process.pid,initializationMs:o.initializationMs??30000,timeoutMs:o.timeoutMs+60000});
    lease.assertIntact();
    const initialized=watch;
    return {...initialized,finish:async()=>{const rows=await initialized.finish();lease.assertIntact();return rows;},
      dispose:async()=>{await initialized.dispose();lease.dispose(true);}};
  }catch(e){
    if(watch)await watch.dispose();
    lease.dispose(!(e instanceof SafeError&&e.code==='CLEANUP_UNVERIFIED'));throw e;
  }
}

/** Transport seam for deterministic ordinary-process tests. No provider executable or execution authority is issued. */
export async function initializeProcessWatch(transport:NativeProcessOptions,expected:{nonce:string;stopFile:string;rootPid:number;initializationMs:number;timeoutMs:number}):Promise<ProcessWatch> {
  if(!Number.isInteger(expected.initializationMs)||expected.initializationMs<1||expected.initializationMs>60000||
    !Number.isInteger(expected.timeoutMs)||expected.timeoutMs<expected.initializationMs)throw problem('PROCESS_WATCH_SPEC');
  const initializedAt=performance.now(),initializationDeadline=initializedAt+expected.initializationMs,lifetimeDeadline=initializedAt+expected.timeoutMs;
  let status:Status|null=null,complete:Status|null=null,error:SafeError|null=null,stopping=false,disposal:Promise<void>|undefined,bound:WatchedProcess|null=null,stopNonce:string|null=null,boundMark=0;
  const seen=new Map<string,WatchedProcess>();
  let resolveReady!:()=>void,resolveFailed!:(e:SafeError)=>void,bindWake=()=>{};
  const ready=new Promise<void>(r=>resolveReady=r),failed=new Promise<SafeError>(r=>resolveFailed=r);
  const fail=(code:string)=>{if(!error){error=problem(code);resolveFailed(error);bindWake();}};
  const onLine=(line:string)=>{
    if(performance.now()>lifetimeDeadline)throw problem('PROCESS_WATCH_TIMEOUT');
    let frame:any;try{frame=JSON.parse(line);}catch{throw problem('PROCESS_WATCH_PROTOCOL');}
    if(!frame||frame.version!==1||frame.nonce!==expected.nonce||complete)throw problem('PROCESS_WATCH_PROTOCOL');
    const v=frame.data;
    if(frame.type==='ready'||frame.type==='complete'){
      if(!v||v.rootPid!==expected.rootPid||!identity(v.rootCreatedFileTime)||!count(v.samples)||!count(v.elapsedMs)||
        typeof v.stopped!=='boolean'||typeof v.afterStop!=='boolean')throw problem('PROCESS_WATCH_PROTOCOL');
      if(frame.type==='ready'){
        // Timers alone are insufficient: a late pipe event can run before a delayed timer callback.
        if(performance.now()>initializationDeadline)throw problem('PROCESS_WATCH_INIT_TIMEOUT');
        if(status||v.samples!==1||v.stopped||v.afterStop||v.stopNonce!==null)throw problem('PROCESS_WATCH_PROTOCOL');
        status=v;resolveReady();
      }else{
        if(!status||!stopping||v.rootCreatedFileTime!==status.rootCreatedFileTime||v.samples<status.samples+1||
          v.elapsedMs<status.elapsedMs||!v.stopped||!v.afterStop||v.stopNonce!==stopNonce)throw problem('PROCESS_WATCH_INTERVAL');
        complete=v;
      }
    }else if(frame.type==='process'){
      if(!status||!v||!Number.isSafeInteger(v.pid)||v.pid<1||!Number.isSafeInteger(v.parent)||v.parent<1||
        typeof v.createdFileTime!=='string'||!(identity(v.createdFileTime)||v.createdFileTime==='-1')||
        typeof v.parentCreatedFileTime!=='string'||!(identity(v.parentCreatedFileTime)||v.parentCreatedFileTime==='-1')||
        typeof v.image!=='string'||v.image.length<1||v.image.length>260||!Number.isInteger(v.depth)||v.depth<1||v.depth>16||
        !count(v.firstSeenMs)||!Number.isInteger(v.error)||typeof v.queryOk!=='boolean'||typeof v.isAppContainer!=='boolean'||typeof v.isSandboxed!=='boolean')throw problem('PROCESS_WATCH_PROTOCOL');
      const key=v.pid+':'+v.createdFileTime;
      if(seen.has(key)||seen.size>=16384)throw problem('PROCESS_WATCH_PROTOCOL');
      seen.set(key,v);bindWake();
    }else throw problem('PROCESS_WATCH_PROTOCOL');
  };
  const observer=startNativeProcess({...transport,onLine:line=>{try{onLine(line);}catch(e){fail(e instanceof SafeError?e.code:'PROCESS_WATCH_PROTOCOL');throw e;}},
    maxBytes:8*1024*1024,maxLineBytes:65536,keepStdout:false});
  const timer=setTimeout(()=>{fail('PROCESS_WATCH_INIT_TIMEOUT');observer.stop('PROCESS_WATCH_INIT_TIMEOUT');},expected.initializationMs);
  const lifetime=setTimeout(()=>{fail('PROCESS_WATCH_TIMEOUT');observer.stop('PROCESS_WATCH_TIMEOUT');},expected.timeoutMs);
  const closed=observer.completion.then(result=>{
    if(result.failure||result.exitCode!==0||!result.closed)fail(result.failure==='CLEANUP_UNVERIFIED'?'CLEANUP_UNVERIFIED':'PROCESS_WATCH_FAILED');
    else if(!status)fail('PROCESS_WATCH_NOT_READY');
    else if(!stopping||!complete)fail('PROCESS_WATCH_INTERVAL');
    bindWake();return result;
  });
  const dispose=()=>disposal??=(async()=>{
    clearTimeout(timer);clearTimeout(lifetime);
    observer.stop('PROCESS_WATCH_CLOSED');const result=await closed;
    if(!result.closed||result.failure==='CLEANUP_UNVERIFIED')throw problem('CLEANUP_UNVERIFIED');
    assertUnlinked(expected.stopFile);
    if(fs.existsSync(expected.stopFile))fs.unlinkSync(expected.stopFile);
  })();
  try{
    await Promise.race([ready,failed.then(e=>{throw e;})]);clearTimeout(timer);
    if(error)throw error;
    if(performance.now()>initializationDeadline)throw problem('PROCESS_WATCH_INIT_TIMEOUT');
    // Rows are only ever added, and a Map keeps insertion order: a mark is the number of rows delivered so far.
    const rootChildren=(pid:number,mark:number)=>[...seen.values()].slice(mark).filter(p=>p.pid===pid&&p.parent===expected.rootPid&&p.depth===1);
    return {failed,dispose,spawnMark:()=>seen.size,
      bind:async(pid,mark)=>{
        if(bound||stopping||!Number.isSafeInteger(pid)||pid<1||!Number.isSafeInteger(mark)||mark<0||mark>seen.size)throw problem('PROCESS_WATCH_BIND');
        boundMark=mark;
        const bindDeadline=performance.now()+expected.initializationMs;
        const until=setTimeout(()=>{fail('PROCESS_WATCH_BIND_TIMEOUT');observer.stop('PROCESS_WATCH_BIND_TIMEOUT');},expected.initializationMs);
        try{
          for(;;){
            if(error)throw error;
            if(performance.now()>bindDeadline)throw problem('PROCESS_WATCH_BIND_TIMEOUT');
            const candidates=rootChildren(pid,mark);
            if(candidates.length){
              if(candidates.length!==1||!identity(candidates[0].createdFileTime)||candidates[0].parentCreatedFileTime!==status!.rootCreatedFileTime)throw problem('PROCESS_WATCH_IDENTITY');
              bound=candidates[0];return;
            }
            await new Promise<void>(r=>bindWake=r);
          }
        }finally{clearTimeout(until);}
      },
      finish:async()=>{
        if(error)throw error;
        if(performance.now()>lifetimeDeadline)throw problem('PROCESS_WATCH_TIMEOUT');
        if(stopping)throw problem('PROCESS_WATCH_INTERVAL');stopping=true;
        stopNonce=randomUUID();fs.writeFileSync(expected.stopFile,stopNonce,{flag:'wx'});
        await closed;
        if(error)throw error;
        if(!complete||[...seen.values()].some(p=>p.firstSeenMs>complete!.elapsedMs))throw problem('PROCESS_WATCH_INTERVAL');
        // An empty initialized interval is valid for a generic observer. A session additionally binds its own root.
        if(!bound)return [];
        // A snapshot taken before the spawn can still be delivered after the mark. If an earlier process with the same
        // PID was bound that way, the real command appears later as a second identity: ambiguous, never an empty branch.
        if(rootChildren(bound.pid,boundMark).length!==1)throw problem('PROCESS_WATCH_IDENTITY');
        const branch=new Set([bound.pid+':'+bound.createdFileTime]),selected:WatchedProcess[]=[];
        let changed=true;
        while(changed){changed=false;for(const p of seen.values()){
          const key=p.pid+':'+p.createdFileTime;
          if(branch.has(key))continue;
          if(branch.has(p.parent+':'+p.parentCreatedFileTime)){branch.add(key);selected.push(p);changed=true;}
        }}
        // An unread creation identity cannot silently disappear from the selected branch.
        const branchPids=new Set([bound.pid,...selected.map(p=>p.pid)]);
        if(selected.some(p=>!identity(p.createdFileTime))||[...seen.values()].some(p=>branchPids.has(p.parent)&&!identity(p.parentCreatedFileTime)))throw problem('PROCESS_WATCH_IDENTITY');
        return selected.map(p=>({...p,depth:p.depth-1}));
      }};
  }catch(e){await dispose();throw e;}
}
