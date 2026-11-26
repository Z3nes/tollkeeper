// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {PROJECT} from '../src/config.ts';
import {SafeError} from '../src/security.ts';
import {inventoryToolchain} from '../src/native/toolchain.ts';
import {buildManifest,manifestClean,removeTree} from '../src/native/manifest.ts';
import {prepareWorkspace} from '../src/native/workspace.ts';
import {verifyWorkspace,writeDelivery} from '../src/native/verification.ts';
import type {VerifyOptions} from '../src/native/verification.ts';

const FIXTURE=path.join(PROJECT,'test','fixtures','native-target');
const SOLUTION=JSON.parse(fs.readFileSync(path.join(PROJECT,'test','fixtures','native-target.solution.json'),'utf8')) as {path:string;content:string};
const sha=(d:string|Buffer)=>createHash('sha256').update(d).digest('hex');
const code=(c:string)=>(e:unknown)=>e instanceof SafeError&&e.code===c;
const temp=()=>{fs.mkdirSync(path.join(PROJECT,'.state','tests'),{recursive:true});return fs.mkdtempSync(path.join(PROJECT,'.state','tests','native-ws-'));};
const within=async(body:(root:string)=>Promise<void>|void)=>{const root=temp();try{await body(root);}finally{removeTree(root);}};
const write=(file:string,data:string)=>{fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,data);};
// Host Git for building test repositories. Tests that need it are skipped, by name, where Git is not installed.
const scratch=temp();
const [gitTool]=await inventoryToolchain(['git'],{pathValue:process.env.PATH??'',pathExt:process.env.PATHEXT??'.COM;.EXE;.BAT;.CMD',scratch,runner:async()=>({stdout:'git version 2.0.0',stderr:'',exitCode:0,durationMs:1})});
removeTree(scratch);
const GIT=gitTool.kind==='executable'&&gitTool.realPath?path.resolve(gitTool.realPath):null;
const git=(cwd:string,...args:string[])=>{const r=spawnSync(GIT!,['-c','user.name=t','-c','user.email=t@local','-c','core.autocrlf=false','-c','commit.gpgsign=false',...args],{cwd,encoding:'utf8',env:{...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:path.join(cwd,'..','gitconfig-none'),GIT_TERMINAL_PROMPT:'0'}});
  assert.equal(r.status,0,'git '+args.join(' ')+': '+r.stderr);return r.stdout;};
const repository=(root:string,name:string)=>{const dir=path.join(root,name);fs.cpSync(FIXTURE,dir,{recursive:true});git(dir,'init','-q');git(dir,'add','-A');git(dir,'commit','-q','-m','initial');return dir;};

test('a manifest lists what is on disk and reports links, hard links and special roots instead of following them',()=>within(root=>{
  const ws=path.join(root,'ws'),outside=path.join(root,'outside');
  write(path.join(ws,'b.txt'),'b');write(path.join(ws,'a','z.txt'),'z');write(path.join(ws,'a','A.txt'),'upper');write(path.join(outside,'secret.txt'),'secret');
  fs.symlinkSync(outside,path.join(ws,'a','link'),'junction');fs.linkSync(path.join(ws,'b.txt'),path.join(ws,'b-hard.txt'));
  const m=buildManifest(ws);
  assert.deepEqual(m.files.map(f=>f.path),['a/A.txt','a/z.txt','b-hard.txt','b.txt'],'code-unit order, independent of enumeration');
  assert.deepEqual(m.files.find(f=>f.path==='a/z.txt'),{path:'a/z.txt',sha256:sha('z'),bytes:1});
  assert.deepEqual(m.links,['a/link']);assert.deepEqual(m.hardLinked.sort(),['b-hard.txt','b.txt']);assert.equal(m.gitState,null);assert.equal(manifestClean(m),false);
  assert(!m.files.some(f=>f.path.includes('secret')),'the junction target is never read');
  fs.unlinkSync(path.join(ws,'a','link'));fs.unlinkSync(path.join(ws,'b-hard.txt'));
  const clean=buildManifest(ws);assert.equal(manifestClean(clean),true);assert.equal(clean.totalBytes,7);
  assert.equal(buildManifest(ws.toUpperCase()).rootAliased,true,'a root given under another spelling is flagged');
  assert.throws(()=>buildManifest(path.join(root,'missing')),code('MANIFEST_ROOT_INVALID'));
  fs.symlinkSync(ws,path.join(root,'ws-link'),'junction');
  try{assert.throws(()=>buildManifest(path.join(root,'ws-link')),code('MANIFEST_ROOT_INVALID'));}finally{fs.unlinkSync(path.join(root,'ws-link'));}
  assert.throws(()=>buildManifest(ws,{maxFiles:2,maxBytes:1e9,maxDepth:64}),code('MANIFEST_LIMIT'));assert.throws(()=>buildManifest(ws,{maxFiles:99,maxBytes:3,maxDepth:64}),code('MANIFEST_LIMIT'));
  assert.throws(()=>buildManifest(ws,{maxFiles:99,maxBytes:1e9,maxDepth:0}),code('MANIFEST_LIMIT'));
}));

test('the root .git directory is one state hash that any change alters; nested .git entries stay visible as files',()=>within(root=>{
  const ws=path.join(root,'ws');write(path.join(ws,'x.txt'),'x');write(path.join(ws,'.git','config'),'[core]');write(path.join(ws,'.git','hooks','sample'),'s');write(path.join(ws,'sub','.git','config'),'nested');
  const m=buildManifest(ws);
  assert.deepEqual(m.files.map(f=>f.path),['sub/.git/config','x.txt']);assert.match(m.gitState!,/^[a-f0-9]{64}$/);
  write(path.join(ws,'.git','hooks','pre-commit'),'evil');assert.notEqual(buildManifest(ws).gitState,m.gitState);fs.unlinkSync(path.join(ws,'.git','hooks','pre-commit'));
  assert.equal(buildManifest(ws).gitState,m.gitState);
  fs.appendFileSync(path.join(ws,'.git','config'),'x');assert.notEqual(buildManifest(ws).gitState,m.gitState);
}));

test('removing a Host tree never follows a junction out of it',()=>within(root=>{
  const tree=path.join(root,'tree'),outside=path.join(root,'outside');write(path.join(tree,'deep','f.txt'),'f');write(path.join(outside,'keep.txt'),'keep');
  fs.symlinkSync(outside,path.join(tree,'deep','escape'),'junction');
  removeTree(tree);
  assert(!fs.existsSync(tree));assert.equal(fs.readFileSync(path.join(outside,'keep.txt'),'utf8'),'keep');
  removeTree(tree);
}));

// A file held open without FILE_SHARE_DELETE, as a scanner or indexer may hold a just-written file, until the holder ends.
const POWERSHELL=path.join(process.env.SystemRoot??'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
async function holdWithoutShareDelete(file:string,ms:number){
  const child=spawn(POWERSHELL,['-NoProfile','-NonInteractive','-Command',"$f=[System.IO.File]::Open($env:HELD_FILE,'Open','Read','ReadWrite');[Console]::Out.WriteLine('open');[System.Threading.Thread]::Sleep("+ms+');$f.Close()'],
    {env:{SystemRoot:process.env.SystemRoot,HELD_FILE:file},stdio:['ignore','pipe','ignore'],windowsHide:true});
  const ended=new Promise<void>(resolve=>child.once('close',()=>resolve()));
  await Promise.race([once(child.stdout!,'data'),ended.then(()=>{throw new Error('the holder ended before it opened the file');})]);
  return {ended,stop:()=>{child.kill();return ended;}};
}
test('removing a Host tree outlasts a brief foreign handle that does not share delete, and gives up at its deadline',{skip:process.platform==='win32'?false:'Windows sharing semantics'},()=>within(async root=>{
  const tree=path.join(root,'tree'),file=path.join(tree,'deep','held.txt');write(file,'x');write(path.join(tree,'other.txt'),'y');
  // Measured on Node 24.14.0: fs.rmSync fails here at once and does not apply its own maxRetries; removeTree must not.
  const brief=await holdWithoutShareDelete(file,600);
  removeTree(tree,{retryMs:25_000});assert(!fs.existsSync(tree));await brief.ended;
  write(file,'x');const long=await holdWithoutShareDelete(file,20000);
  try{
    const started=Date.now();assert.throws(()=>removeTree(tree,{retryMs:300}),(e:any)=>e.code==='EPERM');
    assert(Date.now()-started<5000,'bounded by its deadline');assert(fs.existsSync(file),'nothing is reported removed that is not');
  }finally{await long.stop();}
  removeTree(tree);assert(!fs.existsSync(tree));
}));

test('a directory without Git becomes a snapshot with a Host baseline, and the original is never given a repository',{skip:GIT?false:'git is not installed'},()=>within(async root=>{
  const source=path.join(root,'source');fs.cpSync(FIXTURE,source,{recursive:true});const before=JSON.stringify(buildManifest(source));
  const p=await prepareWorkspace({source,runRoot:path.join(root,'run'),git:GIT});
  assert.deepEqual({mode:p.mode,state:p.sourceState,repo:p.hasRepository},{mode:'snapshot',state:'no-git',repo:true});
  assert.deepEqual(p.baseline.files,buildManifest(source).files);assert.equal(manifestClean(p.baseline),true);
  assert(!fs.existsSync(path.join(source,'.git')),'Git is never initialized in the original');assert.equal(JSON.stringify(buildManifest(source)),before);
  assert.equal(git(p.workspace,'log','--oneline').trim().split('\n').length,1);assert.equal(git(p.workspace,'status','--porcelain').trim(),'');
  for(const d of ['home','temp','out','codex-home'])assert(fs.statSync(path.join(p.scratch,d)).isDirectory());
  p.dispose();p.dispose();assert(!fs.existsSync(p.runRoot));
  const bare=await prepareWorkspace({source,runRoot:path.join(root,'run2'),git:null});
  assert.equal(bare.hasRepository,false);assert.equal(bare.baseline.gitState,null);bare.dispose();
}));

test('a clean repository is cloned with history but without hooks, local configuration or a link back',{skip:GIT?false:'git is not installed'},()=>within(async root=>{
  const source=repository(root,'source');write(path.join(source,'.gitignore'),'deps/\n');git(source,'add','.gitignore');git(source,'commit','-q','-m','ignore');
  write(path.join(source,'.git','hooks','pre-commit'),'#!/bin/sh\nexit 1\n');git(source,'config','user.signingkey','SECRET-LOCAL-VALUE');write(path.join(source,'deps','lib.txt'),'prepared dependency');
  const before=JSON.stringify(buildManifest(source));
  const p=await prepareWorkspace({source,runRoot:path.join(root,'run'),git:GIT,carry:['deps','absent']});
  assert.deepEqual({mode:p.mode,state:p.sourceState},{mode:'clone',state:'git-clean'});
  assert.equal(git(p.workspace,'log','--oneline').trim().split('\n').length,2,'history is available');assert.equal(git(p.workspace,'remote').trim(),'');
  assert(!fs.existsSync(path.join(p.workspace,'.git','hooks','pre-commit')));assert(!fs.readFileSync(path.join(p.workspace,'.git','config'),'utf8').includes('SECRET-LOCAL-VALUE'));
  assert.equal(fs.readFileSync(path.join(p.workspace,'deps','lib.txt'),'utf8'),'prepared dependency','an ignored dependency directory is carried on request');
  assert.equal(JSON.stringify(buildManifest(source)),before,'the original, including its .git, is byte-identical');
  p.dispose();
}));

test('a dirty tree is copied as it is, uncommitted work included, without the original history',{skip:GIT?false:'git is not installed'},()=>within(async root=>{
  const source=repository(root,'source');write(path.join(source,'wip.txt'),'uncommitted');fs.appendFileSync(path.join(source,'README.md'),'\nlocal edit\n');
  const before=JSON.stringify(buildManifest(source));
  const p=await prepareWorkspace({source,runRoot:path.join(root,'run'),git:GIT,exclude:['test']});
  assert.deepEqual({mode:p.mode,state:p.sourceState},{mode:'snapshot',state:'git-dirty'});
  assert.equal(fs.readFileSync(path.join(p.workspace,'wip.txt'),'utf8'),'uncommitted');assert(fs.readFileSync(path.join(p.workspace,'README.md'),'utf8').endsWith('local edit\n'));
  assert(!fs.existsSync(path.join(p.workspace,'test')),'an excluded top-level entry is not copied');
  assert.equal(git(p.workspace,'log','--format=%s').trim(),'baseline');assert.equal(JSON.stringify(buildManifest(source)),before);
  p.dispose();
}));

test('preparation refuses links, overlap, reuse and unsafe options, and leaves nothing behind',()=>within(async root=>{
  const source=path.join(root,'source'),outside=path.join(root,'outside');fs.cpSync(FIXTURE,source,{recursive:true});write(path.join(outside,'s.txt'),'s');
  const attempt=(over:Record<string,unknown>,expected:string,runRoot=path.join(root,'run'))=>assert.rejects(prepareWorkspace({source,runRoot,git:null,...over} as any),code(expected));
  await attempt({source:path.join(root,'missing')},'WORKSPACE_SOURCE_INVALID');await attempt({},'WORKSPACE_OVERLAP',path.join(source,'run'));await attempt({source:root},'WORKSPACE_OVERLAP');
  for(const bad of ['..','.git','a/b','x:y',''])await attempt({carry:[bad]},'WORKSPACE_OPTION_INVALID');
  await attempt({exclude:['.GIT']},'WORKSPACE_OPTION_INVALID');
  fs.mkdirSync(path.join(root,'existing'));await attempt({},'WORKSPACE_EXISTS',path.join(root,'existing'));
  fs.symlinkSync(outside,path.join(source,'src','link'),'junction');
  try{await attempt({},'WORKSPACE_LINK_DENIED');assert(!fs.existsSync(path.join(root,'run')),'a failed preparation removes its run directory');}
  finally{fs.unlinkSync(path.join(source,'src','link'));}
  fs.symlinkSync(source,path.join(root,'source-link'),'junction');
  try{await attempt({source:path.join(root,'source-link')},'WORKSPACE_SOURCE_INVALID');}finally{fs.unlinkSync(path.join(root,'source-link'));}
  assert.equal(fs.readFileSync(path.join(outside,'s.txt'),'utf8'),'s');
}));

const scope={paths:['src/**'],deletePaths:[],maxFiles:10,maxTotalBytes:100000};
async function staged(root:string,act:(workspace:string)=>void,run:VerifyOptions['run'],over:Partial<VerifyOptions['spec']>={}){
  const source=path.join(root,'source');fs.cpSync(FIXTURE,source,{recursive:true});
  const p=await prepareWorkspace({source,runRoot:path.join(root,'run'),git:null});write(path.join(p.workspace,'.git','config'),'[host]');
  const baseline=buildManifest(p.workspace);act(p.workspace);
  const verification=await verifyWorkspace({workspace:p.workspace,baseline,executable:'C:\\unused\\codex.exe',sandbox:{workspace:p.workspace,scratch:p.scratch,readRoots:[]},pathDirectories:[],signal:new AbortController().signal,run,
    spec:{scope,commands:[{id:'unit-tests',argv:[process.execPath,'--test'],expectExit:0,timeoutMs:60000}],...over}});
  return {p,verification};
}
const fixIt=(ws:string)=>fs.writeFileSync(path.join(ws,...SOLUTION.path.split('/')),SOLUTION.content);
const pass=async()=>({exitCode:0,failure:null,durationMs:1});

test('verification accepts exactly an in-scope change whose Host command passed',()=>within(async root=>{
  let ran=0;const {verification:v}=await staged(root,fixIt,async()=>{ran++;return {exitCode:0,failure:null,durationMs:1};});
  assert.deepEqual({passed:v.passed,reasons:v.reasons,repo:v.repositoryUnchanged,stable:v.stableDuringVerification},{passed:true,reasons:[],repo:true,stable:true});
  assert.deepEqual(v.changes.accepted.map(c=>[c.path,c.kind,c.afterSha256]),[[SOLUTION.path,'modify',sha(SOLUTION.content)]]);assert.equal(ran,1);
  assert.deepEqual(v.commands.map(c=>[c.id,c.exitCode,c.passed]),[['unit-tests',0,true]]);
}));

test('verification rejects structural violations without running anything in the workspace',()=>within(async root=>{
  const outside=path.join(root,'outside');write(path.join(outside,'s.txt'),'s');
  const cases:[string,(ws:string)=>void,string][]=[
    ['links',ws=>{fixIt(ws);fs.symlinkSync(outside,path.join(ws,'src','escape'),'junction');},'WORKSPACE_LINKS'],
    ['hard link',ws=>{fixIt(ws);fs.linkSync(path.join(ws,'README.md'),path.join(ws,'src','alias.mjs'));},'WORKSPACE_HARDLINKS'],
    ['repository',ws=>{fixIt(ws);fs.appendFileSync(path.join(ws,'.git','config'),'\n[evil]');},'REPOSITORY_CHANGED'],
    ['hook',ws=>{fixIt(ws);write(path.join(ws,'.git','hooks','pre-commit'),'x');},'REPOSITORY_CHANGED'],
    ['scope',ws=>{fixIt(ws);fs.appendFileSync(path.join(ws,'README.md'),'x');},'CHANGES_REJECTED'],
    ['test edit',ws=>{fs.appendFileSync(path.join(ws,'test','duration.test.mjs'),'\n');},'CHANGES_REJECTED'],
    ['delete',ws=>{fixIt(ws);fs.unlinkSync(path.join(ws,'src','padding.mjs'));},'CHANGES_REJECTED'],
    ['nested repository',ws=>{fixIt(ws);write(path.join(ws,'src','.git','config'),'x');},'CHANGES_REJECTED'],
    ['nothing',()=>{},'NO_CHANGES']];
  for(const [label,act,expected] of cases){
    const sub=path.join(root,label.replace(' ','-'));fs.mkdirSync(sub);let ran=0;
    const {p,verification:v}=await staged(sub,act,async()=>{ran++;return {exitCode:0,failure:null,durationMs:1};});
    assert.equal(v.passed,false,label);assert(v.reasons.includes(expected),label+': '+v.reasons.join(','));assert.equal(ran,0,label+': no Host command runs in an unacceptable workspace');
    assert.throws(()=>writeDelivery(path.join(sub,'delivery'),p.workspace,v),code('DELIVERY_DENIED'));
    for(const link of ['src/escape'])try{fs.unlinkSync(path.join(p.workspace,link));}catch{}
  }
  assert.equal(fs.readFileSync(path.join(outside,'s.txt'),'utf8'),'s');
}));

test('verification fails on a failing, timed-out or workspace-altering Host command, and tolerates added caches',()=>within(async root=>{
  const sub=(n:string)=>{const d=path.join(root,n);fs.mkdirSync(d);return d;};
  const failed=await staged(sub('a'),fixIt,async()=>({exitCode:1,failure:null,durationMs:1}));
  assert.deepEqual(failed.verification.reasons,['COMMAND_FAILED:unit-tests']);
  const timed=await staged(sub('b'),fixIt,async()=>({exitCode:null,failure:'TIMEOUT',durationMs:1}));assert.deepEqual(timed.verification.reasons,['COMMAND_FAILED:unit-tests']);
  const zeroButStopped=await staged(sub('c'),fixIt,async()=>({exitCode:0,failure:'OUTPUT_LIMIT',durationMs:1}));assert.equal(zeroButStopped.verification.passed,false);
  let ws='';const tampering=await staged(sub('d'),w=>{ws=w;fixIt(w);},async()=>{fs.appendFileSync(path.join(ws,'src','index.mjs'),'// changed by the test run\n');return {exitCode:0,failure:null,durationMs:1};});
  assert.deepEqual(tampering.verification.reasons,['WORKSPACE_CHANGED_DURING_VERIFICATION']);
  const removing=await staged(sub('e'),w=>{ws=w;fixIt(w);},async()=>{fs.unlinkSync(path.join(ws,'README.md'));return {exitCode:0,failure:null,durationMs:1};});
  assert.deepEqual(removing.verification.reasons,['WORKSPACE_CHANGED_DURING_VERIFICATION']);
  const caching=await staged(sub('f'),w=>{ws=w;fixIt(w);},async()=>{write(path.join(ws,'.cache','result.json'),'{}');return {exitCode:0,failure:null,durationMs:1};});
  assert.equal(caching.verification.passed,true);assert.equal(caching.verification.filesAddedByVerification,1);
  for(const commands of [[{id:'Bad Id',argv:[process.execPath],expectExit:0,timeoutMs:5000}],[{id:'a',argv:['node'],expectExit:0,timeoutMs:5000}],[{id:'a',argv:[process.execPath],expectExit:0,timeoutMs:1}],
    [{id:'a',argv:[process.execPath],expectExit:0,timeoutMs:5000},{id:'a',argv:[process.execPath],expectExit:0,timeoutMs:5000}]])
    await assert.rejects(staged(sub('g'+Math.random().toString(36).slice(2)),fixIt,pass,{commands}),code('VERIFICATION_SPEC_INVALID'));
}));

test('a delivery is exactly the verified files, checked again as they are copied',()=>within(async root=>{
  const {p,verification:v}=await staged(root,ws=>{fixIt(ws);write(path.join(ws,'src','added.mjs'),'export const added = 1;\n');},pass);
  const d=writeDelivery(path.join(root,'delivery'),p.workspace,v);
  assert.deepEqual({files:d.files,deletions:d.deletions},{files:2,deletions:0});
  assert.equal(fs.readFileSync(path.join(d.directory,'files',...SOLUTION.path.split('/')),'utf8'),SOLUTION.content);
  const recorded=fs.readFileSync(path.join(d.directory,'changes.json'),'utf8');assert.equal(sha(recorded),d.changesSha256);assert.deepEqual(JSON.parse(recorded).changes.map((c:any)=>c.path),['src/added.mjs',SOLUTION.path]);
  assert.throws(()=>writeDelivery(path.join(root,'delivery'),p.workspace,v),code('DELIVERY_EXISTS'));
  fs.appendFileSync(path.join(p.workspace,'src','added.mjs'),'// changed after verification\n');
  assert.throws(()=>writeDelivery(path.join(root,'delivery2'),p.workspace,v),code('DELIVERY_CHANGED'));
}));
