// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import {spawn} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {PROJECT} from '../config.ts';

const POWERSHELL_EXE=path.join(process.env.SystemRoot??'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
const KEEP_AWAKE_SCRIPT=path.join(PROJECT,'scripts','keep-awake.ps1');

export interface KeepAwakeHandle {
  active:boolean;
  reason?:string;
  pid?:number|null;
  release:()=>Promise<void>;
}

function unrefStream(stream:unknown):void {
  const s=stream as {unref?:()=>void}|null|undefined;
  try{s?.unref?.();}catch{/* ignore */}
}

/**
 * Prevents Windows system sleep while overnight mode is active using `SetThreadExecutionState`
 * (`ES_CONTINUOUS | ES_SYSTEM_REQUIRED`) inside a small helper child process.
 * Does not touch power plans or system settings, and cleanly releases the helper and all
 * handles/timers on `release()` so the Node event loop settles and exits with code 0.
 */
export async function acquireKeepAwake(options:{scriptPath?:string;startupTimeoutMs?:number}={}):Promise<KeepAwakeHandle> {
  if(process.platform!=='win32'){
    return {active:false,reason:'not-windows',pid:null,release:async()=>{}};
  }
  const script=options.scriptPath??KEEP_AWAKE_SCRIPT;
  if(!fs.existsSync(script)){
    return {active:false,reason:'script-missing',pid:null,release:async()=>{}};
  }

  const child=spawn(
    POWERSHELL_EXE,
    ['-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',script],
    {stdio:['pipe','pipe','ignore'],windowsHide:true},
  );
  child.stdin?.on('error',()=>{/* ignore EPIPE on shutdown */});
  child.stdout?.on('error',()=>{/* ignore stream errors on shutdown */});

  let exited=false;
  child.once('exit',()=>{exited=true;});

  let releasePromise:Promise<void>|null=null;
  const release=():Promise<void>=>{
    if(releasePromise)return releasePromise;
    releasePromise=(async()=>{
      const cleanupStreams=()=>{
        try{child.stdin?.destroy();}catch{/* ignore */}
        try{child.stdout?.destroy();}catch{/* ignore */}
        try{child.unref();}catch{/* ignore */}
      };
      if(exited||child.exitCode!==null||child.killed){
        cleanupStreams();
        return;
      }
      // Keep the child and fallback timer ref'd while waiting for exit so Node never
      // exits the event loop with an unsettled top-level await (exit code 13).
      try{child.ref();}catch{/* ignore */}
      await new Promise<void>(resolve=>{
        let settled=false;
        const finish=()=>{
          if(settled)return;
          settled=true;
          clearTimeout(timer);
          child.off('exit',finish);
          child.off('close',finish);
          child.off('error',finish);
          cleanupStreams();
          resolve();
        };
        const timer=setTimeout(()=>{
          try{child.kill();}catch{/* ignore */}
          finish();
        },3000);
        child.once('exit',finish);
        child.once('close',finish);
        child.once('error',finish);
        try{
          if(child.stdin&&!child.stdin.destroyed){
            child.stdin.end('STOP\n');
          }else{
            child.kill();
          }
        }catch{
          try{child.kill();}catch{/* ignore */}
        }
      });
    })();
    return releasePromise;
  };

  const timeoutMs=options.startupTimeoutMs??8000;
  const active=await new Promise<boolean>(resolve=>{
    let settled=false;
    let buf='';
    const onData=(chunk:Buffer)=>{
      buf+=chunk.toString('utf8');
      if(buf.includes('AWAKE'))done(true);
    };
    const onError=()=>done(false);
    const onExit=()=>done(false);
    const done=(ok:boolean)=>{
      if(settled)return;
      settled=true;
      clearTimeout(timer);
      child.stdout?.off('data',onData);
      child.off('error',onError);
      child.off('exit',onExit);
      resolve(ok);
    };
    const timer=setTimeout(()=>done(false),timeoutMs);
    child.stdout?.on('data',onData);
    child.once('error',onError);
    child.once('exit',onExit);
  });

  if(!active){
    await release();
    return {active:false,reason:'helper-unavailable',pid:null,release:async()=>{}};
  }

  // While running idle, unref the helper so an abrupt crash won't leave Node stuck,
  // while release() explicitly ref()s it until clean shutdown completes.
  child.stdout?.resume();
  unrefStream(child.stdin);
  unrefStream(child.stdout);
  child.unref();

  return {active:true,pid:child.pid??null,release};
}
