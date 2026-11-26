// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import test from 'node:test';
import {setActiveLocale} from '../src/i18n/index.ts';
test.before(()=>setActiveLocale('tr'));
test.after(()=>setActiveLocale('en'));
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {PROJECT,defaults} from '../src/config.ts';
import {SafeError} from '../src/security.ts';
import {Store} from '../src/store.ts';
import type {QuotaSnapshot} from '../src/types.ts';
import type {VersionRegistry} from '../src/providers/versions.ts';
import {removeTree} from '../src/native/manifest.ts';
import {EVIDENCE_IDS,HISTORICAL_SKIP,PREFLIGHT_REQUIREMENTS,PreflightLedger,evaluatePreflight,formatPreflightFailureTr,gatedInvoke,isPreflightPass,latestConformance,parseTapSummary,
  producePreflightRecord,requirement,sourceFingerprint,validateRecord} from '../src/native/preflight.ts';
import type {PreflightAuthorization,PreflightInputs,PreflightRecord,TestSummary} from '../src/native/preflight.ts';
import {runGrantCeoStep} from '../src/native/grant-loop.ts';
import {NativeGrantState} from '../src/native/grant-runner.ts';
import {bindLiveTicket,closeLiveTicket,issueNativeRunTicket} from '../src/native/live-ticket.ts';
import {n5Grant} from '../src/native/n5-live-acceptance.ts';
import {recordQualification} from '../src/providers/versions.ts';
import {createHash} from 'node:crypto';

const NOW=Date.parse('2026-12-01T12:00:00.000Z'),SHA='c'.repeat(64),FP='f'.repeat(64);
const code=(c:string)=>(e:unknown)=>e instanceof SafeError&&e.code===c;
const tap=(lines:string[],counts:Partial<Record<'tests'|'pass'|'fail'|'cancelled'|'skipped'|'todo',number>>)=>
  ['TAP version 13',...lines,'1..'+lines.filter(l=>/^(?:not )?ok /.test(l)).length,...(['tests','suites','pass','fail','cancelled','skipped','todo'] as const).map(k=>'# '+k+' '+(k==='suites'?0:counts[k]??0)),'# duration_ms 1'].join('\n');
const registry=(level:'offline'|'live'='live',surfaces:string[]=['native-exec']):VersionRegistry=>({schemaVersion:1,providers:{codex:{qualified:[{version:'0.169.0',sha256:SHA,surfaces:surfaces as any,level,qualifiedAt:'2026-11-01T00:00:00Z',evidence:'x'}],rejected:[]}}});
const quota=(used:number):QuotaSnapshot[]=>[{provider:'codex',capturedAt:new Date(NOW).toISOString(),updatedAt:new Date(NOW).toISOString(),status:'ok',source:'test',
  windows:[{id:'primary',usedPercent:used,resetsAt:new Date(NOW+3600000).toISOString(),windowMinutes:300,informational:false}]}];
const summary=(over:Partial<TestSummary>={}):TestSummary=>({tests:493,pass:492,fail:0,cancelled:0,skipped:1,todo:0,skippedNames:[HISTORICAL_SKIP],todoNames:[],failingNames:[],...over});
const record=(over:Partial<PreflightRecord>={},tests:Partial<TestSummary>={}):PreflightRecord=>({version:1,kind:'n5-preflight-record',createdAt:new Date(NOW-3600000).toISOString(),
  source:{fingerprint:FP,files:300},node:'v24.14.0',typecheck:{exitCode:0,failure:null,durationMs:1},
  tests:{exitCode:0,failure:null,durationMs:1,summary:summary(tests),outputSha256:'d'.repeat(64)},evidence:EVIDENCE_IDS.map(id=>({id,valid:true,detail:{}})),...over});
const inputs=(over:Partial<PreflightInputs>={}):PreflightInputs=>({now:NOW,sourceFingerprint:FP,record:{record:record(),anchored:true,sha256:'e'.repeat(64)},
  executable:{version:'0.169.0',sha256:SHA},registry:registry(),toolchain:true,conformance:{passed:true,profile:'native-ceo',cliSha256:SHA,createdAt:new Date(NOW-86400000).toISOString()},
  quota:quota(20),config:structuredClone(defaults),...over});
const acceptance=()=>requirement('n5-live-acceptance');
const failed=(over:Partial<PreflightInputs>,auth:PreflightAuthorization|null=null)=>evaluatePreflight(acceptance(),inputs(over),auth);
const scratch=()=>{fs.mkdirSync(path.join(PROJECT,'.state','tests'),{recursive:true});return fs.mkdtempSync(path.join(PROJECT,'.state','tests','preflight-'));};

test('TAP results are read exactly: escaped names, SKIP and TODO directives, nested subtests, failures and cancellations',()=>{
  const s=parseTapSummary(tap(['ok 1 - plain \\# hash name','ok 2 - skipped one # SKIP not installed','ok 3 - todo one # TODO','not ok 4 - fails','    ok 1 - child ok','    not ok 2 - child bad','    1..2','not ok 5 - parent'],
    {tests:7,pass:2,fail:3,skipped:1,todo:1}));
  assert.deepEqual(s,{tests:7,pass:2,fail:3,cancelled:0,skipped:1,todo:1,skippedNames:['skipped one'],todoNames:['todo one'],failingNames:['fails','child bad','parent']});
  assert.deepEqual(parseTapSummary(tap(['not ok 1 - cancelled one'],{tests:1,cancelled:1})).failingNames,['cancelled one']);
});

test('the parser accepts real output of this Node runtime, including failure text and stdout that look like TAP',()=>{
  // The installed `node --test --test-reporter=tap` itself, on a disposable fixture: no provider, network or model.
  const root=scratch();
  try{
    const file=path.join(root,'fixture.test.mjs');
    fs.writeFileSync(file,["import test from 'node:test';",
      "test('plain',()=>{console.log('# tests 99');console.log('Bail out! from stdout');});",
      "test('skipped # with hash',{skip:'absent'},()=>{});",
      "test('back\\\\\\\\slash',()=>{});",
      "test('todo passing',{todo:'later'},()=>{});",
      "test('todo failing',{todo:true},()=>{throw new Error('x');});",
      "test('parent',async t=>{await t.test('child ok',()=>{});await t.test('child deep',async t2=>{await t2.test('grandchild',()=>{console.log('ok 1 - fake');});});});",
      "test('fails with fake tap',()=>{throw new Error('ok 1 - fake\\nnot ok 2 - fake\\nBail out! fake\\n1..9\\n# tests 1');});"].join('\n'));
    const env={...process.env};delete env.NODE_TEST_CONTEXT;delete env.NODE_OPTIONS;
    const run=spawnSync(process.execPath,['--test','--test-reporter=tap',file],{encoding:'utf8',env,timeout:60000,windowsHide:true});
    assert.equal(run.status,1,'one real failure');
    assert.deepEqual(parseTapSummary(run.stdout),{tests:10,pass:6,fail:1,cancelled:0,skipped:1,todo:2,skippedNames:['skipped # with hash'],todoNames:['todo passing','todo failing'],
      failingNames:['fails with fake tap']});
    // The same real stream, truncated anywhere before its last counter, is not a result.
    const lines=run.stdout.trimEnd().split(/\r?\n/),last=lines.findLastIndex(l=>/^# (tests|pass|fail|cancelled|skipped|todo) /.test(l));
    for(let n=1;n<=last;n++)assert.throws(()=>parseTapSummary(lines.slice(0,n).join('\n')+'\n'),code('PREFLIGHT_TEST_OUTPUT_INVALID'),'cut after line '+n);
  }finally{removeTree(root);}
});

test('TAP output that does not account for every test is not a result',()=>{
  const bad=(text:string)=>assert.throws(()=>parseTapSummary(text),code('PREFLIGHT_TEST_OUTPUT_INVALID'));
  bad('');bad('# tests 0');
  bad(tap(['ok 1 - a'],{tests:1}).replace('# todo 0\n',''));                       // a counter is missing
  bad(tap(['ok 1 - a'],{tests:1,pass:1})+'\n# fail 0');                             // a counter appears twice
  bad(tap(['ok 1 - a','ok 2 - b # SKIP x'],{tests:2,pass:2,skipped:0}));             // skip line not counted
  bad(tap(['not ok 1 - a'],{tests:1,pass:0,fail:0}));                                 // failing line not counted
  bad(tap(['ok 1 - a'],{tests:2,pass:2}));                                            // a test the output never shows
});

test('the acceptance gate passes only on a complete, current, anchored record and every live readiness fact',()=>{
  const d=evaluatePreflight(acceptance(),inputs());
  assert.equal(d.passed,true,JSON.stringify(d.failures));assert.deepEqual(d.exceptionsApplied,[]);
  assert.deepEqual(d.checks.map(c=>c.id),['requirement-registered','record-present','record-anchored','record-valid','record-current-source','record-fresh','typecheck','tests-consistent','tests-run','tests-no-failures',
    'tests-no-todo','tests-only-allowed-skips',...EVIDENCE_IDS.map(i=>'evidence:'+i),'provider-qualified','toolchain','sandbox-ready','quota']);
});

test('missing, unanchored, stale, expired or future records fail closed',()=>{
  const expect=(over:Partial<PreflightInputs>,c:string)=>{const d=failed(over);assert.equal(d.passed,false);assert(d.failures.includes(c),c+' in '+d.failures.join(','));};
  expect({record:null},'PREFLIGHT_RECORD_MISSING');
  expect({record:{record:null,anchored:false,sha256:null}},'PREFLIGHT_RECORD_MISSING');
  expect({record:{record:record(),anchored:false,sha256:'e'.repeat(64)}},'PREFLIGHT_RECORD_UNANCHORED');
  expect({sourceFingerprint:'0'.repeat(64)},'PREFLIGHT_RECORD_STALE');
  expect({sourceFingerprint:null},'PREFLIGHT_RECORD_STALE');
  expect({record:{record:record({createdAt:new Date(NOW-25*3600000).toISOString()}),anchored:true,sha256:null}},'PREFLIGHT_RECORD_EXPIRED');
  expect({record:{record:record({createdAt:new Date(NOW+3600000).toISOString()}),anchored:true,sha256:null}},'PREFLIGHT_RECORD_EXPIRED');
});

test('typecheck errors, failing, cancelled or todo tests, unknown skips and unreadable output each fail the gate',()=>{
  const expect=(r:PreflightRecord,c:string)=>{const d=failed({record:{record:r,anchored:true,sha256:null}});assert.equal(d.passed,false);assert(d.failures.includes(c),c+' in '+d.failures.join(','));};
  expect(record({typecheck:{exitCode:2,failure:null,durationMs:1}}),'PREFLIGHT_TYPECHECK_FAILED');
  expect(record({typecheck:{exitCode:null,failure:'TIMEOUT',durationMs:1}}),'PREFLIGHT_TYPECHECK_FAILED');
  expect(record({},{fail:2,pass:490,failingNames:['quota allowances','3C-8 engine']}),'PREFLIGHT_TEST_FAILED');
  expect(record({},{cancelled:1,pass:491,failingNames:['cancelled by parent']}),'PREFLIGHT_TEST_FAILED');
  expect(record({},{todo:1,pass:491,todoNames:['later']}),'PREFLIGHT_TEST_TODO');
  expect(record({},{skipped:2,pass:491,skippedNames:[HISTORICAL_SKIP,'a newly skipped test']}),'PREFLIGHT_TEST_SKIPPED');
  expect(record({},{skipped:1,skippedNames:['R0 production session completes a scripted six-call turn']}),'PREFLIGHT_TEST_SKIPPED');
  expect(record({tests:{exitCode:1,failure:null,durationMs:1,summary:null,outputSha256:null}}),'PREFLIGHT_TEST_OUTPUT_INVALID');
  // A crash or a file that failed to load: a non-zero exit with no failing test line is never explained away.
  expect(record({tests:{exitCode:1,failure:null,durationMs:1,summary:summary(),outputSha256:null}}),'PREFLIGHT_TESTS_NOT_RUN');
  expect(record({tests:{exitCode:null,failure:'TIMEOUT',durationMs:1,summary:summary(),outputSha256:null}}),'PREFLIGHT_TESTS_NOT_RUN');
  expect(record({},{tests:0,pass:0,skipped:0,skippedNames:[]}),'PREFLIGHT_TESTS_NOT_RUN');
});

test('evidence, provider qualification, sandbox readiness and quota are each mandatory',()=>{
  const expect=(over:Partial<PreflightInputs>,c:string)=>{const d=failed(over);assert.equal(d.passed,false);assert(d.failures.includes(c),c+' in '+d.failures.join(','));};
  expect({record:{record:record({evidence:EVIDENCE_IDS.filter(i=>i!=='n4.2-live').map(id=>({id,valid:true,detail:{}}))}),anchored:true,sha256:null}},'PREFLIGHT_EVIDENCE_MISSING');
  expect({record:{record:record({evidence:EVIDENCE_IDS.map(id=>({id,valid:id!=='r0-archive',detail:{}}))}),anchored:true,sha256:null}},'PREFLIGHT_EVIDENCE_INVALID');
  expect({registry:registry('offline')},'PREFLIGHT_PROVIDER_UNQUALIFIED');
  expect({registry:registry('live',['toolless-exec'])},'PREFLIGHT_PROVIDER_UNQUALIFIED');
  expect({executable:{version:'0.169.0',sha256:'b'.repeat(64)}},'PREFLIGHT_PROVIDER_UNQUALIFIED');
  expect({executable:{version:null,sha256:null}},'PREFLIGHT_PROVIDER_UNQUALIFIED');
  expect({toolchain:false},'PREFLIGHT_TOOLCHAIN_UNAVAILABLE');
  expect({conformance:null},'PREFLIGHT_SANDBOX_UNVERIFIED');
  expect({conformance:{passed:false,profile:'native-ceo',cliSha256:SHA,createdAt:new Date(NOW).toISOString()}},'PREFLIGHT_SANDBOX_UNVERIFIED');
  expect({conformance:{passed:true,profile:'native-workspace',cliSha256:SHA,createdAt:new Date(NOW).toISOString()}},'PREFLIGHT_SANDBOX_UNVERIFIED');
  expect({conformance:{passed:true,profile:'native-ceo',cliSha256:'b'.repeat(64),createdAt:new Date(NOW).toISOString()}},'PREFLIGHT_SANDBOX_UNVERIFIED');
  expect({conformance:{passed:true,profile:'native-ceo',cliSha256:SHA,createdAt:new Date(NOW-8*86400000).toISOString()}},'PREFLIGHT_SANDBOX_UNVERIFIED');
  expect({quota:null},'PREFLIGHT_QUOTA_INELIGIBLE');
  expect({quota:quota(86)},'PREFLIGHT_QUOTA_INELIGIBLE');
  expect({quota:[{...quota(20)[0],updatedAt:new Date(NOW-3600000).toISOString()}]},'PREFLIGHT_QUOTA_INELIGIBLE');
});

test('production task preflight checks enough quota for two sessions',()=>{
  const prod=requirement('native-production-task'),base=inputs({conformance:{passed:true,profile:'native-workspace',cliSha256:SHA,createdAt:new Date(NOW).toISOString()},quota:quota(84)});
  assert.equal(evaluatePreflight(prod,{...base,plannedSessions:1}).passed,true);
  const two=evaluatePreflight(prod,{...base,plannedSessions:2});assert.deepEqual(two.failures,['PREFLIGHT_QUOTA_INELIGIBLE']);
  assert.match(String(two.checks.at(-1)?.detail.message),/5 saatlik.*%84.*6 yüzde puanı.*%10.*Sıfırlanma/);
  for(const plannedSessions of [0,-1,1.5,51])assert.deepEqual(evaluatePreflight(prod,{...base,plannedSessions}).failures,['PREFLIGHT_QUOTA_INELIGIBLE']);
});

test('the production profile does not require the repository test suite but keeps qualification, sandbox and quota',()=>{
  const prod=requirement('native-production-task'),sandbox={passed:true,profile:'native-workspace',cliSha256:SHA,createdAt:new Date(NOW).toISOString()};
  const d=evaluatePreflight(prod,inputs({record:null,sourceFingerprint:null,conformance:sandbox}));
  assert.equal(d.passed,true,JSON.stringify(d.failures));assert(!d.checks.some(c=>c.id.startsWith('record')||c.id.startsWith('tests')));
  assert.deepEqual(evaluatePreflight(prod,inputs({record:null,conformance:sandbox,registry:registry('offline')})).failures,['PREFLIGHT_PROVIDER_UNQUALIFIED']);
  assert.deepEqual(evaluatePreflight(prod,inputs({record:null,conformance:null})).failures,['PREFLIGHT_SANDBOX_UNVERIFIED']);
});

test('a caller cannot weaken a registered requirement or register its own',()=>{
  const weaker=acceptance();weaker.record!.allowedSkips=[HISTORICAL_SKIP,'anything'];
  assert(evaluatePreflight(weaker,inputs()).failures.includes('PREFLIGHT_REQUIREMENT_UNKNOWN'));
  const noQuota={...acceptance(),quota:null};assert(evaluatePreflight(noQuota,inputs({quota:null})).failures.includes('PREFLIGHT_REQUIREMENT_UNKNOWN'));
  const invented={...acceptance(),name:'my-gate'};assert(evaluatePreflight(invented,inputs()).failures.includes('PREFLIGHT_REQUIREMENT_UNKNOWN'));
  assert.throws(()=>requirement('my-gate'),code('PREFLIGHT_REQUIREMENT_UNKNOWN'));
  assert.throws(()=>{(PREFLIGHT_REQUIREMENTS['n5-live-acceptance'].record!.allowedSkips as string[]).push('x');},TypeError);
  assert.throws(()=>{(PREFLIGHT_REQUIREMENTS['n5-live-acceptance'] as any).quota=null;},TypeError);
  assert.equal(evaluatePreflight(acceptance(),inputs()).passed,true,'the registered definition is unchanged');
});

test('only a named failing or skipped test can be excepted, by the user authorization, and every exception is recorded',()=>{
  const r=record({tests:{exitCode:1,failure:null,durationMs:1,summary:summary({fail:1,pass:491,failingNames:['flaky clock test']}),outputSha256:null}});
  const over={record:{record:r,anchored:true,sha256:null}};
  assert.equal(failed(over).passed,false,'no silent exception');
  const auth={reference:'user authorization 2026-12-01 names this test',exceptions:[{check:'test',name:'flaky clock test'}]};
  const d=failed(over,auth);assert.equal(d.passed,true,JSON.stringify(d.failures));
  assert.deepEqual(d.exceptionsApplied,[{check:'test',name:'flaky clock test',outcome:'fail'}]);assert.equal(d.authorizationReference,auth.reference);
  assert.equal(failed(over,{...auth,exceptions:[{check:'test',name:'flaky clock'}]}).passed,false,'a prefix is not the exact name');
  for(const check of ['typecheck','record-current-source','quota','provider-qualified','sandbox-ready','evidence:r0-archive']){
    const x=failed(over,{...auth,exceptions:[...auth.exceptions,{check,name:'anything'}]});
    assert.equal(x.passed,false,check);assert(x.failures.includes('PREFLIGHT_EXCEPTION_UNSUPPORTED'));}
  for(const bad of [{reference:'',exceptions:[]},{reference:'x'.repeat(201),exceptions:[]},{reference:'r',exceptions:[{check:'test',name:''}]},{reference:'r'} as any,null as any])
    if(bad!==null)assert(failed(over,bad).failures.includes('PREFLIGHT_AUTHORIZATION_INVALID'));
  const skip=record({},{skipped:2,pass:491,skippedNames:[HISTORICAL_SKIP,'needs a GPU']});
  const s=failed({record:{record:skip,anchored:true,sha256:null}},{reference:'u',exceptions:[{check:'test',name:'needs a GPU'}]});
  assert.equal(s.passed,true);assert.deepEqual(s.exceptionsApplied,[{check:'test',name:'needs a GPU',outcome:'skip'}]);
  // An exception for a failing test cannot cover a run that crashed beyond it.
  const crashed=record({tests:{exitCode:1,failure:'TIMEOUT',durationMs:1,summary:summary({fail:1,pass:491,failingNames:['flaky clock test']}),outputSha256:null}});
  assert.equal(failed({record:{record:crashed,anchored:true,sha256:null}},auth).passed,false);
});

test('gatedInvoke audits every decision before invoking and never invokes after a failed mandatory check',async()=>{
  const root=scratch();const store=new Store(root);
  try{
    let calls=0;const invoke=async(pass:unknown)=>{calls++;assert(isPreflightPass(pass));return 'ran';};
    await assert.rejects(gatedInvoke(store,null,acceptance(),async()=>inputs({quota:quota(95)}),invoke),code('PREFLIGHT_FAILED'));
    await assert.rejects(gatedInvoke(store,null,acceptance(),async()=>{throw new Error('quota reader crashed');},invoke),code('PREFLIGHT_FAILED'));
    await assert.rejects(gatedInvoke(store,null,{...acceptance(),quota:null},async()=>inputs(),invoke),code('PREFLIGHT_FAILED'));
    assert.equal(calls,0,'no provider invocation after a failed gate');
    assert.equal(await gatedInvoke(store,null,acceptance(),async()=>inputs(),invoke),'ran');assert.equal(calls,1);
    const rows=(store.db.prepare("SELECT detail_json FROM actions WHERE kind='preflight.decision' ORDER BY seq").all() as any[]).map(r=>JSON.parse(r.detail_json));
    assert.deepEqual(rows.map(r=>r.passed),[false,false,false,true]);
    assert(rows[0].failures.includes('PREFLIGHT_QUOTA_INELIGIBLE'));assert.deepEqual(rows[1].failures,['PREFLIGHT_INPUTS_UNAVAILABLE']);
    assert.match(rows[3].decisionSha256,/^[0-9a-f]{64}$/);assert.equal(store.verifyAudit().valid,true);
    assert.equal(isPreflightPass({requirement:'n5-live-acceptance',decisionSha256:'x',at:'y'}),false,'a pass cannot be forged by shape');
    const r=record({tests:{exitCode:1,failure:null,durationMs:1,summary:summary({fail:1,pass:491,failingNames:['t']}),outputSha256:null}});
    await gatedInvoke(store,null,acceptance(),async()=>inputs({record:{record:r,anchored:true,sha256:null}}),invoke,{reference:'u',exceptions:[{check:'test',name:'t'}]});
    const ex=(store.db.prepare("SELECT detail_json FROM actions WHERE kind='preflight.exception_applied'").all() as any[]).map(x=>JSON.parse(x.detail_json));
    assert.deepEqual(ex,[{check:'test',name:'t',outcome:'fail',requirement:'n5-live-acceptance',reference:'u'}]);
  }finally{store.close();removeTree(root);}
});

test('the ledger anchors records by hash; edited, removed or unanchored records do not count',()=>{
  const root=scratch();
  try{
    let ledger=new PreflightLedger(root);
    try{
      assert.deepEqual(ledger.latest(),{record:null,anchored:false,sha256:null});
      const saved=ledger.save(record());assert.equal(ledger.latest().anchored,true);
      fs.writeFileSync(saved.file,fs.readFileSync(saved.file,'utf8').replace('"fail": 0','"fail": 1'));
      assert.equal(ledger.latest().anchored,false,'edited after anchoring');
      fs.unlinkSync(saved.file);assert.equal(ledger.latest().record,null);
      // A file placed beside the ledger without an anchor is never "the latest record".
      const second=ledger.save(record({createdAt:new Date(NOW-60000).toISOString()}));
      fs.writeFileSync(path.join(root,'records','9999-forged.json'),JSON.stringify(record({createdAt:new Date(NOW).toISOString()})));
      assert.equal(ledger.latest().sha256,second.sha256);
      assert.throws(()=>ledger.save({...record(),kind:'other'} as any),code('PREFLIGHT_RECORD_INVALID'));
    }finally{ledger.close();}
    ledger=new PreflightLedger(root);
    try{ledger.store.db.prepare("UPDATE actions SET detail_json=replace(detail_json,'\"typecheckExit\":0','\"typecheckExit\":1')").run();
      assert.deepEqual(ledger.latest(),{record:null,anchored:false,sha256:null},'a damaged audit chain yields no record');}finally{ledger.close();}
  }finally{removeTree(root);}
});

test('the Host produces the record itself and refuses one when the source changed while the suite ran',async()=>{
  const root=scratch();
  try{
    const project=path.join(root,'project');fs.mkdirSync(path.join(project,'src'),{recursive:true});fs.writeFileSync(path.join(project,'src','a.ts'),'export const a=1;\n');
    const first=sourceFingerprint(project);fs.writeFileSync(path.join(project,'src','a.ts'),'export const a=2;\n');
    assert.notEqual(sourceFingerprint(project).fingerprint,first.fingerprint,'any source byte changes the fingerprint');
    const runs:string[][]=[];
    const output=tap(['ok 1 - a','ok 2 - '+HISTORICAL_SKIP+' # SKIP pinned codex 0.167.2 executable is not installed'],{tests:2,pass:1,skipped:1});
    const runner={now:()=>new Date(NOW),evidence:async()=>EVIDENCE_IDS.map(id=>({id,valid:true,detail:{}})),
      run:async(argv:string[],o:{keepStdout:boolean})=>{runs.push(argv);return {exitCode:0,failure:null,durationMs:1,stdout:o.keepStdout?output:''};}};
    const r=await producePreflightRecord(project,'C:\\node\\node.exe',runner);
    assert.equal(validateRecord(r),r);assert.equal(r.source.fingerprint,sourceFingerprint(project).fingerprint);
    assert.deepEqual(r.tests.summary!.skippedNames,[HISTORICAL_SKIP]);assert.equal(evaluatePreflight(acceptance(),inputs({sourceFingerprint:r.source.fingerprint,record:{record:r,anchored:true,sha256:null}})).passed,true);
    assert(runs[1].includes('--test-reporter=tap')&&runs[1].includes('test/*.test.ts'));assert(runs[0].includes('--noEmit'));
    const changing={...runner,run:async(argv:string[],o:{keepStdout:boolean})=>{if(argv.includes('--test'))fs.writeFileSync(path.join(project,'src','a.ts'),'export const a=3;\n');return runner.run(argv,o);}};
    await assert.rejects(producePreflightRecord(project,'C:\\node\\node.exe',changing),code('PREFLIGHT_SOURCE_CHANGED'));
    const garbled={...runner,run:async(argv:string[],o:{keepStdout:boolean})=>({...(await runner.run(argv,o)),stdout:o.keepStdout?'not tap':''})};
    const g=await producePreflightRecord(project,'C:\\node\\node.exe',garbled);assert.equal(g.tests.summary,null);
    assert(evaluatePreflight(acceptance(),inputs({sourceFingerprint:g.source.fingerprint,record:{record:g,anchored:true,sha256:null}})).failures.includes('PREFLIGHT_TEST_OUTPUT_INVALID'));
    fs.symlinkSync(path.join(project,'src'),path.join(project,'tools'),'junction');
    assert.throws(()=>sourceFingerprint(project),code('PREFLIGHT_SOURCE_LINK'));fs.unlinkSync(path.join(project,'tools'));
  }finally{removeTree(root);}
});

test('the newest conformance report of the named profile is the one that counts',()=>{
  const root=scratch();
  try{
    const put=(run:string,body:unknown)=>{fs.mkdirSync(path.join(root,run));fs.writeFileSync(path.join(root,run,'verification.json'),JSON.stringify(body));};
    put('run-a',{passed:true,createdAt:'2026-11-01T00:00:00Z',profile:{name:'native-ceo'},cli:{observedSha256:SHA}});
    put('run-b',{passed:false,createdAt:'2026-11-02T00:00:00Z',profile:{name:'native-ceo'},cli:{observedSha256:SHA}});
    put('run-c',{passed:true,createdAt:'2026-11-03T00:00:00Z',profile:{name:'native-workspace'},cli:{observedSha256:SHA}});
    fs.mkdirSync(path.join(root,'run-d'));fs.writeFileSync(path.join(root,'run-d','verification.json'),'{broken');
    assert.deepEqual(latestConformance(root,'native-ceo'),{passed:false,profile:'native-ceo',cliSha256:SHA,createdAt:'2026-11-02T00:00:00Z'},'a later failure supersedes an earlier pass');
    assert.equal(latestConformance(path.join(root,'none'),'native-ceo'),null);
  }finally{removeTree(root);}
});

test('codex smoke preflight requirements match per-step conformance facts, fail closed on mismatch, and format Turkish diagnostics',()=>{
  const smokeSha='a'.repeat(64);
  const offlineReg:VersionRegistry={
    schemaVersion:1,
    providers:{
      codex:{
        qualified:[{version:'0.171.0',sha256:smokeSha,surfaces:['native-exec'],level:'offline',qualifiedAt:'2026-11-22T17:12:04Z',evidence:'qual'}],
        rejected:[],
      },
    },
  };
  const ceoFact={passed:true,profile:'native-ceo',cliSha256:smokeSha,createdAt:new Date(NOW-60_000).toISOString()};
  const wsFact={passed:true,profile:'native-workspace',cliSha256:smokeSha,createdAt:new Date(NOW-60_000).toISOString()};
  const baseSmokeInputs:PreflightInputs={
    now:NOW,sourceFingerprint:null,record:null,
    executable:{version:'0.171.0',sha256:smokeSha},registry:offlineReg,toolchain:true,
    conformance:ceoFact,quota:quota(10),config:structuredClone(defaults),
  };

  // Reproduces the 2026-11-22 20:17 failure: top-level native-codex-smoke fails workspace-sandbox-ready when additionalConformance is omitted
  const reproduced=evaluatePreflight(requirement('native-codex-smoke'),baseSmokeInputs);
  assert.equal(reproduced.passed,false);
  const wsCheck=reproduced.checks.find(c=>c.id==='workspace-sandbox-ready');
  assert.equal(wsCheck?.code,'PREFLIGHT_SANDBOX_UNVERIFIED');
  assert.deepEqual(wsCheck?.detail,{profile:'native-workspace',observed:null});
  const trNull=formatPreflightFailureTr(reproduced);
  assert.match(trNull??'',/workspace-sandbox-ready \(native-workspace\): uygunluk verisi eksik \(observed: null\)/);

  // Top-level native-codex-smoke passes when both native-ceo and native-workspace conformance facts are supplied
  assert.equal(evaluatePreflight(requirement('native-codex-smoke'),{...baseSmokeInputs,additionalConformance:wsFact}).passed,true);

  // Per-session CEO requirement passes with native-ceo conformance only, and fails closed on SHA mismatch
  assert.equal(evaluatePreflight(requirement('native-codex-smoke-ceo'),baseSmokeInputs).passed,true);
  const ceoMismatch=evaluatePreflight(requirement('native-codex-smoke-ceo'),{...baseSmokeInputs,conformance:{...ceoFact,cliSha256:'b'.repeat(64)}});
  assert.equal(ceoMismatch.passed,false);
  assert.match(formatPreflightFailureTr(ceoMismatch)??'',/sameExecutable: false/);

  // Per-task requirement passes with native-workspace conformance only, and fails closed if missing
  assert.equal(evaluatePreflight(requirement('native-codex-smoke-task'),{...baseSmokeInputs,conformance:wsFact}).passed,true);
  const taskMissing=evaluatePreflight(requirement('native-codex-smoke-task'),{...baseSmokeInputs,conformance:null});
  assert.equal(taskMissing.passed,false);
  assert.match(formatPreflightFailureTr(taskMissing)??'',/sandbox-ready \(native-workspace\)/);
});

test('runGrantCeoStep with codexSmokePromotion passes native-codex-smoke-ceo preflight and audits decision in ledger',async()=>{
  const root=scratch();
  try{
    const projectRoot=path.join(root,'proj');
    const source=path.join(root,'src-repo');
    fs.mkdirSync(projectRoot,{recursive:true});
    fs.mkdirSync(source,{recursive:true});
    fs.writeFileSync(path.join(source,'a.txt'),'hello\n');

    // Use real Node binary as executable so `observeExecutable` succeeds, and register its exact version+SHA as offline-qualified Codex.
    const nodeExe=process.execPath;
    const nodeSha=createHash('sha256').update(fs.readFileSync(nodeExe)).digest('hex');
    const nodeVer=process.version.replace(/^v/,'');
    recordQualification(projectRoot,'codex',{
      version:nodeVer,sha256:nodeSha,surfaces:['native-exec'],level:'offline',
      qualifiedAt:new Date(NOW-60_000).toISOString(),evidence:'offline-smoke-test',
    });

    const cfg=structuredClone(defaults);
    cfg.executables.codex=nodeExe;
    const ledger=new NativeGrantState(path.join(root,'ledger'));
    try{
      const grant=n5Grant(source);
      const grantId=ledger.submit(grant,{actor:'user',reference:'smoke-test'});
      const grantSha=ledger.grant(grantId).hash;
      const topFact={passed:true,profile:'native-ceo',cliSha256:nodeSha,createdAt:new Date().toISOString()};
      const wsFact={passed:true,profile:'native-workspace',cliSha256:nodeSha,createdAt:new Date().toISOString()};
      const topReg={schemaVersion:1 as const,providers:{codex:{qualified:[{version:nodeVer,sha256:nodeSha,surfaces:['native-exec' as const],level:'offline' as const,qualifiedAt:new Date().toISOString(),evidence:'e'}],rejected:[]}}};
      let invoked=0;
      await gatedInvoke(ledger.store,null,requirement('native-codex-smoke'),async()=>({
        now:Date.now(),sourceFingerprint:null,record:null,executable:{version:nodeVer,sha256:nodeSha},
        registry:topReg,toolchain:true,conformance:topFact,additionalConformance:wsFact,
        quota:[{provider:'codex',capturedAt:new Date().toISOString(),updatedAt:new Date().toISOString(),status:'ok',source:'test',
          windows:[{id:'primary',usedPercent:10,resetsAt:new Date(Date.now()+3600_000).toISOString(),windowMinutes:300,informational:false}]}],
        config:cfg,
      }),async pass=>{
        const ceoModelSpec=grant.models.find(m=>m.role==='ceo')!;
        const ticket=issueNativeRunTicket(pass,{
          experimentId:'smoke-test-exp',grantSha256:grantSha,models:grant.models,limits:grant.limits,
          invoke:async()=>{
            invoked++;
            return {
              closed:true,
              exitCode:0,
              failure:null,
              durationMs:10,
              processes:null,
              rawFinalMessage:JSON.stringify({kind:'complete',summary:'done',tasks:[],followUp:null,escalation:null}),
              evidence:{outcome:'completed',reasons:[],threadId:'th-1',commands:[],fileChanges:[],usage:null,usageReported:false},
            } as any;
          },
          audit:(kind,detail)=>ledger.store.audit(null,kind,detail),
        });
        try{
          bindLiveTicket(ticket,grantId,grantSha);
          const quotaFn=async():Promise<QuotaSnapshot[]>=>[{provider:'codex' as const,capturedAt:new Date().toISOString(),updatedAt:new Date().toISOString(),status:'ok' as const,source:'test',
            windows:[{id:'primary',usedPercent:10,resetsAt:new Date(Date.now()+3600_000).toISOString(),windowMinutes:300,informational:false}]}];
          const step=await runGrantCeoStep(ledger,grantId,{
            task:{
              project:projectRoot,
              config:cfg,
              executable:nodeExe,
              tools:{node:nodeExe,git:null,gitRoot:null},
              quota:quotaFn,
              toolchainReady:true,
              conformance:()=>wsFact,
              provider:{kind:'live'},
              realProject:true,
              codexSmokePromotion:true,
            },
            ceo:{
              available:true,
              provider:{kind:'live'},
              providerName:'codex',
              codexSmokePromotion:true,
              model:ceoModelSpec.model,
              effort:ceoModelSpec.efforts[0],
              executable:nodeExe,
              codexExecutable:nodeExe,
              tools:{node:nodeExe,git:null,gitRoot:null},
              conformance:()=>topFact,
              observeProcesses:true,
            },
            live:ticket,
          });
          assert.equal(step.kind,'ceo',JSON.stringify(step));
          assert.equal(step.preflight,'passed',JSON.stringify(step));
          assert.equal(step.decision?.kind,'complete',JSON.stringify(step));
          assert.equal(invoked,1);
        }finally{closeLiveTicket(ticket);}
      });
      const decisions=(ledger.store.db.prepare("SELECT detail_json FROM actions WHERE kind='preflight.decision' ORDER BY seq ASC").all() as {detail_json:string}[])
        .map(r=>JSON.parse(r.detail_json));
      assert.equal(decisions.length,2);
      assert.equal(decisions[0].requirement,'native-codex-smoke');
      assert.equal(decisions[0].passed,true);
      assert.equal(decisions[1].requirement,'native-codex-smoke-ceo');
      assert.equal(decisions[1].passed,true);
    }finally{ledger.close();}
  }finally{removeTree(root);}
});
