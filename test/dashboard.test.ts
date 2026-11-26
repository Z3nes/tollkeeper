// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type {TestContext} from 'node:test';
import {PROJECT,defaults} from '../src/config.ts';
import type {QuotaSnapshot} from '../src/types.ts';
import {inspectApplyRun,sha256} from '../src/native/apply.ts';
import {countPendingQueueItems,startDashboardServer} from '../src/native/dashboard.ts';
import type {DashboardServerHandle} from '../src/native/dashboard.ts';
import {
  escapeHtml,
  extractApplyRunIds,
  formatSseEvent,
  parseProgressMeta,
  progressMetaFromEvent,
  renderMarkdownHtml,
  renderUnifiedDiffHtml,
} from '../src/native/dashboard-render.ts';
import {hashFile,removeTree} from '../src/native/manifest.ts';
import {encodeProgressEvent} from '../src/native/progress.ts';
import type {ProgressEvent} from '../src/native/progress.ts';
import {setActiveLocale} from '../src/i18n/index.ts';
import {addQueueItem,listQueueItems,reorderQueueItems,updateQueueItem} from '../src/native/overnight-queue.ts';
import type {RunOptions} from '../src/native/run-project.ts';

const FIXTURE=path.join(PROJECT,'test','fixtures','native-target');
const BASE_NOW=Date.parse('2026-11-22T10:00:00.000Z');

function scratch(t:TestContext):string {
  const cache=path.join(PROJECT,'.cache');
  fs.mkdirSync(cache,{recursive:true});
  const root=fs.mkdtempSync(path.join(cache,'dashboard-test-'));
  t.after(()=>removeTree(root));
  return root;
}

function rawRequest(options:{
  port:number;
  method?:string;
  path:string;
  headers?:Record<string,string>;
  body?:string;
}):Promise<{status:number;headers:http.IncomingHttpHeaders;body:string}> {
  return new Promise((resolve,reject)=>{
    const req=http.request({
      host:'127.0.0.1',
      port:options.port,
      method:options.method??'GET',
      path:options.path,
      headers:options.headers,
    },res=>{
      const chunks:Buffer[]=[];
      res.on('data',(c:Buffer)=>chunks.push(c));
      res.on('end',()=>resolve({
        status:res.statusCode??0,
        headers:res.headers,
        body:Buffer.concat(chunks).toString('utf8'),
      }));
    });
    req.on('error',reject);
    if(options.body!==undefined)req.write(options.body);
    req.end();
  });
}

function snap(provider:string,primaryUsed:number,secondaryUsed:number):QuotaSnapshot {
  const iso=new Date(BASE_NOW).toISOString();
  return {
    provider:provider as QuotaSnapshot['provider'],
    capturedAt:iso,
    updatedAt:iso,
    status:'ok',
    source:'oauth',
    windows:[
      {id:'primary',usedPercent:primaryUsed,resetsAt:new Date(BASE_NOW+3*3600_000).toISOString(),windowMinutes:300,informational:false},
      {id:'secondary',usedPercent:secondaryUsed,resetsAt:new Date(BASE_NOW+5*86400_000).toISOString(),windowMinutes:10080,informational:false},
    ],
  };
}

function authedPost(handle:DashboardServerHandle,reqPath:string,payload:unknown) {
  return rawRequest({
    port:handle.port,
    method:'POST',
    path:reqPath,
    headers:{
      Host:`127.0.0.1:${handle.port}`,
      Origin:handle.origin,
      'X-Dashboard-Token':handle.token,
      'Content-Type':'application/json',
    },
    body:JSON.stringify(payload),
  });
}

function authedGet(handle:DashboardServerHandle,reqPath:string) {
  return rawRequest({
    port:handle.port,
    method:'GET',
    path:reqPath,
    headers:{
      Host:`127.0.0.1:${handle.port}`,
      'X-Dashboard-Token':handle.token,
    },
  });
}

// ---------------------------------------------------------------- 1. Pure helpers: HTML escaping, diff/markdown rendering, SSE formatting, progress parser

test('diff rendering and markdown rendering strictly escape HTML and SSE frames format cleanly',()=>{
  assert.equal(escapeHtml(`<script>alert("x" & 'y')</script>`),'&lt;script&gt;alert(&quot;x&quot; &amp; &#39;y&#39;)&lt;/script&gt;');

  const maliciousPatch=[
    'diff --git a/src/xss.js b/src/xss.js',
    '--- a/src/xss.js',
    '+++ b/src/xss.js',
    '@@ -1,2 +1,2 @@',
    '-const a = "<img src=x onerror=alert(1)>";',
    '+const a = "<script>evil()</script>";',
    ' const ok = 1 & 2;',
  ].join('\n');
  const diffHtml=renderUnifiedDiffHtml(maliciousPatch);
  assert.doesNotMatch(diffHtml,/<script>/i);
  assert.doesNotMatch(diffHtml,/<img /i);
  assert.match(diffHtml,/class="diff-line diff-file"/);
  assert.match(diffHtml,/class="diff-line diff-hunk"/);
  assert.match(diffHtml,/class="diff-line diff-del"/);
  assert.match(diffHtml,/class="diff-line diff-add"/);
  assert.match(diffHtml,/&lt;script&gt;evil\(\)&lt;\/script&gt;/);
  assert.match(diffHtml,/&lt;img src=x onerror=alert\(1\)&gt;/);

  const md=[
    '# Gece Özeti — <script>bad()</script>',
    '- **Hedef:** `<b>bold</b>` ve <img src=x>',
    '- **Uygulama komutu:** `npm start -- apply 2026-11-22T10-00-02-006Z-Z4D1mS`',
  ].join('\n');
  const mdHtml=renderMarkdownHtml(md);
  assert.doesNotMatch(mdHtml,/<script>/i);
  assert.doesNotMatch(mdHtml,/<img /i);
  assert.match(mdHtml,/<h1>Gece Özeti — &lt;script&gt;bad\(\)&lt;\/script&gt;<\/h1>/);
  assert.match(mdHtml,/<code>&lt;b&gt;bold&lt;\/b&gt;<\/code>/);
  assert.deepEqual(extractApplyRunIds(md),['2026-11-22T10-00-02-006Z-Z4D1mS']);

  const frame=formatSseEvent('progress\r\nInjected: bad',{line:'a\nb',ok:true},'42\nfoo');
  assert.equal(frame,'id: 42foo\nevent: progressInjected: bad\ndata: {"line":"a\\nb","ok":true}\n\n');
  const textFrame=formatSseEvent('msg','line1\nline2');
  assert.equal(textFrame,'event: msg\ndata: line1\ndata: line2\n\n');

  assert.deepEqual(parseProgressMeta('[00:05] CEO planlıyor (codex/gpt-6.1-sol/medium)'),{
    phase:'CEO planlıyor (codex/gpt-6.1-sol/medium)',
    role:'ceo',provider:'codex',model:'gpt-6.1-sol',effort:'medium',
  });
  assert.deepEqual(parseProgressMeta('[00:18] Worker çalışıyor (claude/sonnet/low, görev fix-duration)'),{
    phase:'Worker çalışıyor (claude/sonnet/low, görev fix-duration)',
    role:'worker',provider:'claude',model:'sonnet',effort:'low',taskKey:'fix-duration',
  });
  assert.deepEqual(parseProgressMeta('[00:44] Sağlayıcı geçişi (reviewer): claude → codex (QUOTA_RESERVE_PROTECTED)'),{
    phase:'Sağlayıcı geçişi (reviewer): claude → codex (QUOTA_RESERVE_PROTECTED)',
    providerSwitch:{role:'reviewer',from:'claude',to:'codex',code:'QUOTA_RESERVE_PROTECTED'},
  });
});

// ---------------------------------------------------------------- 2. Security: token, Origin, Host, Referer, no CORS, cookie bootstrap

test('dashboard binds 127.0.0.1 random port, rejects missing/bad token, bad Origin/Host/OPTIONS, and issues HttpOnly SameSite=Strict cookie',async t=>{
  const root=scratch(t);
  const handle=await startDashboardServer({
    projectRoot:PROJECT,
    runsRoot:path.join(root,'runs','native'),
    overnightRunsRoot:path.join(root,'runs','overnight'),
    queueStateDir:path.join(root,'state'),
    recentProjectsStore:path.join(root,'projects.json'),
    loadConfig:()=>defaults,
  });
  t.after(()=>handle.close());

  assert.equal(handle.host,'127.0.0.1');
  assert.ok(handle.port>0);
  assert.ok(handle.token.length>=32);

  // Missing token -> 401
  const noTok=await rawRequest({port:handle.port,path:'/api/state',headers:{Host:`127.0.0.1:${handle.port}`}});
  assert.equal(noTok.status,401);
  assert.equal(noTok.headers['access-control-allow-origin'],undefined);

  // Wrong token -> 401
  const badTok=await rawRequest({port:handle.port,path:'/api/state',headers:{Host:`127.0.0.1:${handle.port}`,'X-Dashboard-Token':'wrong-token'}});
  assert.equal(badTok.status,401);

  // Bad Host (DNS rebinding) -> 403
  const badHost=await rawRequest({port:handle.port,path:'/api/state',headers:{Host:'evil.example:80','X-Dashboard-Token':handle.token}});
  assert.equal(badHost.status,403);

  // Bad Origin -> 403
  const badOrigin=await rawRequest({
    port:handle.port,method:'POST',path:'/api/queue/clear',
    headers:{Host:`127.0.0.1:${handle.port}`,Origin:'http://evil.example','X-Dashboard-Token':handle.token},
    body:'{}',
  });
  assert.equal(badOrigin.status,403);

  // Missing Origin on POST -> 403
  const noOriginPost=await rawRequest({
    port:handle.port,method:'POST',path:'/api/queue/clear',
    headers:{Host:`127.0.0.1:${handle.port}`,'X-Dashboard-Token':handle.token},
    body:'{}',
  });
  assert.equal(noOriginPost.status,403);

  // Bad Referer -> 403
  const badRef=await rawRequest({
    port:handle.port,path:'/api/state',
    headers:{Host:`127.0.0.1:${handle.port}`,Referer:'https://evil.example/page','X-Dashboard-Token':handle.token},
  });
  assert.equal(badRef.status,403);

  // OPTIONS rejected (no CORS) -> 405
  const optRes=await rawRequest({
    port:handle.port,method:'OPTIONS',path:'/api/state',
    headers:{Host:`127.0.0.1:${handle.port}`},
  });
  assert.equal(optRes.status,405);
  assert.equal(optRes.headers['access-control-allow-origin'],undefined);

  // Bootstrap URL with valid token -> 302 + HttpOnly SameSite=Strict cookie
  const boot=await rawRequest({
    port:handle.port,path:`/?token=${handle.token}`,
    headers:{Host:`127.0.0.1:${handle.port}`},
  });
  assert.equal(boot.status,302);
  assert.equal(boot.headers.location,'/');
  const setCookie=String(boot.headers['set-cookie']?.[0]??'');
  assert.match(setCookie,/ao_dash_token=/);
  assert.match(setCookie,/HttpOnly/i);
  assert.match(setCookie,/SameSite=Strict/i);
  const cookieHeader=setCookie.split(';')[0];

  // Subsequent GET / and GET /app.js with cookie succeed
  const page=await rawRequest({port:handle.port,path:'/',headers:{Host:`127.0.0.1:${handle.port}`,Cookie:cookieHeader}});
  assert.equal(page.status,200);
  assert.match(page.body,/Tollkeeper/);
  assert.match(page.body,/New task|Run/);
  const js=await rawRequest({port:handle.port,path:'/app.js',headers:{Host:`127.0.0.1:${handle.port}`,Cookie:cookieHeader}});
  assert.equal(js.status,200);
  assert.match(js.body,/EventSource/);
});

// ---------------------------------------------------------------- 3. GET never triggers side effects & confirm required for live/apply/install/uninstall/overnight

test('GET never triggers side effects and confirm:true is strictly required for live, overnight, install, uninstall, and apply',async t=>{
  const root=scratch(t);
  let called=0;
  const handle=await startDashboardServer({
    projectRoot:PROJECT,
    runsRoot:path.join(root,'runs','native'),
    overnightRunsRoot:path.join(root,'runs','overnight'),
    queueStateDir:path.join(root,'state'),
    recentProjectsStore:path.join(root,'projects.json'),
    loadConfig:()=>defaults,
    runProject:async()=>{called++;throw new Error('should not run');},
    runOvernight:async()=>{called++;throw new Error('should not run');},
    scheduler:{
      status:()=>({installed:false,taskName:'AgentOrchestrator-Overnight',fields:null,summaryLines:[]}),
      install:()=>{called++;return {ok:true,taskName:'AgentOrchestrator-Overnight',summaryLines:[]};},
      uninstall:()=>{called++;return {ok:true,taskName:'AgentOrchestrator-Overnight',summaryLines:[]};},
    },
    apply:{
      inspect:()=>({canApply:true,alreadyApplied:false,appliedTimestamp:null,runId:'2026-11-22T10-00-00-000Z-abc',projectPath:FIXTURE,files:[],totalAdded:0,totalRemoved:0,driftPaths:[],errorCode:null,errorMessage:null}),
      run:async()=>{called++;return {applied:true,runId:'2026-11-22T10-00-00-000Z-abc'};},
    },
  });
  t.after(()=>handle.close());

  const mutatingPaths=[
    '/api/run',
    '/api/run/cancel',
    '/api/queue/add',
    '/api/queue/reorder',
    '/api/queue/remove',
    '/api/queue/clear',
    '/api/overnight/start',
    '/api/overnight/install',
    '/api/overnight/uninstall',
    '/api/runs/2026-11-22T10-00-00-000Z-abc/apply',
  ];
  for(const p of mutatingPaths){
    const r=await authedGet(handle,p);
    assert.equal(r.status,405,`GET ${p} must return 405`);
  }
  assert.equal(called,0,'GET must never invoke any side-effect Host function');

  // Missing confirm: true on dangerous POSTs -> 400 CONFIRM_REQUIRED
  const checks:[string,unknown][]=[
    ['/api/run',{mode:'live',project:FIXTURE,goal:'Fix bug'}],
    ['/api/run',{mode:'live',project:FIXTURE,goal:'Fix bug',confirm:false}],
    ['/api/run',{mode:'baseline-only',project:FIXTURE,ue5HostBuild:true}],
    ['/api/overnight/start',{maxItems:1}],
    ['/api/overnight/install',{at:'23:00'}],
    ['/api/overnight/uninstall',{}],
    ['/api/runs/2026-11-22T10-00-00-000Z-abc/apply',{}],
  ];
  for(const [p,body] of checks){
    const r=await authedPost(handle,p,body);
    assert.equal(r.status,400,`POST ${p} without confirm:true must be 400`);
    const json=JSON.parse(r.body);
    assert.equal(json.code,'CONFIRM_REQUIRED');
  }
  assert.equal(called,0,'unconfirmed POSTs must never call Host functions');
});

// ---------------------------------------------------------------- 4. Queue reorder persistence

test('reorderQueueItems persists new priorities to queue.json and survives reload',t=>{
  const root=scratch(t);
  const stateDir=path.join(root,'state');
  let clock=BASE_NOW;
  const now=()=>clock;

  const a=addQueueItem({project:FIXTURE,goal:'Item A',priority:0},{stateDir,now});
  clock+=1000;
  const b=addQueueItem({project:FIXTURE,goal:'Item B',priority:0},{stateDir,now});
  clock+=1000;
  const c=addQueueItem({project:FIXTURE,goal:'Item C',priority:0},{stateDir,now});

  assert.deepEqual(listQueueItems(stateDir).map(i=>i.id),[a.id,b.id,c.id]);

  const reordered=reorderQueueItems([c.id,a.id,b.id],{stateDir,now:()=>clock+5000});
  assert.deepEqual(reordered.map(i=>i.id),[c.id,a.id,b.id]);

  // Reload fresh from disk
  const reloaded=listQueueItems(stateDir);
  assert.deepEqual(reloaded.map(i=>i.id),[c.id,a.id,b.id]);
  assert.ok(reloaded[0].priority>reloaded[1].priority&&reloaded[1].priority>reloaded[2].priority);
});

// ---------------------------------------------------------------- 5. API handlers delegate to injected Host functions, SSE streaming, apply preview/drift, overnight reports

test('API handlers invoke injected Host functions, stream SSE progress, support cancel, report drift on apply, and render overnight reports',async t=>{
  const root=scratch(t);
  const runsRoot=path.join(root,'runs','native');
  const overnightRoot=path.join(root,'runs','overnight');
  const queueStateDir=path.join(root,'state');
  fs.mkdirSync(runsRoot,{recursive:true});

  // Create a synthetic target project & completed run with real delivery/apply.json to test inspectApplyRun + drift detection!
  const targetProj=path.join(root,'sample-proj');
  fs.mkdirSync(path.join(targetProj,'src'),{recursive:true});
  const targetFile=path.join(targetProj,'src','app.js');
  fs.writeFileSync(targetFile,'export const v = 1;\n');
  const beforeSha=hashFile(targetFile).sha256;

  const runId='2026-11-22T10-15-00-000Z-dash01';
  const runDir=path.join(runsRoot,runId);
  fs.mkdirSync(path.join(runDir,'delivery','files','src'),{recursive:true});
  const afterContent='export const v = 2;\n';
  fs.writeFileSync(path.join(runDir,'delivery','files','src','app.js'),afterContent);
  const afterSha=hashFile(path.join(runDir,'delivery','files','src','app.js')).sha256;
  const applyRecord=JSON.stringify([{path:'src/app.js',kind:'modify',beforeSha256:beforeSha,afterSha256:afterSha,added:1,removed:1}])+'\n';
  fs.writeFileSync(path.join(runDir,'delivery','apply.json'),applyRecord);
  fs.writeFileSync(path.join(runDir,'delivery.patch'),`diff --git a/src/app.js b/src/app.js\n--- a/src/app.js\n+++ b/src/app.js\n@@ -1 +1 @@\n-export const v = 1;\n+export const v = 2;\n`);
  fs.writeFileSync(path.join(runDir,'report.json'),JSON.stringify({
    outcome:'completed',code:'GRANT_COMPLETED',mode:'live',passed:true,durationMs:12_000,
    projectPath:targetProj,goal:'Update v to 2',
    sessions:[{role:'ceo',provider:'codex',model:'gpt-6.1-sol',effort:'medium'},{role:'worker',provider:'claude',model:'sonnet',effort:'low'}],
    tasks:[{key:'update-v',outcome:'accepted',worker:{provider:'claude',model:'sonnet',effort:'low'},reviewer:{provider:'codex',model:'gpt-6.1-sol',effort:'low'},reason:'Small change.'}],
    hostVerification:{passed:true,commands:[{id:'test',passed:true,exitCode:0}]},
    reviewerVerdict:'approve',
    diffPath:`runs/native/${runId}/delivery.patch`,
    deliverySha256:sha256(applyRecord),
    quotas:{codex:{before:snap('codex',10,20),after:snap('codex',12,20)},claude:{before:snap('claude',5,10),after:snap('claude',7,10)}},
  }));

  // Create an overnight summary referencing that runId
  fs.mkdirSync(path.join(overnightRoot,'2026-11-22'),{recursive:true});
  fs.writeFileSync(path.join(overnightRoot,'2026-11-22','summary.md'),[
    '# Gece Çalışması Özeti — 2026-11-22',
    '',
    '- **Uygulama komutu:** `npm start -- apply 2026-11-22T10-15-00-000Z-dash01`',
  ].join('\n'));

  const calls:{
    runOpts:RunOptions[];
    overnightOpts:unknown[];
    installed:unknown[];
    uninstalled:number;
    applied:string[];
    aborted:boolean;
  }={runOpts:[],overnightOpts:[],installed:[],uninstalled:0,applied:[],aborted:false};

  let releaseBlockingRun:(()=>void)|null=null;

  const handle=await startDashboardServer({
    projectRoot:PROJECT,
    runsRoot,
    overnightRunsRoot:overnightRoot,
    queueStateDir,
    recentProjectsStore:path.join(root,'projects.json'),
    now:()=>BASE_NOW,
    loadConfig:()=>defaults,
    captureQuota:async()=>[snap('codex',20,40),snap('claude',30,80)],
    runProject:async(opts,signal,_root,_warn,progress)=>{
      calls.runOpts.push(opts);
      progress?.('[00:01] CEO planlıyor (codex/gpt-6.1-sol/medium)');
      progress?.('[00:02] Sağlayıcı geçişi (worker): codex → claude (QUOTA_RESERVE_PROTECTED)');
      progress?.('[00:03] Worker çalışıyor (claude/sonnet/low, görev fix-1)');
      if(opts.goal==='BLOCK_FOR_CANCEL'){
        await new Promise<void>(resolve=>{
          releaseBlockingRun=resolve;
          signal.addEventListener('abort',()=>{calls.aborted=true;resolve();},{once:true});
        });
      }
      return {
        report:{outcome:signal.aborted?'failed':'completed',code:'GRANT_COMPLETED',durationMs:3000,providerSwitches:[]},
        summary:['Sonuç completed'],
        reportPath:path.join(runDir,'report.json'),
        runDir,
        runId,
      };
    },
    runOvernight:async(opts,_sig,onProgress)=>{
      calls.overnightOpts.push(opts);
      onProgress('[2026-11-22 10:00:00] Gece çalışması başladı');
      return {
        date:'2026-11-22',stopReason:'MAX_ITEMS_REACHED',startedAt:new Date(BASE_NOW).toISOString(),
        finishedAt:new Date(BASE_NOW+5000).toISOString(),durationMs:5000,
        processedItems:1,completedItems:1,escalatedItems:0,failedItems:0,waitingItems:0,remainingQueuedItems:0,interruptedItems:0,
        consecutiveFailures:0,keepAwakeActive:true,reserves:{codex:25,claude:25},simulated:false,
        simulateFrom:null,simulateUntil:null,summaryPath:path.join(overnightRoot,'2026-11-22','summary.md'),
        logPath:path.join(overnightRoot,'2026-11-22','overnight.log'),itemIds:['q-1'],
      };
    },
    scheduler:{
      status:()=>({
        installed:calls.installed.length>calls.uninstalled,
        taskName:'AgentOrchestrator-Overnight',
        fields:{status:'Ready',nextRunTime:'2026-11-23 23:00',lastRunTime:'2026-11-22 23:00',lastResult:'0',scheduleType:'Daily',startTime:'23:00',taskToRun:'scheduled-overnight.cmd'},
        summaryLines:['Status: Ready'],
      }),
      install:opts=>{calls.installed.push(opts);return {ok:true,taskName:'AgentOrchestrator-Overnight',summaryLines:['Kuruldu']};},
      uninstall:()=>{calls.uninstalled++;return {ok:true,taskName:'AgentOrchestrator-Overnight',summaryLines:['Kaldırıldı']};},
    },
    apply:{
      inspect:id=>inspectApplyRun(runsRoot,id),
      run:async id=>{calls.applied.push(id);return {applied:true,runId:id};},
    },
  });
  t.after(()=>{
    releaseBlockingRun?.();
    return handle.close();
  });

  // 1) Project validation refuses orchestrator folder, drive root, home; accepts fixture
  const vSelf=JSON.parse((await authedGet(handle,`/api/validate-project?path=${encodeURIComponent(PROJECT)}`)).body);
  assert.equal(vSelf.ok,false);
  const vRoot=JSON.parse((await authedGet(handle,`/api/validate-project?path=${encodeURIComponent(path.parse(PROJECT).root)}`)).body);
  assert.equal(vRoot.ok,false);
  const vHome=JSON.parse((await authedGet(handle,`/api/validate-project?path=${encodeURIComponent(os.homedir())}`)).body);
  assert.equal(vHome.ok,false);
  const vOk=JSON.parse((await authedGet(handle,`/api/validate-project?path=${encodeURIComponent('test\\fixtures\\native-target')}`)).body);
  assert.equal(vOk.ok,true);

  // 2) Quota returns all 4 registered providers + normal and overnight reserves + role eligibility
  const qRes=JSON.parse((await authedGet(handle,'/api/quota')).body);
  assert.equal(qRes.ok,true);
  assert.equal(qRes.quota.providers.length,4);
  assert.deepEqual(qRes.quota.reserves,{codex:15,claude:15,'antigravity-claude':10,'antigravity-gemini':10});
  assert.deepEqual(qRes.quota.overnightReserves,{codex:25,claude:25,'antigravity-claude':15,'antigravity-gemini':15});
  // Claude secondary is 80% used -> remaining 20%: eligible under 15% normal reserve, in reserve under 25% overnight reserve!
  const claudeProv=qRes.quota.providers.find((p:any)=>p.provider==='claude');
  assert.equal(claudeProv.statusLabel,'uygun');
  assert.equal(claudeProv.overnightStatusLabel,'rezervde');

  // 3) Connect SSE and launch a live run (confirm:true)
  const sseChunks:string[]=[];
  const sseReq=http.request({
    host:'127.0.0.1',port:handle.port,path:'/api/events',
    headers:{Host:`127.0.0.1:${handle.port}`,'X-Dashboard-Token':handle.token},
  },res=>{
    res.setEncoding('utf8');
    res.on('data',(chunk:string)=>sseChunks.push(chunk));
  });
  sseReq.end();
  t.after(()=>sseReq.destroy());
  await new Promise(r=>setTimeout(r,60));

  const runStart=await authedPost(handle,'/api/run',{
    mode:'live',confirm:true,project:FIXTURE,goal:'Fix duration bug',
    ceo:'auto',worker:'claude',reviewer:'codex',verify:'npm test',protect:'config/**',
  });
  assert.equal(runStart.status,202);
  await new Promise(r=>setTimeout(r,80));
  assert.equal(calls.runOpts.length,1);
  assert.equal(calls.runOpts[0].live,true);
  assert.equal(calls.runOpts[0].worker,'claude');
  assert.equal(calls.runOpts[0].reviewer,'codex');
  assert.equal(calls.runOpts[0].verify,'npm test');
  assert.deepEqual(calls.runOpts[0].protect,['config/**']);

  const activeAfter=handle.getActiveRun()!;
  assert.equal(activeAfter.status,'completed');
  assert.equal(activeAfter.currentRole,'worker');
  assert.equal(activeAfter.currentProvider,'claude');
  assert.equal(activeAfter.currentModel,'sonnet');
  assert.equal(activeAfter.currentEffort,'low');
  assert.equal(activeAfter.providerSwitches.length,1);
  assert.equal(activeAfter.providerSwitches[0].to,'claude');
  const sseAll=sseChunks.join('');
  assert.match(sseAll,/event: snapshot/);
  assert.match(sseAll,/event: run_started/);
  assert.match(sseAll,/event: progress/);
  assert.match(sseAll,/event: run_finished/);

  // 4) Cancel active run via /api/run/cancel
  // 4) Demo fixture rejects non-demo goal in scripted dry run; cancel active run via /api/run/cancel
  const badDemoGoal=await authedPost(handle,'/api/run',{mode:'scripted',project:FIXTURE,goal:'Some unrelated custom goal'});
  assert.equal(badDemoGoal.status,400);
  assert.equal(JSON.parse(badDemoGoal.body).code,'DEMO_GOAL_FIXED');

  const blockRes=await authedPost(handle,'/api/run',{mode:'scripted',project:targetProj,goal:'BLOCK_FOR_CANCEL'});
  assert.equal(blockRes.status,202);
  await new Promise(r=>setTimeout(r,30));
  const cancelRes=await authedPost(handle,'/api/run/cancel',{});
  assert.equal(cancelRes.status,200);
  assert.equal(JSON.parse(cancelRes.body).cancelled,true);
  await new Promise(r=>setTimeout(r,60));
  assert.equal(calls.aborted,true);
  assert.equal(handle.getActiveRun()?.status,'cancelled');

  // 5) Queue add + reorder + overnight start
  const q1=JSON.parse((await authedPost(handle,'/api/queue/add',{project:FIXTURE,goal:'Q1'})).body);
  const q2=JSON.parse((await authedPost(handle,'/api/queue/add',{project:FIXTURE,goal:'Q2'})).body);
  const reord=JSON.parse((await authedPost(handle,'/api/queue/reorder',{ids:[q2.item.id,q1.item.id]})).body);
  assert.deepEqual(reord.items.map((i:any)=>i.id),[q2.item.id,q1.item.id]);

  const ovStart=await authedPost(handle,'/api/overnight/start',{confirm:true,maxItems:1,maxHours:4,until:'07:00'});
  assert.equal(ovStart.status,202);
  await new Promise(r=>setTimeout(r,60));
  assert.equal(calls.overnightOpts.length,1);
  assert.deepEqual(calls.overnightOpts[0],{maxItems:1,maxHours:4,until:'07:00',allowReorder:true});

  // 6) Scheduler install + status + uninstall
  const instRes=await authedPost(handle,'/api/overnight/install',{confirm:true,at:'23:00',maxHours:8,maxItems:3,atLogon:true});
  assert.equal(instRes.status,200);
  assert.equal(calls.installed.length,1);
  assert.deepEqual(calls.installed[0],{at:'23:00',maxHours:8,maxItems:3,atLogon:true});
  const stRes=JSON.parse((await authedGet(handle,'/api/overnight/status')).body);
  assert.equal(stRes.schedule.installed,true);
  assert.equal(stRes.schedule.fields.lastResult,'0');
  const unRes=await authedPost(handle,'/api/overnight/uninstall',{confirm:true});
  assert.equal(unRes.status,200);
  assert.equal(calls.uninstalled,1);

  // 7) Runs history, detail + colored diff, apply preview (clean & drift!), apply with confirm:true
  const runsList=JSON.parse((await authedGet(handle,'/api/runs')).body);
  assert.equal(runsList.runs.length,1);
  assert.equal(runsList.runs[0].runId,runId);
  const runDetail=JSON.parse((await authedGet(handle,`/api/runs/${runId}`)).body);
  assert.equal(runDetail.run.report.tasks[0].reason,'Small change.');
  assert.match(runDetail.run.patchHtml,/diff-add/);

  // Clean apply preview
  const prevClean=JSON.parse((await authedGet(handle,`/api/runs/${runId}/apply-preview`)).body);
  assert.equal(prevClean.preview.canApply,true);
  assert.equal(prevClean.preview.files[0].added,1);
  assert.equal(prevClean.preview.files[0].removed,1);

  // Modify source file -> preview clearly reports APPLY_DRIFT!
  fs.writeFileSync(targetFile,'export const v = 999;\n');
  const prevDrift=JSON.parse((await authedGet(handle,`/api/runs/${runId}/apply-preview`)).body);
  assert.equal(prevDrift.preview.canApply,false);
  assert.equal(prevDrift.preview.errorCode,'APPLY_DRIFT');
  assert.deepEqual(prevDrift.preview.driftPaths,['src/app.js']);

  // Apply POST with confirm:true delegates to injected apply.run
  const applyRes=await authedPost(handle,`/api/runs/${runId}/apply`,{confirm:true});
  assert.equal(applyRes.status,200);
  assert.deepEqual(calls.applied,[runId]);

  // 8) Overnight reports list & HTML detail with extracted delivery
  const repList=JSON.parse((await authedGet(handle,'/api/overnight/reports')).body);
  assert.deepEqual(repList.reports,[{date:'2026-11-22'}]);
  const repDetail=JSON.parse((await authedGet(handle,'/api/overnight/reports/2026-11-22')).body);
  assert.match(repDetail.report.html,/<h1>Gece Çalışması Özeti/);
  assert.equal(repDetail.report.deliveries.length,1);
  assert.equal(repDetail.report.deliveries[0].runId,runId);
});

// ---------------------------------------------------------------- 6. Queue badge counts only queued/waiting items

test('dashboard queueCount counts only queued and waiting_quota items across state, queue API and SSE snapshot',async t=>{
  const root=scratch(t);
  const queueStateDir=path.join(root,'state');
  const runsRoot=path.join(root,'runs');
  const now=()=>BASE_NOW;

  const qQueued=addQueueItem({project:FIXTURE,goal:'Still queued'},{stateDir:queueStateDir,runsRoot,now});
  const qWaiting=addQueueItem({project:FIXTURE,goal:'Waiting for quota'},{stateDir:queueStateDir,runsRoot,now});
  const qCompleted=addQueueItem({project:FIXTURE,goal:'Already completed'},{stateDir:queueStateDir,runsRoot,now});
  const qFailed=addQueueItem({project:FIXTURE,goal:'Failed earlier'},{stateDir:queueStateDir,runsRoot,now});
  const qEscalated=addQueueItem({project:FIXTURE,goal:'Escalated earlier'},{stateDir:queueStateDir,runsRoot,now});

  updateQueueItem(qWaiting.id,it=>{it.status='waiting_quota';},{stateDir:queueStateDir,now});
  updateQueueItem(qCompleted.id,it=>{it.status='completed';},{stateDir:queueStateDir,now});
  updateQueueItem(qFailed.id,it=>{it.status='failed';},{stateDir:queueStateDir,now});
  updateQueueItem(qEscalated.id,it=>{it.status='escalated';},{stateDir:queueStateDir,now});

  assert.equal(countPendingQueueItems(listQueueItems(queueStateDir)),2);
  assert.equal(qQueued.status,'queued');

  const handle=await startDashboardServer({
    projectRoot:PROJECT,
    runsRoot,
    overnightRunsRoot:path.join(root,'ov-runs'),
    queueStateDir,
    recentProjectsStore:path.join(root,'recent.json'),
    token:'q'.repeat(64),
  });
  t.after(()=>handle.close());

  const st=JSON.parse((await authedGet(handle,'/api/state')).body);
  assert.equal(st.queueCount,2,'GET /api/state queueCount must exclude completed/failed/escalated');

  const qRes=JSON.parse((await authedGet(handle,'/api/queue')).body);
  assert.equal(qRes.items.length,5,'queue list still returns all items');
  assert.equal(qRes.queueCount,2,'GET /api/queue queueCount counts only queued + waiting_quota');

  const snapshotFrame=await new Promise<string>((resolve,reject)=>{
    const req=http.request({
      host:'127.0.0.1',
      port:handle.port,
      method:'GET',
      path:`/api/events?token=${handle.token}`,
      headers:{Host:`127.0.0.1:${handle.port}`},
    },res=>{
      let buf='';
      res.on('data',(chunk:Buffer)=>{
        buf+=chunk.toString('utf8');
        if(buf.includes('\n\n')){
          req.destroy();
          resolve(buf);
        }
      });
    });
    req.on('error',err=>{if((err as any).code!=='ECONNRESET')reject(err);});
    req.end();
  });
  assert.match(snapshotFrame,/event: snapshot/);
  assert.match(snapshotFrame,/"queueCount":2/);
});

test('structured progress events drive identical dashboard state in en and tr, with legacy Turkish log fallback', async () => {
  const events: ProgressEvent[] = [
    { kind: 'deps' },
    { kind: 'host-verify', detail: 'baseline' },
    { kind: 'ceo-plan', provider: 'codex', model: 'gpt-6.1-sol', effort: 'medium' },
    { kind: 'provider-switch', role: 'worker', from: 'codex', to: 'claude', reason: 'QUOTA_RESERVE' },
    { kind: 'worker', provider: 'claude', model: 'sonnet', effort: 'high', task: 'fix-duration' },
    { kind: 'host-verify' },
    { kind: 'reviewer', provider: 'codex', model: 'gpt-6.1-sol', effort: 'low' },
    { kind: 'ceo-decide', provider: 'codex', model: 'gpt-6.1-sol', effort: 'medium' },
  ];

  const runWithLocale = async (loc: 'en' | 'tr') => {
    setActiveLocale(loc);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tk-dash-prog-' + loc + '-'));
    const srv = await startDashboardServer({
      projectRoot: tmp,
      runProject: async (_opts, _sig, _runsRoot, _warn, onProgress) => {
        for (let i = 0; i < events.length; i++) {
          onProgress?.(encodeProgressEvent((i + 1) * 1000, events[i]));
        }
        return {
          runId: '2026-11-26T12-00-00-000Z-abc123',
          runDir: path.join(tmp, 'runs', 'native', '2026-11-26T12-00-00-000Z-abc123'),
          reportPath: path.join(tmp, 'runs', 'native', '2026-11-26T12-00-00-000Z-abc123', 'report.json'),
          summary: ['ok'],
          report: { outcome: 'completed', code: 'COMPLETED', durationMs: 8000, providerSwitches: [] },
        };
      },
    });
    try {
      const cookieRes = await fetch(srv.url, { redirect: 'manual' });
      const cookie = (cookieRes.headers.get('set-cookie') ?? '').split(';')[0];
      const origin = 'http://127.0.0.1:' + srv.port;
      const startRes = await fetch(origin + '/api/run', {
        method: 'POST',
        headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ project: path.join(PROJECT, 'test', 'fixtures', 'native-target'), goal: 'Fix the bug that makes the duration tests fail.', mode: 'scripted', confirm: true }),
      });
      assert.equal(startRes.status, 202);
      // Wait for async mock run to finish
      let active: any = null;
      for (let i = 0; i < 40; i++) {
        const stRes = await fetch(origin + '/api/state', { headers: { Cookie: cookie } });
        const st = await stRes.json() as any;
        active = st.activeRun;
        if (active && active.status !== 'running') break;
        await new Promise(r => setTimeout(r, 25));
      }
      return {
        status: active.status,
        currentRole: active.currentRole,
        currentProvider: active.currentProvider,
        currentModel: active.currentModel,
        currentEffort: active.currentEffort,
        providerSwitches: active.providerSwitches.map((s: any) => ({ role: s.role, from: s.from, to: s.to, code: s.code })),
        phaseCount: active.phases.length,
        phases: active.phases.map((p: any) => p.line),
      };
    } finally {
      await srv.close();
      fs.rmSync(tmp, { recursive: true, force: true });
      setActiveLocale('en');
    }
  };

  const enState = await runWithLocale('en');
  const trState = await runWithLocale('tr');

  // Identical structured state in both languages:
  assert.equal(enState.status, 'completed');
  assert.equal(trState.status, 'completed');
  assert.equal(enState.currentRole, trState.currentRole);
  assert.equal(enState.currentProvider, trState.currentProvider);
  assert.equal(enState.currentModel, trState.currentModel);
  assert.equal(enState.currentEffort, trState.currentEffort);
  assert.deepEqual(enState.providerSwitches, trState.providerSwitches);
  assert.equal(enState.providerSwitches.length, 1);
  assert.equal(enState.phaseCount, trState.phaseCount);

  // Rendered text is properly localized per language:
  assert.ok(enState.phases.some((l: string) => l.includes('CEO planning (codex/gpt-6.1-sol/medium)')));
  assert.ok(enState.phases.some((l: string) => l.includes('Worker running (claude/sonnet/high, task fix-duration)')));
  assert.ok(trState.phases.some((l: string) => l.includes('CEO planlıyor (codex/gpt-6.1-sol/medium)')));
  assert.ok(trState.phases.some((l: string) => l.includes('Worker çalışıyor (claude/sonnet/high, görev fix-duration)')));

  // Direct progressMetaFromEvent parity:
  for (const ev of events) {
    const mEn = progressMetaFromEvent(ev, 'en');
    const mTr = progressMetaFromEvent(ev, 'tr');
    assert.equal(mEn.kind, mTr.kind);
    assert.equal(mEn.role, mTr.role);
    assert.equal(mEn.provider, mTr.provider);
    assert.equal(mEn.model, mTr.model);
    assert.equal(mEn.effort, mTr.effort);
    assert.equal(mEn.taskKey, mTr.taskKey);
    assert.deepEqual(mEn.providerSwitch, mTr.providerSwitch);
  }

  // Legacy Turkish run log fallback still parses:
  const legacy = parseProgressMeta('[00:12] Worker çalışıyor (claude/sonnet/high, görev fix-duration)');
  assert.equal(legacy.role, 'worker');
  assert.equal(legacy.provider, 'claude');
  assert.equal(legacy.taskKey, 'fix-duration');
});
