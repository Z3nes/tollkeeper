// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {PROJECT} from '../src/config.ts';
import {SafeError} from '../src/security.ts';
import {R0_PIN} from '../src/r0-sandbox.ts';
import {UpdateChecks,compareVersions,decideDispatch,isQualified,loadRegistry,observeExecutable,parseRegistry,recordLiveAcceptance,recordQualification,revokeVersion,summarizeForCeo} from '../src/providers/versions.ts';
import type {Candidate,DispatchInput,UpdateInfo,VersionRegistry} from '../src/providers/versions.ts';
import type {ProcessRequest,ProcessResult} from '../src/process.ts';

const A='a'.repeat(64),B='b'.repeat(64),C='c'.repeat(64),NOW=Date.parse('2026-12-01T00:00:00.000Z'),DAY=86400000;
const registry=():VersionRegistry=>({schemaVersion:1,providers:{codex:{
  qualified:[{version:'1.0.0',sha256:A,surfaces:['native-exec'],level:'offline',qualifiedAt:'2026-11-01T00:00:00.000Z',evidence:'test'},
    {version:'1.1.0',sha256:B,surfaces:['native-exec','toolless-exec'],level:'offline',qualifiedAt:'2026-11-02T00:00:00.000Z',evidence:'test'}],
  rejected:[{version:'1.3.0',sha256:C,rejectedAt:'2026-11-03T00:00:00.000Z',reason:'sandbox probe failed'}]}}});
const cand=(version:string|null,sha256:string|null,name='x'):Candidate=>({executable:'C:/tools/'+name+'/codex.exe',version,sha256});
const info=(latestVersion:string|null,ok=true,ageMs=0):UpdateInfo=>({provider:'codex',ok,latestVersion,checkedAt:new Date(NOW-ageMs).toISOString()});
const decide=(over:Partial<DispatchInput>)=>decideDispatch({provider:'codex',surface:'native-exec',registry:registry(),candidates:[],update:info('1.1.0'),policy:'auto-qualified',now:NOW,freshnessMs:DAY,...over});
const temp=()=>{fs.mkdirSync(path.join(PROJECT,'.state','tests'),{recursive:true});return fs.mkdtempSync(path.join(PROJECT,'.state','tests','versions-'));};

test('a session starts only on an installed executable whose version AND hash are qualified, newest first',()=>{
  const d=decide({candidates:[cand('1.0.0',A,'old'),cand('1.1.0',B,'new')]});
  assert.deepEqual({action:d.action,reason:d.reason,version:d.version,sha256:d.sha256,executable:d.executable},{action:'start',reason:'QUALIFIED',version:'1.1.0',sha256:B,executable:'C:/tools/new/codex.exe'});
  assert.deepEqual(d.notices,[]);assert.equal(d.pending,null);assert.equal(d.updateCheckDue,false);
  assert.equal(compareVersions('0.10.0','0.9.9'),1);assert.equal(compareVersions('1.2.3','1.2.3'),0);assert.equal(compareVersions('1.2.3','1.10.0'),-1);
});

test('every unusable installation is blocked with a specific reason; nothing falls back to an unqualified binary',()=>{
  const reason=(candidates:Candidate[],surface:DispatchInput['surface']='native-exec',r=registry())=>{const d=decide({candidates,surface,registry:r});assert.equal(d.action,'blocked');assert.equal(d.executable,null);return d.reason;};
  assert.equal(reason([]),'EXECUTABLE_UNAVAILABLE');assert.equal(reason([cand(null,null)]),'EXECUTABLE_UNAVAILABLE');assert.equal(reason([cand('1.1.0',null)]),'EXECUTABLE_UNAVAILABLE');
  assert.equal(reason([cand('1.2.0',C)]),'VERSION_UNQUALIFIED');
  assert.equal(reason([cand('1.1.0',C)]),'HASH_MISMATCH','same version string, different bytes');
  assert.equal(reason([cand('1.3.0',C)]),'VERSION_REJECTED');
  assert.equal(reason([cand('1.0.0',A)],'toolless-exec'),'SURFACE_NOT_QUALIFIED');
  const revoked=registry();revoked.providers.codex!.qualified[1].revoked={at:'2026-11-20T00:00:00.000Z',reason:'regression'};
  assert.equal(reason([cand('1.1.0',B)],'native-exec',revoked),'VERSION_REVOKED');
  assert.equal(reason([cand('1.1.0',B)],'native-exec',{schemaVersion:1,providers:{}}),'VERSION_UNQUALIFIED','an empty registry qualifies nothing');
  assert.equal(decide({provider:'claude',candidates:[cand('1.1.0',B)]}).action,'blocked','qualification is per provider');
});

test('a revoked newer version rolls back to the previous qualified one that is still installed',()=>{
  const revoked=registry();revoked.providers.codex!.qualified[1].revoked={at:'2026-11-20T00:00:00.000Z',reason:'regression'};
  const d=decide({registry:revoked,candidates:[cand('1.0.0',A,'old'),cand('1.1.0',B,'new')]});
  assert.deepEqual({action:d.action,version:d.version},{action:'start',version:'1.0.0'});
});

test('a newer unqualified install never blocks or replaces the qualified one; it becomes out-of-band work',()=>{
  const d=decide({candidates:[cand('1.1.0',B,'kept'),cand('1.2.0',C,'global')]});
  assert.deepEqual({action:d.action,version:d.version},{action:'start',version:'1.1.0'});
  assert.deepEqual(d.notices,[{code:'unqualified-version-installed',version:'1.2.0'}]);assert.deepEqual(d.pending,{kind:'qualify-installed',version:'1.2.0'});
  assert.deepEqual(decide({candidates:[cand('1.1.0',B),cand('1.2.0',C)],policy:'notify'}).pending,{kind:'await-decision',version:'1.2.0'});
  const older=decide({candidates:[cand('1.1.0',B),cand('0.9.0',C)]});assert.deepEqual(older.notices,[]);assert.equal(older.pending,null);
  const only=decide({candidates:[cand('1.2.0',C)]});
  assert.deepEqual({action:only.action,reason:only.reason,pending:only.pending},{action:'blocked',reason:'VERSION_UNQUALIFIED',pending:{kind:'qualify-installed',version:'1.2.0'}});
});

test('release information only informs: newer, rejected, failed and stale checks never change the start decision',()=>{
  const base=[cand('1.1.0',B)];
  const released=decide({candidates:base,update:info('1.2.0')});
  assert.equal(released.action,'start');assert.deepEqual(released.notices,[{code:'newer-version-released',version:'1.2.0'}]);assert.deepEqual(released.pending,{kind:'prepare-release',version:'1.2.0'});
  assert.deepEqual(decide({candidates:base,update:info('1.2.0'),policy:'notify'}).pending,{kind:'await-decision',version:'1.2.0'});
  const rejected=decide({candidates:base,update:info('1.3.0')});
  assert.deepEqual(rejected.notices,[{code:'newer-version-rejected',version:'1.3.0'}]);assert.equal(rejected.pending,null,'a rejected release is not retried');
  const failed=decide({candidates:base,update:info('1.2.0',false)});
  assert.equal(failed.action,'start');assert.deepEqual(failed.notices,[{code:'update-check-failed',version:null}]);assert.equal(failed.pending,null);
  assert.equal(decide({candidates:base,update:null}).action,'start');assert.equal(decide({candidates:base,update:null}).updateCheckDue,true);
  assert.equal(decide({candidates:base,update:info('1.1.0',true,DAY)}).updateCheckDue,true);assert.equal(decide({candidates:base,update:info('1.1.0',true,DAY-1)}).updateCheckDue,false);
  assert.equal(decide({candidates:base,update:info('1.1.0',true,-3600000)}).updateCheckDue,true,'a timestamp from the future is not trusted');
  assert.deepEqual(decide({candidates:base,update:{...info('9.9.9'),provider:'claude'}}).notices,[],'another provider\'s check is ignored');
  assert.deepEqual(decide({candidates:base,update:info('not-a-version')}).notices,[]);
  const both=decide({candidates:[cand('1.1.0',B),cand('1.2.0',C)],update:info('1.4.0')});
  assert.deepEqual(both.pending,{kind:'qualify-installed',version:'1.2.0'},'what is already installed is qualified before anything is fetched');
  assert.deepEqual(decide({candidates:[cand('1.1.0',B),cand('1.2.0',C)],update:info('1.2.0')}).notices,[{code:'unqualified-version-installed',version:'1.2.0'}]);
});

test('a frozen policy starts normally and asks for no checks or updates',()=>{
  const d=decide({candidates:[cand('1.1.0',B),cand('1.2.0',C)],update:null,policy:'frozen'});
  assert.deepEqual({action:d.action,notices:d.notices,pending:d.pending,due:d.updateCheckDue},{action:'start',notices:[],pending:null,due:false});
});

test('the decision is pure and the CEO summary carries only compact facts, never a path or hash',()=>{
  const input:DispatchInput={provider:'codex',surface:'native-exec',registry:registry(),candidates:[cand('1.1.0',B),cand('1.2.0',C)],update:info('1.2.0'),policy:'auto-qualified',now:NOW,freshnessMs:DAY};
  const frozen=JSON.stringify(input),d=decideDispatch(input);
  assert.equal(JSON.stringify(input),frozen);assert.deepEqual(decideDispatch(input),d);
  const summary=summarizeForCeo(d);
  assert.deepEqual(summary,{provider:'codex',surface:'native-exec',status:'ready',reason:'QUALIFIED',activeVersion:'1.1.0',notices:[{code:'unqualified-version-installed',version:'1.2.0'}],pending:{kind:'qualify-installed',version:'1.2.0'}});
  assert(!JSON.stringify(summary).includes('codex.exe')&&!JSON.stringify(summary).includes(B));
});

test('the registry parser is strict and a missing registry qualifies nothing',()=>{
  const bad=(mutate:(r:any)=>void)=>{const r=JSON.parse(JSON.stringify(registry())) as any;mutate(r);assert.throws(()=>parseRegistry(r),(e:unknown)=>e instanceof SafeError&&e.code==='VERSION_REGISTRY_INVALID');};
  assert.deepEqual(parseRegistry(registry()),registry());
  bad(r=>{r.schemaVersion=2;});bad(r=>{r.providers.unknown={qualified:[],rejected:[]};});bad(r=>{delete r.providers.codex.rejected;});
  bad(r=>{r.providers.codex.qualified[0].version='1.0';});bad(r=>{r.providers.codex.qualified[0].sha256=A.toUpperCase();});
  bad(r=>{r.providers.codex.qualified[0].surfaces=[];});bad(r=>{r.providers.codex.qualified[0].surfaces=['shell'];});bad(r=>{r.providers.codex.qualified[0].surfaces=['native-exec','native-exec'];});
  bad(r=>{r.providers.codex.qualified[0].qualifiedAt='yesterday';});bad(r=>{r.providers.codex.qualified[0].evidence='';});
  bad(r=>{r.providers.codex.qualified[0].revoked={at:'2026-11-20T00:00:00.000Z'};});bad(r=>{r.providers.codex.rejected[0].reason=5;});
  bad(r=>{r.providers.codex.qualified.push({...r.providers.codex.qualified[0]});});bad(r=>{r.providers.codex.rejected.push({...r.providers.codex.qualified[0],rejectedAt:'2026-11-03T00:00:00.000Z',reason:'x'});});
  for(const v of [null,[],'x',{schemaVersion:1},{schemaVersion:1,providers:[]}])assert.throws(()=>parseRegistry(v),SafeError);
  const dir=temp();
  try{
    assert.deepEqual(loadRegistry(dir),{schemaVersion:1,providers:{}});
    fs.mkdirSync(path.join(dir,'.state'),{recursive:true});
    fs.writeFileSync(path.join(dir,'.state','provider-versions.json'),'{broken');assert.throws(()=>loadRegistry(dir),(e:unknown)=>e instanceof SafeError&&e.code==='VERSION_REGISTRY_INVALID');
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('the shipped registry is valid and preserves the original R0 pin exactly',t=>{
  const shipped=loadRegistry(PROJECT),codex=shipped.providers.codex;
  if(!codex){t.skip('clean checkout has no local .state/provider-versions.json');return;}
  const r0=codex.qualified.find(q=>q.version===R0_PIN.version)!;
  assert.equal(r0.sha256,R0_PIN.sha256);assert(r0.surfaces.includes('r0-dynamic-tools')&&!r0.revoked);
  assert.equal(decideDispatch({provider:'codex',surface:'r0-dynamic-tools',registry:shipped,candidates:[cand(R0_PIN.version,R0_PIN.sha256)],update:null,policy:'frozen',now:NOW,freshnessMs:DAY}).action,'start');
  // Qualification for the R0 surface must not leak to the native Worker surface, which has no accepted run yet.
  assert.deepEqual(r0.surfaces,['r0-dynamic-tools']);
  // Any native-surface entry is either model-free ("offline") or carries its own live acceptance evidence.
  for(const q of codex.qualified.filter(q=>q.surfaces.includes('native-exec')))assert(q.level==='offline'&&(q.liveSurfaces??[]).every(l=>l.evidence.length>0),q.version);
});

test('observing an executable keeps only a strict version and the file hash, and never throws',async()=>{
  const dir=temp();
  try{
    const exe=path.join(dir,'tool.exe');fs.writeFileSync(exe,'binary-bytes');
    const calls:ProcessRequest[]=[];
    const runner=(out:Partial<ProcessResult>,side?:()=>void)=>async(req:ProcessRequest):Promise<ProcessResult>=>{calls.push(req);side?.();return {stdout:'',stderr:'',exitCode:0,durationMs:1,...out};};
    const sha=(await observeExecutable(exe,dir,{runner:runner({stdout:'codex-cli 0.169.0\n'})})).sha256;
    assert.match(sha!,/^[a-f0-9]{64}$/);assert.deepEqual(calls[0].args,['--version']);assert.equal(calls[0].cwd,dir);
    assert.equal((await observeExecutable(exe,dir,{runner:runner({stdout:'tool 2.1.322 (build abc) see https://x/9.9.9.9\n'})})).version,'2.1.322');
    assert.equal((await observeExecutable(exe,dir,{runner:runner({stderr:'v1.5.6'})})).version,'1.5.6');
    assert.deepEqual(await observeExecutable(exe,dir,{runner:runner({stdout:'1.2.3',exitCode:1})}),{executable:exe,version:null,sha256:sha});
    assert.deepEqual(await observeExecutable(exe,dir,{runner:runner({stdout:'no version here 1.2'})}),{executable:exe,version:null,sha256:sha});
    assert.deepEqual(await observeExecutable(exe,dir,{runner:async()=>{throw new SafeError('TIMEOUT','x');}}),{executable:exe,version:null,sha256:null});
    assert.deepEqual(await observeExecutable(path.join(dir,'missing.exe'),dir,{runner:runner({stdout:'1.2.3'})}),{executable:path.join(dir,'missing.exe'),version:null,sha256:null});
    assert.deepEqual(await observeExecutable('relative.exe',dir,{runner:runner({stdout:'1.2.3'})}),{executable:'relative.exe',version:null,sha256:null});
    const swapped=await observeExecutable(exe,dir,{runner:runner({stdout:'1.2.3'},()=>fs.writeFileSync(exe,'replaced-during-check'))});
    assert.equal(swapped.version,null,'a binary replaced during inspection is not reported as a known version');
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('update checks are cached, deduplicated, tolerant of failure and silent without a source',async()=>{
  const dir=temp();
  try{
    let now=NOW,calls=0,answer:string|Error='1.2.0';
    const release=()=>new Promise<void>(r=>setTimeout(r,20));
    const checks=new UpdateChecks(path.join(dir,'cache'),{codex:async()=>{calls++;await release();if(answer instanceof Error)throw answer;return answer;}},()=>now);
    assert.equal(await new UpdateChecks(path.join(dir,'none')).refresh('codex',{freshnessMs:DAY}),null);assert(!fs.existsSync(path.join(dir,'none')),'no source: nothing contacted, nothing written');
    const [a,b,c]=await Promise.all([checks.refresh('codex',{freshnessMs:DAY}),checks.refresh('codex',{freshnessMs:DAY}),checks.refresh('codex',{freshnessMs:DAY})]);
    assert.equal(calls,1,'simultaneous requests share one lookup');assert.deepEqual(a,{provider:'codex',ok:true,latestVersion:'1.2.0',checkedAt:new Date(NOW).toISOString()});assert.deepEqual(b,a);assert.deepEqual(c,a);
    now+=DAY-1;await checks.refresh('codex',{freshnessMs:DAY});assert.equal(calls,1,'fresh cache: no lookup');
    assert.deepEqual(await new UpdateChecks(path.join(dir,'cache'),{},()=>now).refresh('codex',{freshnessMs:DAY}),a,'another instance reads the shared cache');
    now+=1;answer=new Error('offline');
    const failed=await checks.refresh('codex',{freshnessMs:DAY,retryMs:60000});
    assert.equal(calls,2);assert.deepEqual({ok:failed!.ok,latestVersion:failed!.latestVersion},{ok:false,latestVersion:'1.2.0'},'a failure keeps the last known version');
    now+=59999;await checks.refresh('codex',{freshnessMs:DAY,retryMs:60000});assert.equal(calls,2,'failures are not retried immediately');
    now+=1;answer='<html>1.9.9</html>';
    assert.equal((await checks.refresh('codex',{freshnessMs:DAY,retryMs:60000}))!.ok,false,'untrusted output that is not a bare version is a failed check');assert.equal(calls,3);
    now+=60000;answer=' 1.3.0\n';assert.equal((await checks.refresh('codex',{freshnessMs:DAY,retryMs:60000}))!.latestVersion,'1.3.0');
    // Another process holds the lock: use the cache instead of waiting or contacting the source again.
    now+=DAY;fs.writeFileSync(path.join(dir,'cache','codex.json.lock'),'');const held=calls;
    assert.equal((await checks.refresh('codex',{freshnessMs:DAY}))!.latestVersion,'1.3.0');assert.equal(calls,held);
    const old=new Date(Date.now()-300000);fs.utimesSync(path.join(dir,'cache','codex.json.lock'),old,old);answer='1.4.0';
    assert.equal((await checks.refresh('codex',{freshnessMs:DAY}))!.latestVersion,'1.4.0','a lock left by a dead process is taken over');
    assert(!fs.existsSync(path.join(dir,'cache','codex.json.lock')));
    fs.writeFileSync(path.join(dir,'cache','codex.json'),'{"provider":"codex","ok":true,"latestVersion":"../../x","checkedAt":"2026-12-01T00:00:00.000Z"}');
    assert.equal(checks.read('codex'),null,'a tampered cache entry is ignored');
    assert.equal(await checks.refresh('claude',{freshnessMs:DAY}),null);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});

test('a caller may require live-proven qualification; offline entries then block with a specific reason',()=>{
  const d=decide({candidates:[cand('1.1.0',B)],minimumLevel:'live'});
  assert.deepEqual({action:d.action,reason:d.reason},{action:'blocked',reason:'LEVEL_INSUFFICIENT'});
  const live=registry();live.providers.codex!.qualified[1].level='live';
  assert.equal(decide({registry:live,candidates:[cand('1.0.0',A),cand('1.1.0',B)],minimumLevel:'live'}).version,'1.1.0');
});

test('a live acceptance proves one surface of an already qualified binary and nothing else',()=>{
  fs.mkdirSync(path.join(PROJECT,'.state','tests'),{recursive:true});const dir=fs.mkdtempSync(path.join(PROJECT,'.state','tests','live-'));
  try{
    const live=(over:Record<string,unknown>={})=>recordLiveAcceptance(dir,'codex',{version:'1.0.0',sha256:A,surface:'native-exec',acceptedAt:'2026-12-02T00:00:00.000Z',evidence:'docs/x.json',...over} as any);
    const refused=(e:unknown)=>e instanceof SafeError&&e.code==='VERSION_NOT_FOUND';
    assert.throws(()=>live(),refused,'an unknown binary is never qualified by a live run');
    recordQualification(dir,'codex',{version:'1.0.0',sha256:A,surfaces:['toolless-exec'],level:'offline',qualifiedAt:'2026-12-01T00:00:00.000Z',evidence:'e'});
    assert.throws(()=>live(),refused,'the surface must already be qualified');assert.throws(()=>live({sha256:B}),refused);
    recordQualification(dir,'codex',{version:'1.0.0',sha256:A,surfaces:['native-exec'],level:'offline',qualifiedAt:'2026-12-01T00:00:00.000Z',evidence:'e'});
    assert(!isQualified(loadRegistry(dir),'codex','native-exec','1.0.0',A,'live'));
    live();live();
    const registry=loadRegistry(dir),entry=registry.providers.codex!.qualified[0];
    assert.deepEqual(entry.liveSurfaces,[{surface:'native-exec',acceptedAt:'2026-12-02T00:00:00.000Z',evidence:'docs/x.json'}]);assert.equal(entry.level,'offline');
    assert(isQualified(registry,'codex','native-exec','1.0.0',A,'live'));assert(!isQualified(registry,'codex','toolless-exec','1.0.0',A,'live'),'the other surface stays offline');
    assert.equal(decideDispatch({provider:'codex',surface:'native-exec',registry,candidates:[cand('1.0.0',A)],update:null,policy:'frozen',now:NOW,freshnessMs:DAY,minimumLevel:'live'}).action,'start');
    assert.equal(decideDispatch({provider:'codex',surface:'toolless-exec',registry,candidates:[cand('1.0.0',A)],update:null,policy:'frozen',now:NOW,freshnessMs:DAY,minimumLevel:'live'}).reason,'LEVEL_INSUFFICIENT');
    revokeVersion(dir,'codex','1.0.0','regression','2026-12-03T00:00:00.000Z');
    assert(!isQualified(loadRegistry(dir),'codex','native-exec','1.0.0',A,'live'));assert.throws(()=>live({surface:'toolless-exec'}),refused);
    const bad=JSON.parse(fs.readFileSync(path.join(dir,'.state','provider-versions.json'),'utf8'));delete bad.providers.codex.qualified[0].revoked;bad.providers.codex.qualified[0].liveSurfaces=[{surface:'r0-dynamic-tools',acceptedAt:'2026-12-02T00:00:00.000Z',evidence:'x'}];
    assert.throws(()=>parseRegistry(bad),SafeError,'a live surface that is not a qualified surface is invalid');
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
