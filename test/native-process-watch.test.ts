// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

/**
 * The Host's process watcher (scripts/native-process-watch.ps1) must keep seeing every real descendant of a session
 * while ignoring parent links that are provably stale (a child created before the process its parent id now names).
 * The stale case cannot be produced on demand — it needs Windows to reuse an exited parent's id — so this test is the
 * positive control: a real child and grandchild are still reported, with their depth, and nothing outside the tree is.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {createInterface} from 'node:readline';
import type {TestContext} from 'node:test';
import {PROJECT} from '../src/config.ts';
import {removeTree} from '../src/native/manifest.ts';

const win=process.env.SystemRoot??'C:\\Windows';
async function observeTree(t:TestContext,startupDelayMs=0){
  const base=path.join(PROJECT,'.state','tests');fs.mkdirSync(base,{recursive:true});const root=fs.mkdtempSync(path.join(base,'watch-'));
  const stop=path.join(root,'stop');
  const tree=spawn(process.execPath,[path.join(PROJECT,'test','fixtures','native-process-watch.mjs'),'0'],{stdio:['pipe','pipe','ignore'],windowsHide:true});
  const treeClosed=once(tree,'close'),lines=createInterface({input:tree.stdout});
  tree.stdin.on('error',()=>{});
  let watcher:ReturnType<typeof spawn>|undefined,watcherClosed:ReturnType<typeof once>|undefined;
  try{
    const [line]=await Promise.race([once(lines,'line',{signal:t.signal}),treeClosed.then(()=>{throw new Error('Fixture exited before readiness');})]);
    const pids=JSON.parse(line) as number[];assert.equal(pids.length,3);assert.equal(pids[0],tree.pid);
    const script=path.join(PROJECT,'scripts','native-process-watch.ps1'),quote=(s:string)=>"'"+s.replaceAll("'","''")+"'";
    const invocation=startupDelayMs?['-Command',`Start-Sleep -Milliseconds ${startupDelayMs}; & ${quote(script)} -RootPid ${tree.pid} -StopFile ${quote(stop)} -MaxSeconds 1`]:
      ['-File',script,'-RootPid',String(tree.pid),'-StopFile',stop,'-MaxSeconds','1'];
    watcher=spawn(path.join(win,'System32','WindowsPowerShell','v1.0','powershell.exe'),['-NoLogo','-NoProfile','-NonInteractive',...invocation],{windowsHide:true});
    watcherClosed=once(watcher,'close');
    let out='',stderrBytes=0;watcher.stdout!.on('data',d=>out+=d);watcher.stderr!.on('data',d=>stderrBytes+=d.length);
    // Watch's own clock starts AFTER Add-Type. No external timer may stop it before its first snapshot.
    const [code,signal]=await once(watcher,'close',{signal:t.signal});
    assert.equal(code,0,`Watcher failed (${stderrBytes} stderr bytes)`);assert.equal(signal,null);assert(!fs.existsSync(stop));
    const seen=JSON.parse(out) as {pid:number;parent:number;image:string;depth:number;queryOk:boolean}[];
    const nodes=seen.filter(s=>s.image.toLowerCase()==='node.exe');
    assert.deepEqual(nodes.map(s=>s.depth).sort(),[1,2],JSON.stringify(seen));
    assert.deepEqual(nodes.map(s=>s.pid).sort((a,b)=>a-b),pids.slice(1).sort((a,b)=>a-b));
    assert.equal(nodes.find(s=>s.depth===1)!.parent,tree.pid);
    assert.equal(nodes.find(s=>s.depth===2)!.parent,nodes.find(s=>s.depth===1)!.pid);
    const watcherPid=watcher.pid;
    assert(!seen.some(s=>s.pid===process.pid||s.pid===watcherPid),'processes outside the tree are not reported');
  }finally{
    try{
      if(watcher&&watcher.exitCode===null&&watcher.signalCode===null)watcher.kill();
      if(watcherClosed)await watcherClosed;
    }finally{
      // EOF cascades through the fixture; each parent waits for its own child handle to close. No PID-based tree kill.
      tree.stdin.end();const cleanup=setTimeout(()=>tree.kill(),5000);
      try{const [code,signal]=await treeClosed;assert.equal(code,0,'Fixture tree must close cooperatively');assert.equal(signal,null);}
      finally{clearTimeout(cleanup);lines.close();assert.equal(path.dirname(root),base);removeTree(root);}
    }
  }
}
test('the process watcher reports a real child and grandchild of the root, and nothing outside it',{skip:process.platform!=='win32',timeout:30000},async t=>{
  await observeTree(t);
});
test('the process watcher sees the same tree after startup exceeds the former stop and fixture lifetimes',{skip:process.platform!=='win32',timeout:30000},async t=>{
  // Cross ALL former deadlines (stop 4.5 s; descendants 6/6.5 s; root 7 s), before invoking the unchanged watcher.
  await observeTree(t,8000);
});
