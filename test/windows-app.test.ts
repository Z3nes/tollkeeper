// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  WINDOWS_APP_CONFIG_NAME,
  buildDashboardUrl,
  checkNodeAndDependencies,
  findRepoRoot,
  generateAppIconIco,
  readDashboardInstance,
  redactUrlToken,
  removeDashboardInstance,
  waitForDashboardReady,
  writeDashboardInstance,
} from '../src/native/windows-app.ts';

function tmpDir(t:test.TestContext):string {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ao-winapp-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}

function makeFakeRepo(dir:string,withDeps=true):void {
  fs.mkdirSync(path.join(dir,'scripts'),{recursive:true});
  fs.writeFileSync(path.join(dir,'package.json'),JSON.stringify({name:'tollkeeper'}));
  fs.writeFileSync(path.join(dir,'scripts','dashboard.ts'),'// stub');
  if(withDeps){
    fs.mkdirSync(path.join(dir,'node_modules','ajv'),{recursive:true});
    fs.writeFileSync(path.join(dir,'node_modules','ajv','package.json'),'{}');
  }
}

test('findRepoRoot discovers repo from exe dir, parent dist-app dir, or tollkeeper.json config file',t=>{
  const root=tmpDir(t);
  const repo=path.join(root,'repo');
  makeFakeRepo(repo);

  // 1. Exe directly inside repo
  const r1=findRepoRoot(repo);
  assert.equal(r1.ok,true);
  assert.equal(r1.source,'exe-dir');
  assert.equal(r1.repoRoot,repo);

  // 2. Exe inside dist-app child directory
  const distApp=path.join(repo,'dist-app');
  fs.mkdirSync(distApp,{recursive:true});
  const r2=findRepoRoot(distApp);
  assert.equal(r2.ok,true);
  assert.equal(r2.source,'parent-dir');
  assert.equal(r2.repoRoot,repo);

  // 3. Exe placed elsewhere with tollkeeper.json next to it
  const elsewhere=path.join(root,'desktop-copy');
  fs.mkdirSync(elsewhere,{recursive:true});
  fs.writeFileSync(path.join(elsewhere,WINDOWS_APP_CONFIG_NAME),JSON.stringify({repoPath:repo}));
  const r3=findRepoRoot(elsewhere);
  assert.equal(r3.ok,true);
  assert.equal(r3.source,'config-file');
  assert.equal(r3.repoRoot,repo);

  // 4. Missing repo returns actionable Turkish error
  const empty=path.join(root,'empty');
  fs.mkdirSync(empty,{recursive:true});
  const r4=findRepoRoot(empty);
  assert.equal(r4.ok,false);
  assert.match(r4.errorTr??'',/project folder not found|proje klasörü bulunamadı/i);
});

test('checkNodeAndDependencies reports actionable Turkish errors for missing node, old node, and missing node_modules',t=>{
  const root=tmpDir(t);
  const repoNoDeps=path.join(root,'repo-no-deps');
  makeFakeRepo(repoNoDeps,false);

  const missingNode=checkNodeAndDependencies(repoNoDeps,{probeNode:()=>({ok:false,version:null})});
  assert.equal(missingNode.ok,false);
  assert.equal(missingNode.errorCode,'NODE_MISSING');

  const oldNode=checkNodeAndDependencies(repoNoDeps,{probeNode:()=>({ok:true,version:'v20.11.0'})});
  assert.equal(oldNode.ok,false);
  assert.equal(oldNode.errorCode,'NODE_VERSION_UNSUPPORTED');

  const missingDeps=checkNodeAndDependencies(repoNoDeps,{probeNode:()=>({ok:true,version:'v24.14.0'})});
  assert.equal(missingDeps.ok,false);
  assert.equal(missingDeps.errorCode,'DEPS_MISSING');
  assert.match(missingDeps.errorTr??'',/npm install/);

  const repoOk=path.join(root,'repo-ok');
  makeFakeRepo(repoOk,true);
  const ok=checkNodeAndDependencies(repoOk,{probeNode:()=>({ok:true,version:'v24.14.0'})});
  assert.equal(ok.ok,true);
  assert.equal(ok.errorCode,null);
});

test('single-instance state file persists, respects PID ownership on remove, and buildDashboardUrl/redactUrlToken work cleanly',t=>{
  const stateDir=tmpDir(t);
  const url=buildDashboardUrl(45678,'abc+123/xyz');
  assert.equal(url,'http://127.0.0.1:45678/?token=abc%2B123%2Fxyz');
  assert.equal(redactUrlToken(`Ready at ${url} ok`),'Ready at http://127.0.0.1:45678/?token=[REDACTED] ok');
  assert.throws(()=>buildDashboardUrl(0,'tok'),{code:'PORT_INVALID'});
  assert.throws(()=>buildDashboardUrl(8080,'   '),{code:'TOKEN_REQUIRED'});

  writeDashboardInstance(stateDir,{pid:1234,port:45678,url,startedAt:'2026-11-25T12:00:00.000Z'});
  const read=readDashboardInstance(stateDir);
  assert.deepEqual(read,{pid:1234,port:45678,url,startedAt:'2026-11-25T12:00:00.000Z'});

  // Removing with a different PID does not clobber active instance
  removeDashboardInstance(stateDir,9999);
  assert.ok(readDashboardInstance(stateDir));

  // Removing with matching PID cleans up
  removeDashboardInstance(stateDir,1234);
  assert.equal(readDashboardInstance(stateDir),null);
});

test('waitForDashboardReady resolves on health ready, early exit, and timeout',async()=>{
  let calls=0;
  const ready=await waitForDashboardReady(55555,{
    timeoutMs:2000,
    pollIntervalMs:10,
    probe:async()=>{calls++;return {alive:calls>=3,activeRun:false};},
  });
  assert.deepEqual(ready,{ready:true,reason:'ready'});
  assert.equal(calls,3);

  const exited=await waitForDashboardReady(55555,{
    timeoutMs:2000,
    pollIntervalMs:10,
    probe:async()=>({alive:false,activeRun:false}),
    isExited:()=>true,
  });
  assert.deepEqual(exited,{ready:false,reason:'exited'});

  const timedOut=await waitForDashboardReady(55555,{
    timeoutMs:40,
    pollIntervalMs:10,
    probe:async()=>({alive:false,activeRun:false}),
  });
  assert.deepEqual(timedOut,{ready:false,reason:'timeout'});
});

test('generateAppIconIco writes a valid 32x32 32-bit Windows ICO file',t=>{
  const root=tmpDir(t);
  const ico=path.join(root,'app.ico');
  generateAppIconIco(ico);
  const buf=fs.readFileSync(ico);
  assert.equal(buf.readUInt16LE(0),0);
  assert.equal(buf.readUInt16LE(2),1);
  assert.equal(buf.readUInt16LE(4),1);
  assert.equal(buf.readUInt8(6),32);
  assert.equal(buf.readUInt8(7),32);
  assert.equal(buf.readUInt16LE(12),32);
});
