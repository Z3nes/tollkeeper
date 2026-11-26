// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
/**
 * Process transport for native sessions and host verification commands: direct executable, no shell, bounded streams,
 * line delivery, and a tree shutdown whose completion is observed rather than assumed.
 */
import path from 'node:path';
import {spawn} from 'node:child_process';
import {StringDecoder} from 'node:string_decoder';
import {SafeError} from '../security.ts';

export interface NativeProcessOptions {
  executable:string;args:string[];cwd:string;env:NodeJS.ProcessEnv;signal:AbortSignal;
  input?:string;onLine?:(line:string)=>void;
  /** Opt-in for project commands only. Protocol callers keep their existing line transport. */
  onOutput?:(stream:'stdout'|'stderr',chunk:Buffer)=>void;
  /** Optional stderr chunk observer that does not suppress stdout collection. */
  onStderr?:(chunk:Buffer)=>void;
  /** Input is written only after this resolves, so an observer can attach before the process starts working. */
  deferInput?:Promise<void>;
  /** Total stdout+stderr bytes before the process is stopped. Native event streams carry command output, so this is large. */
  maxBytes?:number;
  /** One line longer than this is a protocol failure, not something to buffer without bound. */
  maxLineBytes?:number;
  /** Keep stdout in memory (bounded by maxBytes). Off when lines are consumed by onLine. */
  keepStdout?:boolean;
  /** Windows-only: pass args verbatim to CreateProcess without Node's CRT quoting (for cmd.exe /d /s /c). */
  windowsVerbatimArguments?:boolean;
}
export interface NativeProcessResult {
  exitCode:number|null;
  /** null: the process ended by itself. Otherwise a fixed host code: CANCELLED, TIMEOUT, OUTPUT_LIMIT, LINE_LIMIT, PROTOCOL_ERROR, SPAWN_FAILED, CLEANUP_UNVERIFIED. */
  failure:string|null;
  stdout:string;durationMs:number;pid:number|null;
  /** True only when the host saw the process close. After a forced stop this is what "the tree is gone" rests on. */
  closed:boolean;
}
export function startNativeProcess(options:NativeProcessOptions):{pid:number|null;completion:Promise<NativeProcessResult>;stop:(code:string)=>void} {
  const {executable,args,cwd,env,signal}=options,maxBytes=options.maxBytes??64*1024*1024,maxLine=options.maxLineBytes??16*1024*1024;
  if(!path.isAbsolute(executable)||/\.(cmd|bat|ps1)$/i.test(executable))throw new SafeError('SHELL_DENIED',t("errors.SHELL_DENIED"));
  if(signal.aborted)throw new SafeError('CANCELLED',t("errors.CANCELLED"));
  const started=Date.now(),win=process.env.SystemRoot??'C:\\Windows';
  const child=spawn(executable,args,{cwd,env,shell:false,windowsHide:true,stdio:['pipe','pipe','pipe'],detached:process.platform!=='win32',
    ...(options.windowsVerbatimArguments?{windowsVerbatimArguments:true}:{})});
  let bytes=0,stdout='',pending='',failure:string|null=null,closed=false,settled=false,exit:number|null=null;
  const decoder=new StringDecoder('utf8');
  let resolve!:(r:NativeProcessResult)=>void;const completion=new Promise<NativeProcessResult>(r=>resolve=r);
  const settle=()=>{if(settled)return;settled=true;signal.removeEventListener('abort',abort);resolve({exitCode:exit,failure,stdout,durationMs:Date.now()-started,pid:child.pid??null,closed});};
  const kill=()=>new Promise<void>(done=>{
    if(!child.pid){child.kill();done();return;}
    if(process.platform==='win32'){
      const killer=spawn(path.join(win,'System32','taskkill.exe'),['/PID',String(child.pid),'/T','/F'],{shell:false,windowsHide:true,stdio:'ignore'});
      killer.once('error',()=>{child.kill();done();});killer.once('close',()=>done());
    }else{try{process.kill(-child.pid,'SIGKILL');}catch{child.kill('SIGKILL');}done();}
  });
  const stop=(code:string)=>{
    if(failure||closed)return;failure=code;
    void kill().then(async()=>{
      const deadline=Date.now()+6000;while(!closed&&Date.now()<deadline)await new Promise(r=>setTimeout(r,20));
      if(!closed){failure='CLEANUP_UNVERIFIED';child.unref();child.stdout.destroy();child.stderr.destroy();child.stdin.destroy();settle();}
    });
  };
  const abort=()=>stop('CANCELLED');signal.addEventListener('abort',abort,{once:true});
  const deliver=(line:string)=>{if(options.onLine&&!failure)try{options.onLine(line);}catch(e){stop(e instanceof SafeError?e.code:'PROTOCOL_ERROR');}};
  child.stdout.on('data',(data:Buffer)=>{
    bytes+=data.length;if(bytes>maxBytes){stop('OUTPUT_LIMIT');return;}
    if(options.onOutput){options.onOutput('stdout',data);return;}
    const text=decoder.write(data);if(options.keepStdout)stdout+=text;pending+=text;
    let index:number;while((index=pending.indexOf('\n'))>=0){const line=pending.slice(0,index);pending=pending.slice(index+1);deliver(line);}
    if(pending.length>maxLine)stop('LINE_LIMIT');
  });
  child.stderr.on('data',(data:Buffer)=>{
    bytes+=data.length;if(bytes>maxBytes){stop('OUTPUT_LIMIT');return;}
    options.onOutput?.('stderr',data);
    options.onStderr?.(data);
  });
  child.on('error',()=>{failure??='SPAWN_FAILED';closed=true;settle();});
  child.on('close',code=>{closed=true;exit=code;pending+=decoder.end();if(pending.trim())deliver(pending);settle();});
  child.stdin.on('error',()=>{});
  if(options.deferInput)void options.deferInput.then(()=>{if(!closed&&!failure&&!signal.aborted)child.stdin.end(options.input??'');})
    .catch(e=>stop(e instanceof SafeError?e.code:'PROTOCOL_ERROR'));
  else child.stdin.end(options.input??'');
  return {pid:child.pid??null,completion,stop};
}
/** Runs to completion under a deadline. A timeout is a fixed failure code, and the tree is stopped before this returns. */
export async function runNativeProcess(options:NativeProcessOptions&{timeoutMs:number}):Promise<NativeProcessResult> {
  const deadline=AbortSignal.timeout(options.timeoutMs),p=startNativeProcess({...options,signal:AbortSignal.any([options.signal,deadline])});
  const onDeadline=()=>p.stop('TIMEOUT');deadline.addEventListener('abort',onDeadline,{once:true});
  try{return await p.completion;}finally{deadline.removeEventListener('abort',onDeadline);}
}
