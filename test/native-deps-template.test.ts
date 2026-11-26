// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {setActiveLocale} from '../src/i18n/index.ts';
test.before(()=>setActiveLocale('tr'));
test.after(()=>setActiveLocale('en'));
import type {TestContext} from 'node:test';
import {
  clearDependencyTemplates,
  computeDependencyTemplateKey,
  defenderExclusionHint,
  readValidDependencyTemplate,
} from '../src/native/deps-template.ts';
import {buildRunManifest,parseNativeRunArgs,selectDependencies} from '../src/native/run-project.ts';
import {manifestClean,removeTree} from '../src/native/manifest.ts';
import {installRunDependencies,runDependencyCommand} from '../src/native/project-preparation.ts';
import {formatDependencySummary} from '../src/native/progress.ts';

function tempDir(t:TestContext):string {
  const dir=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'ao-deps-tpl-'));
  t.after(()=>removeTree(dir));
  return dir;
}

function makeFakeTools(root:string):{node:string;git:string;gitRoot:string} {
  const nodeDir=path.join(root,'tools','node');
  const npmBin=path.join(nodeDir,'node_modules','npm','bin');
  const gitRoot=path.join(root,'tools','git');
  const gitBin=path.join(gitRoot,'cmd');
  fs.mkdirSync(npmBin,{recursive:true});
  fs.mkdirSync(gitBin,{recursive:true});
  const node=path.join(nodeDir,'node.exe');
  const git=path.join(gitBin,'git.exe');
  fs.writeFileSync(node,'fake-node');
  fs.writeFileSync(path.join(npmBin,'npm-cli.js'),'// fake npm');
  fs.writeFileSync(git,'fake-git');
  return {node,git,gitRoot};
}

function writeFile(file:string,content:string):void {
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,content,'utf8');
}

test('dependency template builds once, verifies with npm ls, reuses without junctions or build caches, and rebuilds on key change',async t=>{
  const root=tempDir(t);
  const depsRoot=path.join(root,'.state','deps');
  const tools=makeFakeTools(root);
  const plan=selectDependencies(['package.json','package-lock.json']);
  const signal=new AbortController().signal;

  const ws1=path.join(root,'run-1','project');
  writeFile(path.join(ws1,'package.json'),JSON.stringify({name:'demo',dependencies:{pkg:'1.0.0'}}));
  writeFile(path.join(ws1,'package-lock.json'),JSON.stringify({name:'demo',lockfileVersion:3,packages:{'':{version:'1.0.0'}}}));

  const seenCommands:string[]=[];
  const fakeRun=async(req:{args:string[];cwd:string})=>{
    const isLs=req.args.includes('ls')&&req.args.includes('--omit=dev')&&req.args.includes('--depth=0');
    seenCommands.push(isLs?'npm-ls':'npm-ci');
    if(!isLs){
      writeFile(path.join(req.cwd,'node_modules','pkg','index.js'),'module.exports = 1;\n');
      writeFile(path.join(req.cwd,'node_modules','.astro','cache.json'),'{}');
      writeFile(path.join(req.cwd,'node_modules','.vite','deps.json'),'{}');
      writeFile(path.join(req.cwd,'node_modules','.vite-temp','tmp.json'),'{}');
    }
    return {closed:true,exitCode:0,failure:null,durationMs:15,stdout:'',pid:null,outputTail:isLs?'demo@1.0.0':'added 1 package'};
  };

  // Run 1: cold miss -> builds template + verifies with npm ls
  const res1=await installRunDependencies(plan,ws1,path.join(root,'run-1','scratch'),tools.node,tools,signal,{
    depsRoot,
    projectRoot:root,
    projectPath:'C:/Projects/Demo',
    nodeVersion:'v24.14.0',
    managerVersion:'11.3.0',
    platform:'win32',
    run:fakeRun as any,
    pause:async()=>{},
    useRobocopy:process.platform==='win32',
  });
  assert.equal(res1.ok,true);
  assert.equal(res1.templateStatus,'created');
  assert.ok(res1.templateKey);
  assert.deepEqual(seenCommands,['npm-ci','npm-ls']);
  assert.match(formatDependencySummary({manager:'npm',...res1}),/Bağımlılık npm · şablon oluşturuldu · 1 deneme/);
  const marker=readValidDependencyTemplate(depsRoot,res1.templateKey!);
  assert.ok(marker&&marker.verified);

  // Run 2: warm hit -> reuses template without running npm ci or npm ls
  const ws2=path.join(root,'run-2','project');
  writeFile(path.join(ws2,'package.json'),JSON.stringify({name:'demo',dependencies:{pkg:'1.0.0'}}));
  writeFile(path.join(ws2,'package-lock.json'),JSON.stringify({name:'demo',lockfileVersion:3,packages:{'':{version:'1.0.0'}}}));
  const res2=await installRunDependencies(plan,ws2,path.join(root,'run-2','scratch'),tools.node,tools,signal,{
    depsRoot,
    projectRoot:root,
    projectPath:'C:/Projects/Demo',
    nodeVersion:'v24.14.0',
    managerVersion:'11.3.0',
    platform:'win32',
    run:async()=>assert.fail('Should not run npm ci on template hit'),
    pause:async()=>{},
    useRobocopy:process.platform==='win32',
  });
  assert.equal(res2.ok,true);
  assert.equal(res2.templateStatus,'reused');
  assert.equal(res2.templateKey,res1.templateKey);
  assert.match(formatDependencySummary({manager:'npm',...res2}),/Bağımlılık npm · şablon yeniden kullanıldı · \d+ ms/);

  // Verify copied workspace has real files, NO junctions/symlinks, NO hardlinks, and NO .astro/.vite/.vite-temp
  const nm2=path.join(ws2,'node_modules');
  assert.equal(fs.lstatSync(nm2).isSymbolicLink(),false);
  assert.equal(fs.lstatSync(nm2).isDirectory(),true);
  assert.equal(fs.existsSync(path.join(nm2,'pkg','index.js')),true);
  assert.equal(fs.existsSync(path.join(nm2,'.astro')),false);
  assert.equal(fs.existsSync(path.join(nm2,'.vite')),false);
  assert.equal(fs.existsSync(path.join(nm2,'.vite-temp')),false);
  const manifest2=buildRunManifest(ws2);
  assert.equal(manifestClean(manifest2),true,'copied node_modules must contain no links, junctions, or hardlinks');
  assert.deepEqual(manifest2.links,[]);
  assert.deepEqual(manifest2.hardLinked,[]);

  // Run 3: key change (lockfile modified) -> rebuilds a new template
  const ws3=path.join(root,'run-3','project');
  writeFile(path.join(ws3,'package.json'),JSON.stringify({name:'demo',dependencies:{pkg:'2.0.0'}}));
  writeFile(path.join(ws3,'package-lock.json'),JSON.stringify({name:'demo',lockfileVersion:3,packages:{'':{version:'2.0.0'}}}));
  const res3=await installRunDependencies(plan,ws3,path.join(root,'run-3','scratch'),tools.node,tools,signal,{
    depsRoot,
    projectRoot:root,
    projectPath:'C:/Projects/Other',
    nodeVersion:'v24.14.0',
    managerVersion:'11.3.0',
    platform:'win32',
    run:fakeRun as any,
    pause:async()=>{},
    useRobocopy:process.platform==='win32',
  });
  assert.equal(res3.ok,true);
  assert.equal(res3.templateStatus,'created');
  assert.notEqual(res3.templateKey,res1.templateKey);

  // `deps clear --project` removes only matching project's template; without --project removes all
  const clearOne=clearDependencyTemplates({depsRoot,project:'C:/Projects/Demo'});
  assert.equal(clearOne.removed,1);
  assert.equal(clearOne.kept,1);
  assert.equal(readValidDependencyTemplate(depsRoot,res1.templateKey!),null);
  assert.ok(readValidDependencyTemplate(depsRoot,res3.templateKey!));

  const clearAll=clearDependencyTemplates({depsRoot});
  assert.equal(clearAll.removed,1);
  assert.equal(readValidDependencyTemplate(depsRoot,res3.templateKey!),null);
});

test('dependency retry cleans partial node_modules tree before retrying with 2/5/10s backoff and reports Defender hint on final EPERM mkdir failure',async t=>{
  const root=tempDir(t);
  const partialDir=path.join(root,'workspace','node_modules');
  const signal=new AbortController().signal;
  const request={executable:process.execPath,args:[],cwd:path.join(root,'workspace'),env:{},signal,timeoutMs:1000};

  // Succeeds on 3rd attempt after cleaning partial tree before attempts 2 and 3
  const pauses:number[]=[];
  const sawPreexistingPartial:boolean[]=[];
  let attempt=0;
  const okRes=await runDependencyCommand(
    request,
    async()=>{
      attempt++;
      sawPreexistingPartial.push(fs.existsSync(partialDir));
      if(attempt<3){
        writeFile(path.join(partialDir,'half-written','file.js'),'broken');
        return {closed:true,exitCode:1,failure:null,durationMs:10,stdout:'',pid:null,outputTail:'npm error code EPERM\nnpm error syscall mkdir'};
      }
      writeFile(path.join(partialDir,'good','file.js'),'ok');
      return {closed:true,exitCode:0,failure:null,durationMs:10,stdout:'',pid:null,outputTail:'added 5 packages'};
    },
    async ms=>{pauses.push(ms);},
    {partialTreeDir:partialDir,projectRoot:root},
  );
  assert.equal(okRes.ok,true);
  assert.equal(okRes.attempts.length,3);
  assert.deepEqual(pauses,[2000,5000]);
  assert.deepEqual(sawPreexistingPartial,[false,false,false],'partial tree must be removed before each retry');
  assert.equal(okRes.hint,undefined);

  // Fails all 4 attempts -> 3 backoffs (2, 5, 10 s) + Defender exclusion hint
  const failPauses:number[]=[];
  const failRes=await runDependencyCommand(
    request,
    async()=>({closed:true,exitCode:1,failure:null,durationMs:10,stdout:'',pid:null,outputTail:'npm error code EPERM\nnpm error syscall mkdir\nnpm error errno -4048'}),
    async ms=>{failPauses.push(ms);},
    {partialTreeDir:partialDir,projectRoot:root},
  );
  assert.equal(failRes.ok,false);
  assert.equal(failRes.attempts.length,4);
  assert.deepEqual(failPauses,[2000,5000,10000]);
  assert.ok(failRes.hint);
  assert.match(failRes.hint!,/Add-MpPreference -ExclusionPath/);
  assert.match(failRes.hint!,/runs/);
  assert.match(failRes.hint!,/\.state/);
});

test('template key changes when lockfile, node version, npm version, or platform changes, and CLI parses deps clear',()=>{
  const base={lockfileName:'package-lock.json',lockfileContent:'{"v":1}',nodeVersion:'v24.14.0',managerVersion:'11.3.0',platform:'win32'};
  const k0=computeDependencyTemplateKey(base);
  assert.notEqual(computeDependencyTemplateKey({...base,lockfileContent:'{"v":2}'}),k0);
  assert.notEqual(computeDependencyTemplateKey({...base,nodeVersion:'v24.15.0'}),k0);
  assert.notEqual(computeDependencyTemplateKey({...base,managerVersion:'11.4.0'}),k0);
  assert.notEqual(computeDependencyTemplateKey({...base,platform:'linux'}),k0);

  assert.equal(defenderExclusionHint([{outputTail:'npm error code E404'}]),undefined);
  assert.ok(defenderExclusionHint([{outputTail:'EPERM: operation not permitted, mkdir'}]));

  assert.deepEqual(parseNativeRunArgs(['deps','clear']),{kind:'deps',action:'clear'});
  assert.deepEqual(parseNativeRunArgs(['deps','clear','--project','C:/Projects/my-site']),{kind:'deps',action:'clear',project:'C:/Projects/my-site'});
  assert.throws(()=>parseNativeRunArgs(['deps','unknown']),{code:'USAGE'});
});
