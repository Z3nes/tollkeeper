// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

/** C3-A: ordinary disposable processes and in-memory protocol faults only. No provider or qualification probe. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import {randomUUID} from 'node:crypto';
import {PROJECT} from '../src/config.ts';
import {SafeError} from '../src/security.ts';
import {initializeProcessWatch,startProcessWatch} from '../src/native/process-watch.ts';
import {removeTree} from '../src/native/manifest.ts';

const code=(c:string)=>(e:unknown)=>e instanceof SafeError&&e.code===c;
const root=()=>{const base=path.join(PROJECT,'.cache');fs.mkdirSync(base,{recursive:true});return fs.mkdtempSync(path.join(base,'n6-watch-ready-'));};
async function fixture(dir:string,mode:string,delay=0,initializationMs=15000){
  const nonce=randomUUID(),stopFile=path.join(dir,nonce+'.stop');
  return initializeProcessWatch({executable:process.execPath,args:[path.join(PROJECT,'test/fixtures/process-watch-protocol.mjs'),mode,nonce,stopFile,String(process.pid),String(delay)],
    cwd:dir,env:{},signal:new AbortController().signal}, {nonce,stopFile,rootPid:process.pid,initializationMs,timeoutMs:30000});
}
test('C3-A: watcher initialization beyond 1.8 seconds does not release the command before positive readiness',{timeout:30000},async()=>{
  const dir=root();let child:ReturnType<typeof spawn>|undefined;
  try{
    let launched=false;
    const operation=(async()=>{const observer=await fixture(dir,'ready',2400);try{
      launched=true;child=spawn(process.execPath,['-e','process.exit(0)'],{windowsHide:true,stdio:'ignore'});
      const [exit,signal]=await once(child,'close');assert.equal(exit,0);assert.equal(signal,null);
      assert.deepEqual(await observer.finish(),[],'empty is valid only after ready and the final successful snapshot');
    }finally{await observer.dispose();}})();
    await new Promise(r=>setTimeout(r,1900));assert.equal(launched,false);
    await operation;assert.equal(launched,true);
  }finally{child?.kill();removeTree(dir);}
});
for(const [mode,expected] of [['never','PROCESS_WATCH_INIT_TIMEOUT'],['exit','PROCESS_WATCH_NOT_READY'],['array','PROCESS_WATCH_PROTOCOL']] as const)
  test('C3-A: initialization fails closed: '+mode,{timeout:15000},async()=>{
    const dir=root();try{await assert.rejects(fixture(dir,mode,0,mode==='never'?300:5000),code(expected));assert.deepEqual(fs.readdirSync(dir),[]);}
    finally{removeTree(dir);}
  });
test('C3-A: late readiness cannot revive an initialization that timed out',{timeout:15000},async()=>{
  const dir=root();try{await assert.rejects(fixture(dir,'ready',2000,300),code('PROCESS_WATCH_INIT_TIMEOUT'));}
  finally{removeTree(dir);}
});
test('C3-A: late readiness is refused even before a delayed timer callback can run',{timeout:15000},async t=>{
  const dir=root();let now=0;t.mock.method(performance,'now',()=>now);
  try{
    const pending=fixture(dir,'ready',0,5000);now=10000;
    await assert.rejects(pending,code('PROCESS_WATCH_INIT_TIMEOUT'));
  }finally{removeTree(dir);}
});
for(const mode of ['duplicate','premature','no-final-sample'])test('C3-A: ambiguous readiness or missing observation interval cannot be success: '+mode,{timeout:15000},async()=>{
  const dir=root();let observer:Awaited<ReturnType<typeof fixture>>|undefined;
  try{
    // A ready event is provisional: a later duplicate, early exit or invalid final snapshot invalidates the interval.
    try{observer=await fixture(dir,mode);await assert.rejects(observer.finish(),e=>e instanceof SafeError&&/^PROCESS_WATCH_/.test(e.code));}
    catch(e){assert(e instanceof SafeError&&/^PROCESS_WATCH_/.test(e.code));}
  }finally{await observer?.dispose();removeTree(dir);}
});
for(const startupDelayMs of [0,2400])test('C3-A: operational watcher observes the exact real fixture branch after readiness; startup delay '+startupDelayMs,{timeout:60000},async t=>{
  const dir=root(),scratch=path.join(dir,'scratch');fs.mkdirSync(scratch);fs.mkdirSync(path.join(scratch,'temp'));
  let observer:Awaited<ReturnType<typeof startProcessWatch>>|undefined,tree:ReturnType<typeof spawn>|undefined,closed:ReturnType<typeof once>|undefined;
  try{
    const script=path.join(PROJECT,'scripts/native-process-watch.ps1');
    if(startupDelayMs){
      const win=process.env.SystemRoot??'C:\\Windows',nonce=randomUUID(),stopFile=path.join(scratch,nonce+'.stop'),quote=(s:string)=>"'"+s.replaceAll("'","''")+"'";
      observer=await initializeProcessWatch({executable:path.join(win,'System32/WindowsPowerShell/v1.0/powershell.exe'),
        args:['-NoLogo','-NoProfile','-NonInteractive','-InputFormat','None','-Command',`[System.Threading.Thread]::Sleep(${startupDelayMs}); & ${quote(script)} -RootPid ${process.pid} -StopFile ${quote(stopFile)} -MaxSeconds 40 -ProtocolNonce ${quote(nonce)}`],
        cwd:scratch,env:{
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
          TEMP:path.join(scratch,'temp'),TMP:path.join(scratch,'temp'),
        },signal:t.signal},
        {nonce,stopFile,rootPid:process.pid,initializationMs:30000,timeoutMs:45000});
    }else observer=await startProcessWatch({script,scratch,signal:t.signal,timeoutMs:30000});
    const mark=observer.spawnMark(); // C3-A review R-F1: taken before the spawn, as session.ts does
    tree=spawn(process.execPath,[path.join(PROJECT,'test/fixtures/native-process-watch.mjs'),'0'],{windowsHide:true,stdio:['pipe','pipe','ignore']});
    tree.stdin!.on('error',()=>{});closed=once(tree,'close');const lines=createInterface({input:tree.stdout!});
    const [line]=await Promise.race([once(lines,'line',{signal:t.signal}),closed.then(()=>{throw new Error('Fixture exited early');})]);
    const pids=JSON.parse(line) as number[];assert.equal(pids.length,3);
    await observer.bind(tree.pid!,mark);
    const rows=await observer.finish(),nodes=rows.filter(p=>p.image.toLowerCase()==='node.exe');
    assert.deepEqual(nodes.map(p=>p.pid).sort((a,b)=>a-b),pids.slice(1).sort((a,b)=>a-b),JSON.stringify(rows));
    assert.deepEqual(nodes.map(p=>p.depth).sort(),[1,2]);assert(rows.every(p=>p.queryOk&&/^[1-9]\d+$/.test(p.createdFileTime)));
    assert.equal(nodes.find(p=>p.depth===1)!.parent,pids[0]);assert.equal(nodes.find(p=>p.depth===2)!.parent,pids[1]);
    assert(!rows.some(p=>p.pid===process.pid));lines.close();
  }finally{
    await observer?.dispose();
    if(tree){tree.stdin!.end();const timer=setTimeout(()=>tree!.kill(),5000);try{const [exit,signal]=await closed!;assert.equal(exit,0);assert.equal(signal,null);}finally{clearTimeout(timer);}}
    removeTree(dir);
  }
});
