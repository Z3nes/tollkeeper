// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

/** C3-A integration ordering with an in-memory CLI/observer. Never invokes a provider executable. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {PROJECT} from '../src/config.ts';
import {runNativeSession} from '../src/native/session.ts';
import {SafeError} from '../src/security.ts';

for(const mode of ['ready','exit-before-ready','exit-during-session'] as const)test('C3-A session watcher ordering: '+mode,{timeout:20000},async t=>{
  const cache=path.join(PROJECT,'.cache');fs.mkdirSync(cache,{recursive:true});const root=fs.mkdtempSync(path.join(cache,'n6-session-watch-'));
  const workspace=path.join(root,'workspace'),scratch=path.join(root,'scratch');fs.mkdirSync(workspace);fs.mkdirSync(scratch);fs.mkdirSync(path.join(scratch,'temp'));
  const rootTime='134080315234567891',sessionTime='134080315234567892';
  const calls:string[]=[],children:any[]=[],writes:string[]=[];let nonce='',emitWatch:(kind:string,data:any)=>void=()=>{},closed=false;
  const status={rootPid:process.pid,rootCreatedFileTime:rootTime,samples:1,elapsedMs:1,stopped:false,afterStop:false,stopNonce:null};
  const close=(child:any)=>{if(child.ended)return;child.ended=true;child.emit('close',0);};
  const spawnMock=t.mock.method(childProcess,'spawn',(exe:any,args:any)=>{
    const fake=Object.assign(new EventEmitter(),{pid:children.length?424242:424241,stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),
      kill:()=>{close(fake);return true;}});children.push(fake);
    if(String(exe).endsWith('powershell.exe')){
      calls.push('watcher');nonce=args[args.indexOf('-ProtocolNonce')+1];
      emitWatch=(type,data)=>fake.stdout.write(JSON.stringify({version:1,nonce,type,data})+'\n');
      if(mode==='exit-before-ready')queueMicrotask(()=>close(fake));
    }else if(String(exe).endsWith('taskkill.exe')){
      calls.push('cleanup');queueMicrotask(()=>{close(children.find(c=>String(c.pid)===args[1]));close(fake);});
    }else{
      calls.push('command');
      // The root is independently observed before any turn input is delivered.
      queueMicrotask(()=>emitWatch('process',{pid:fake.pid,parent:process.pid,createdFileTime:sessionTime,parentCreatedFileTime:rootTime,image:'codex.exe',depth:1,firstSeenMs:2,
        queryOk:true,isAppContainer:false,isSandboxed:false,error:0}));
      fake.stdin.on('data',d=>{
        writes.push(String(d));
        if(mode==='exit-during-session'){close(children[0]);return;}
        emitWatch('process',{pid:424243,parent:fake.pid,createdFileTime:'134080315234567893',parentCreatedFileTime:sessionTime,image:'node.exe',depth:2,firstSeenMs:3,
          queryOk:true,isAppContainer:true,isSandboxed:true,error:0});
        for(const event of [{type:'thread.started',thread_id:'01a1da7d-1a3d-7dc3-b35e-2bfa84db4329'},{type:'turn.started'},
          {type:'turn.completed',usage:{input_tokens:1,cached_input_tokens:0,output_tokens:1,reasoning_output_tokens:0}}])fake.stdout.write(JSON.stringify(event)+'\n');
        queueMicrotask(()=>close(fake));
      });
    }
    return fake as any;
  });syncBuiltinESMExports();
  const write=fs.writeFileSync;
  t.mock.method(fs,'writeFileSync',((file:any,...args:any[])=>{
    const result=(write as any)(file,...args);
    if(String(file).endsWith('.stop'))queueMicrotask(()=>{
      emitWatch('complete',{...status,samples:3,elapsedMs:4,stopped:true,afterStop:true,stopNonce:String(args[0])});close(children[0]);closed=true;
    });return result;
  }) as typeof write);
  try{
    const operation=runNativeSession({executable:path.join(root,'mock-cli.exe'),model:'gpt-6.1-sol',effort:'low',sandbox:{workspace,scratch,readRoots:[]},pathDirectories:[],
      prompt:'fixture task',timeoutMs:10000,signal:t.signal,mode:{kind:'rehearsal',port:1,cliHome:path.join(scratch,'empty-home')},ephemeral:true,
      observeProcesses:{script:path.join(PROJECT,'scripts/native-process-watch.ps1')}});
    if(mode==='exit-before-ready'){
      await assert.rejects(operation,e=>e instanceof SafeError&&e.code==='PROCESS_WATCH_NOT_READY');assert.deepEqual(calls,['watcher']);assert.deepEqual(writes,[]);
    }else{
      // Deterministically hold the actual integration past the former release timer; readiness is the only release.
      await new Promise(r=>setTimeout(r,2100));assert.deepEqual(calls,['watcher']);assert.deepEqual(writes,[]);
      emitWatch('ready',status);const result=await operation;
      assert.deepEqual(calls.slice(0,2),['watcher','command']);assert.deepEqual(writes,['fixture task']);assert.equal(result.closed,true);
      if(mode==='ready'){
        assert.equal(result.evidence.outcome,'completed');assert(closed);assert.deepEqual(result.processes?.map(p=>[p.image,p.depth,p.parentImage]),[['node.exe',1,'codex.exe']]);
      }else{assert.notEqual(result.evidence.outcome,'completed');assert.equal(result.processes,null);assert(result.evidence.reasons.some(r=>r.startsWith('PROCESS_WATCH_')));}
    }
  }finally{
    spawnMock.mock.restore();syncBuiltinESMExports();assert.equal(path.dirname(root),cache);fs.rmSync(root,{recursive:true,force:true});
  }
});
