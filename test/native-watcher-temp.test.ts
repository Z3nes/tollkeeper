// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

/** Ordinary Host filesystem/PowerShell and mocked compiler interruptions. NEVER starts a provider or MXC. */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import childProcess from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import {createHash} from 'node:crypto';
import {PROJECT} from '../src/config.ts';
import {SafeError} from '../src/security.ts';
import {HostWatcherTemp,WATCHER_SCRIPT_SHA256} from '../src/native/watcher-temp.ts';
import {startProcessWatch} from '../src/native/process-watch.ts';

const script=path.join(PROJECT,'scripts/native-process-watch.ps1'),cache=path.join(PROJECT,'.cache');
const code=(c:string)=>(e:unknown)=>e instanceof SafeError&&e.code===c;
function fixture(){
  const root=fs.mkdtempSync(path.join(cache,'c3b-temp-test-')),scratch=path.join(root,'scratch');fs.mkdirSync(scratch);
  return {root,scratch,allocate:(signal=new AbortController().signal)=>HostWatcherTemp.allocate(script,[scratch],signal)};
}
function removeOwned(root:string){
  assert.equal(path.dirname(root),cache);assert.match(path.basename(root),/^(host-watch-[a-f0-9-]{36}|c3b-temp-test-[\w-]+)(?:-old)?$/);
  assert(!fs.lstatSync(root).isSymbolicLink());fs.rmSync(root,{recursive:true,force:true});
}

test('C3B: watcher pin covers the exact current compilation script bytes',()=>{
  assert.equal(createHash('sha256').update(fs.readFileSync(script)).digest('hex'),WATCHER_SCRIPT_SHA256);
});
test('C3B: per-invocation TEMP is Host allocated, protected, and separate across sessions',{timeout:60000},()=>{
  const f=fixture();let a:HostWatcherTemp|undefined,b:HostWatcherTemp|undefined;
  try{
    a=f.allocate();b=f.allocate();assert.notEqual(a.root,b.root);assert.equal(path.dirname(a.root),cache);
    for(const lease of [a,b]){
      assert(!lease.root.startsWith(f.scratch+path.sep));assert.equal(lease.temp,path.join(lease.root,'temp'));
      assert.equal(fs.readFileSync(lease.script,'utf8'),fs.readFileSync(script,'utf8'));lease.assertIntact();
      const win=process.env.SystemRoot??'C:\\Windows';
      const command='$a=[IO.Directory]::GetAccessControl('+"'"+lease.root.replaceAll("'","''")+"'"+'); [Console]::Write($a.GetSecurityDescriptorSddlForm([Security.AccessControl.AccessControlSections]::Access))';
      const acl=childProcess.execFileSync(path.join(win,'System32/WindowsPowerShell/v1.0/powershell.exe'),['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(command,'utf16le').toString('base64')],{encoding:'utf8',windowsHide:true});
      assert.match(acl,/D:P/);assert.match(acl,/\(D;OICI;FA;;;AC\)/);assert.match(acl,/\(D;OICI;FA;;;S-1-15-2-2\)/);
      assert.match(acl,/\(A;OICI;RC;;;OW\)/);assert(!/;;;(?:WD|AU|BU)\)/.test(acl));
    }
    a.dispose(true);assert(fs.existsSync(b.script));b.dispose(true);
  }finally{if(a&&fs.existsSync(a.root))removeOwned(a.root);if(b&&fs.existsSync(b.root))removeOwned(b.root);removeOwned(f.root);}
});
test('C3B: a writable sandbox ancestor cannot contain the Host compiler area',()=>{
  const f=fixture();try{for(const root of [cache,PROJECT,path.parse(cache).root])assert.throws(()=>HostWatcherTemp.allocate(script,[root],new AbortController().signal),code('PROCESS_WATCH_TEMP_CONFLICT'));}
  finally{removeOwned(f.root);}
});
test('C3B: caller-modified source is rejected before allocation or compilation',()=>{
  const f=fixture(),copy=path.join(f.root,'changed.ps1');fs.copyFileSync(script,copy);fs.appendFileSync(copy,'\nthrow "tampered"');
  try{assert.throws(()=>HostWatcherTemp.allocate(copy,[f.scratch],new AbortController().signal),code('PROCESS_WATCH_SCRIPT_INTEGRITY'));}
  finally{removeOwned(f.root);}
});
for(const kind of ['modified-input','replaced-input','directory-substitution','temp-substitution'] as const)
  test('C3B: unauthorized artifact change fails identity validation: '+kind,{timeout:30000},()=>{
    const f=fixture();let lease:HostWatcherTemp|undefined,old:string|undefined;
    try{
      lease=f.allocate();
      if(kind==='modified-input')fs.appendFileSync(lease.script,'\n# modified by a simulated untrusted actor');
      if(kind==='replaced-input'){const bytes=fs.readFileSync(lease.script);fs.renameSync(lease.script,lease.script+'.old');fs.writeFileSync(lease.script,bytes);}
      if(kind==='directory-substitution'){old=lease.root+'-old';fs.renameSync(lease.root,old);fs.mkdirSync(lease.root);}
      if(kind==='temp-substitution'){fs.renameSync(lease.temp,lease.temp+'.old');fs.mkdirSync(lease.temp);}
      assert.throws(()=>lease!.assertIntact(),code(kind.endsWith('input')?'PROCESS_WATCH_SCRIPT_INTEGRITY':'PROCESS_WATCH_TEMP_IDENTITY'));
      assert.throws(()=>lease!.dispose(true),code('PROCESS_WATCH_TEMP_CLEANUP'));
      assert(fs.existsSync(lease.root),'unverified resources must be retained');
    }finally{if(lease&&fs.existsSync(lease.root))removeOwned(lease.root);if(old&&fs.existsSync(old))removeOwned(old);removeOwned(f.root);}
  });
test('C3B: unsafe aliases and linked inputs are refused without touching the target',()=>{
  const f=fixture(),link=path.join(f.root,'alias');fs.symlinkSync(f.scratch,link,'junction');
  try{
    assert.throws(()=>HostWatcherTemp.allocate(script,[link],new AbortController().signal));
    for(const p of [f.scratch+'.',f.scratch+' ',f.scratch+':stream',path.join(f.root,'SHORT~1')])
      assert.throws(()=>HostWatcherTemp.allocate(script,[p],new AbortController().signal),code('PROCESS_WATCH_TEMP_IDENTITY'));
    assert(fs.statSync(f.scratch).isDirectory());
  }finally{fs.unlinkSync(link);removeOwned(f.root);}
});
test('C3B: unexpected linked output prevents cleanup and preserves its outside target',{timeout:30000},()=>{
  const f=fixture(),outside=path.join(f.root,'sentinel');fs.writeFileSync(outside,'untouched');let lease:HostWatcherTemp|undefined;
  try{lease=f.allocate();fs.symlinkSync(f.root,path.join(lease.temp,'alias'),'junction');
    assert.throws(()=>lease!.dispose(true),code('PROCESS_WATCH_TEMP_CLEANUP'));assert.equal(fs.readFileSync(outside,'utf8'),'untouched');
    fs.unlinkSync(path.join(lease.temp,'alias'));lease.dispose(true);
  }finally{if(lease&&fs.existsSync(lease.root))removeOwned(lease.root);removeOwned(f.root);}
});
test('C3B: unverified compiler closure retains resources and cannot report cleanup success',{timeout:30000},()=>{
  const f=fixture();let lease:HostWatcherTemp|undefined;
  try{lease=f.allocate();assert.throws(()=>lease!.dispose(false),code('CLEANUP_UNVERIFIED'));assert(fs.existsSync(lease.script));lease.dispose(true);lease.dispose(true);}
  finally{if(lease&&fs.existsSync(lease.root))removeOwned(lease.root);removeOwned(f.root);}
});
test('C3B: cleanup IO failure stays visible and only the owned invocation may be retried',{timeout:30000},t=>{
  const f=fixture();let lease:HostWatcherTemp|undefined;
  try{
    lease=f.allocate();const rm=fs.rmSync,m=t.mock.method(fs,'rmSync',((p:any,o:any)=>{if(p===lease!.root)throw Error('injected cleanup denial');return rm(p,o);}) as typeof rm);
    assert.throws(()=>lease!.dispose(true),code('PROCESS_WATCH_TEMP_CLEANUP'));assert(fs.existsSync(lease.root));m.mock.restore();lease.dispose(true);
  }finally{if(lease&&fs.existsSync(lease.root))removeOwned(lease.root);removeOwned(f.root);}
});
test('C3B: ACL inspection failure refuses and retains the invocation',{timeout:30000},t=>{
  const f=fixture();let lease:HostWatcherTemp|undefined;
  try{
    lease=f.allocate();const m=t.mock.method(childProcess,'execFileSync',()=>{throw Error('unreadable ACL');});syncBuiltinESMExports();
    assert.throws(()=>lease!.assertIntact(),code('PROCESS_WATCH_TEMP_ACL'));
    assert.throws(()=>lease!.dispose(true),code('PROCESS_WATCH_TEMP_CLEANUP'));assert(fs.existsSync(lease.root));m.mock.restore();syncBuiltinESMExports();lease.dispose(true);
  }finally{syncBuiltinESMExports();if(lease&&fs.existsSync(lease.root))removeOwned(lease.root);removeOwned(f.root);}
});
test('C3B: a weakened directory ACL is refused even when its path identity is unchanged',{timeout:30000},()=>{
  const f=fixture();let lease:HostWatcherTemp|undefined;
  try{
    lease=f.allocate();const win=process.env.SystemRoot??'C:\\Windows',quoted="'"+lease.temp.replaceAll("'","''")+"'";
    const command='$a=[IO.Directory]::GetAccessControl('+quoted+'); $a.SetAccessRuleProtection($false,$true); [IO.Directory]::SetAccessControl('+quoted+',$a)';
    childProcess.execFileSync(path.join(win,'System32/WindowsPowerShell/v1.0/powershell.exe'),['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(command,'utf16le').toString('base64')],{windowsHide:true,stdio:'pipe'});
    assert.throws(()=>lease!.assertIntact(),code('PROCESS_WATCH_TEMP_ACL'));
    assert.throws(()=>lease!.dispose(true),code('PROCESS_WATCH_TEMP_CLEANUP'));assert(fs.existsSync(lease.script));
  }finally{if(lease&&fs.existsSync(lease.root))removeOwned(lease.root);removeOwned(f.root);}
});
test('C3B: interrupted secure allocation retains partial resources rather than assuming ownership',{timeout:30000},t=>{
  const f=fixture(),run=childProcess.execFileSync;let allocated='';
  const m=t.mock.method(childProcess,'execFileSync',((exe:any,args:any,o:any)=>{
    const spec=JSON.parse(o.env?.TOLLKEEPER_ACL_SPEC??o.input);allocated=spec.root;const output=(run as any)(exe,args,o);throw Error('interrupted after create: '+String(output).length);
  }) as unknown as typeof run);syncBuiltinESMExports();
  try{
    assert.throws(()=>f.allocate(),code('PROCESS_WATCH_TEMP_ACL'));assert(allocated);assert(fs.existsSync(allocated));
    assert.deepEqual(fs.readdirSync(allocated),['temp']);
  }finally{m.mock.restore();syncBuiltinESMExports();if(allocated&&fs.existsSync(allocated))removeOwned(allocated);removeOwned(f.root);}
});
test('C3B: cancellation before allocation performs no filesystem or compiler work',()=>{
  const f=fixture(),controller=new AbortController();controller.abort();
  try{assert.throws(()=>f.allocate(controller.signal),code('CANCELLED'));assert.deepEqual(fs.readdirSync(f.scratch),[]);}
  finally{removeOwned(f.root);}
});
test('C3B: interrupted compilation never establishes readiness and cleans the closed Host resources',{timeout:30000},async t=>{
  const f=fixture(),controller=new AbortController();let invocation='';const children:any[]=[];
  const close=(c:any)=>{if(c.ended)return;c.ended=true;c.emit('close',0);};
  const mock=t.mock.method(childProcess,'spawn',(exe:any,args:any,options:any)=>{
    const c=Object.assign(new EventEmitter(),{pid:77000+children.length,stdin:new PassThrough(),stdout:new PassThrough(),stderr:new PassThrough(),kill:()=>{close(c);return true;}});children.push(c);
    if(String(exe).endsWith('powershell.exe')){invocation=options.cwd;assert.equal(options.env.TEMP,path.join(invocation,'temp'));queueMicrotask(()=>controller.abort());}
    else {assert(String(exe).endsWith('taskkill.exe'));queueMicrotask(()=>{close(children[0]);close(c);});}
    return c as any;
  });syncBuiltinESMExports();
  try{
    await assert.rejects(startProcessWatch({script,scratch:f.scratch,signal:controller.signal,timeoutMs:5000}),code('PROCESS_WATCH_FAILED'));
    assert(invocation);assert(!fs.existsSync(invocation));assert.deepEqual(fs.readdirSync(f.scratch),[]);
  }finally{mock.mock.restore();syncBuiltinESMExports();if(invocation&&fs.existsSync(invocation))removeOwned(invocation);removeOwned(f.root);}
});
