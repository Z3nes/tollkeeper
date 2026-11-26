// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {PROJECT,defaults} from '../src/config.ts';
import {SafeError} from '../src/security.ts';
import {Store} from '../src/store.ts';
import type {QuotaSnapshot} from '../src/types.ts';
import type {VersionRegistry} from '../src/providers/versions.ts';
import {removeTree} from '../src/native/manifest.ts';
import {EVIDENCE_IDS,FINGERPRINT_ROOTS,HISTORICAL_SKIP,PREFLIGHT_REQUIREMENTS,PreflightLedger,evaluatePreflight,gatedInvoke,isPreflightPass,parseTapSummary,
  producePreflightRecord,requirement,sourceFingerprint,validateRecord} from '../src/native/preflight.ts';
import type {PreflightAuthorization,PreflightInputs,PreflightPass,PreflightRecord,RecordRunner,TestSummary} from '../src/native/preflight.ts';

// Every readiness timestamp is derived from this injected clock. No CLI, scripts, real quota, network or subprocess.
const NOW=Date.parse('2026-12-04T12:00:00.000Z'),DAY=86400000,SHA='c'.repeat(64),FP='f'.repeat(64);
const digest=(text:string)=>createHash('sha256').update(text).digest('hex');
const code=(c:string)=>(e:unknown)=>e instanceof SafeError&&e.code===c;
const counters=['tests','pass','fail','cancelled','skipped','todo'] as const;
type Counts=Pick<TestSummary,typeof counters[number]>;
const tap=(lines=['ok 1 - ordinary'],over:Partial<Counts>={},plan:string|null='1..1')=>['TAP version 13',...lines,...(plan===null?[]:[plan]),
  ...counters.map(k=>'# '+k+' '+({tests:1,pass:1,fail:0,cancelled:0,skipped:0,todo:0,...over}[k]))].join('\n')+'\n';
const registry=():VersionRegistry=>({schemaVersion:1,providers:{codex:{qualified:[{version:'0.169.0',sha256:SHA,surfaces:['native-exec'],level:'live',qualifiedAt:'2026-11-01T00:00:00.000Z',evidence:'synthetic'}],rejected:[]}}});
const quota=():QuotaSnapshot[]=>[{provider:'codex',capturedAt:new Date(NOW).toISOString(),updatedAt:new Date(NOW).toISOString(),status:'ok',source:'synthetic',
  windows:[{id:'primary',usedPercent:10,resetsAt:new Date(NOW+3600000).toISOString(),windowMinutes:300,informational:false}]}];
const summary=():TestSummary=>({tests:4,pass:3,fail:0,cancelled:0,skipped:1,todo:0,skippedNames:[HISTORICAL_SKIP],todoNames:[],failingNames:[]});
const record=():PreflightRecord=>({version:1,kind:'n5-preflight-record',createdAt:new Date(NOW-3600000).toISOString(),source:{fingerprint:FP,files:1},node:'v24.14.0',
  typecheck:{exitCode:0,failure:null,durationMs:1},tests:{exitCode:0,failure:null,durationMs:1,summary:summary(),outputSha256:'d'.repeat(64)},
  evidence:EVIDENCE_IDS.map(id=>({id,valid:true,detail:{}}))});
const facts=():PreflightInputs=>({now:NOW,sourceFingerprint:FP,record:{record:record(),anchored:true,sha256:'e'.repeat(64)},executable:{version:'0.169.0',sha256:SHA},registry:registry(),
  toolchain:true,conformance:{passed:true,profile:'native-ceo',cliSha256:SHA,createdAt:new Date(NOW-DAY).toISOString()},quota:quota(),config:structuredClone(defaults),plannedSessions:1});
const acceptance=()=>requirement('n5-live-acceptance');
const decide=(f=facts(),authorization:PreflightAuthorization|null=null)=>evaluatePreflight(acceptance(),f,authorization);
const rec=(f:PreflightInputs)=>f.record!.record!;
const sum=(f:PreflightInputs)=>rec(f).tests.summary!;
const freeze=<T,>(v:T):T=>{if(v&&typeof v==='object'){Object.values(v).forEach(freeze);Object.freeze(v);}return v;};
function scratch(){const parent=path.join(PROJECT,'.state','tests');fs.mkdirSync(parent,{recursive:true});return fs.mkdtempSync(path.join(parent,'sol-n5d-'));}
function cleanup(root:string){assert(path.resolve(root).startsWith(path.resolve(PROJECT,'.state','tests')+path.sep));removeTree(root);}
async function withStore(body:(store:Store,root:string)=>void|Promise<void>){const root=scratch(),store=new Store(root);try{await body(store,root);}finally{store.close();cleanup(root);}}
async function withLedger(body:(ledger:PreflightLedger,root:string)=>void|Promise<void>){const root=scratch(),ledger=new PreflightLedger(root);try{await body(ledger,root);}finally{ledger.close();cleanup(root);}}
const auditDecisions=(store:Store)=>(store.db.prepare("SELECT detail_json FROM actions WHERE kind='preflight.decision' ORDER BY seq").all() as {detail_json:string}[]).map(r=>JSON.parse(r.detail_json));

// ----- TAP parsing: independent grammar witnesses, including defects that must remain visible to the owner -----
test('D TAP nested results, escaped directive-looking names and real TODO/SKIP directives are counted independently',()=>{
  // Node writes a subtest block's plan after its results, before the parent's own result line.
  const output=tap(['# Subtest: parent','    ok 1 - child \\# SKIP literal','    not ok 2 - deferred # TODO later','    1..2','ok 1 - parent','ok 2 - optional # SKIP absent'],
    {tests:4,pass:2,skipped:1,todo:1},'1..2');
  assert.deepEqual(parseTapSummary(output),{tests:4,pass:2,fail:0,cancelled:0,skipped:1,todo:1,skippedNames:['optional'],todoNames:['deferred'],failingNames:[]});
  assert.deepEqual(parseTapSummary(tap(['not ok 1 - cancelled'],{pass:0,cancelled:1})).failingNames,['cancelled']);
});

for(const counter of counters)test('D TAP rejects missing, repeated, negative and fractional '+counter+' counters',()=>{
  const original=tap(),line=new RegExp('^# '+counter+' \\d+\\n','m');
  for(const replacement of ['', '# '+counter+' -1\n','# '+counter+' 1.5\n','# '+counter+' NaN\n','# '+counter+' 1e0\n'])
    assert.throws(()=>parseTapSummary(original.replace(line,replacement)),code('PREFLIGHT_TEST_OUTPUT_INVALID'),replacement);
  for(const duplicate of ['# '+counter+' 0\n','# '+counter+' 1\n'])assert.throws(()=>parseTapSummary(original+duplicate),code('PREFLIGHT_TEST_OUTPUT_INVALID'));
});

test('D TAP rejects missing results, uncounted nested failures and incorrectly counted directives',()=>{
  for(const output of [tap([]),tap(['    not ok 1 - hidden child','ok 1 - parent']),tap(['ok 1 - deferred # TODO']),tap(['ok 1 - optional # SKIP']),
    tap(['not ok 1 - failure']),tap(['ok 1 - child'],{tests:0}),tap().replace('TAP version 13','version 13')])
    assert.throws(()=>parseTapSummary(output),code('PREFLIGHT_TEST_OUTPUT_INVALID'));
});

// D-F1 (fixed): the parser accepts only output that proves a complete run; pass totals, plans, bail-outs and the trailer
// are all checked. These were CONTRACT GAP witnesses of the opposite behavior before the fix.
test('D-F1 TAP pass totals that disagree with plain ok lines and malformed or repeated trailer counters are rejected',()=>{
  for(const pass of [0,2,999])assert.throws(()=>parseTapSummary(tap(undefined,{pass})),code('PREFLIGHT_TEST_OUTPUT_INVALID'),'pass '+pass);
  for(const extra of ['# pass -1\n','# fail 0.5\n','# todo NaN\n','# tests 01\n','# skipped 1 \n','# cancelled\n','# suites 1\n'])
    assert.throws(()=>parseTapSummary(tap()+extra),code('PREFLIGHT_TEST_OUTPUT_INVALID'),JSON.stringify(extra));
  // Other trailer comments (Node writes # suites 0 and # duration_ms) are not counters and are allowed.
  assert.equal(parseTapSummary(tap()+'# suites 0\n# duration_ms 12.5\n# some diagnostic\n').tests,1);
});

test('D-F1 missing, mismatched or repeated plans and any Bail out! line reject the output',()=>{
  for(const output of [tap(undefined,{},null),tap(undefined,{},'1..9'),tap(undefined,{},'1..0'),tap()+'1..1\n',tap()+'Bail out! suite aborted\n','Bail out! early abort\n'+tap(),
    tap(['ok 1 - ordinary','Bail out! stopped']),tap(['    Bail out! nested','ok 1 - ordinary']),tap(['bail out! lower case','ok 1 - ordinary'])])
    assert.throws(()=>parseTapSummary(output),code('PREFLIGHT_TEST_OUTPUT_INVALID'),JSON.stringify(output));
});

test('D-F1 truncated streams are rejected at every cut point even when every visible test passed',()=>{
  const full=tap(['# Subtest: parent','    ok 1 - child','    1..1','ok 1 - parent','  ---','  duration_ms: 1','  ...','ok 2 - second'],{tests:3,pass:3},'1..2');
  assert.equal(parseTapSummary(full).tests,3);
  const lines=full.trimEnd().split('\n');
  for(let n=1;n<lines.length;n++)assert.throws(()=>parseTapSummary(lines.slice(0,n).join('\n')+'\n'),code('PREFLIGHT_TEST_OUTPUT_INVALID'),'cut after line '+n);
});

test('D-F1 block structure: unclosed or orphaned subtest blocks, misnumbered results, results after the plan and a second header are rejected',()=>{
  const counts={tests:3,pass:3};
  for(const lines of [
    ['    ok 1 - child','ok 1 - parent','ok 2 - second'],                                   // subtest block without its plan
    ['    ok 1 - child','    1..1','    ok 1 - orphan','ok 1 - parent'],                    // results after a closed block
    ['    ok 1 - child','    1..2','ok 1 - parent','ok 2 - second'],                        // block plan disagrees
    ['ok 1 - a','ok 3 - b','ok 4 - c'],                                                     // numbering gap
    ['ok 1 - a','ok 1 - b','ok 2 - c'],                                                     // numbering repeat
    ['  ok 1 - a','ok 1 - b','ok 2 - c'],                                                   // indentation not a subtest level
    ['        ok 1 - a','    1..1','ok 1 - b','ok 2 - c'],                                  // skipped a level
    ['ok 1 - a','ok 2 - b','TAP version 13','ok 3 - c'],                                    // second header
    ['ok 1 - a','ok 2 - b','ok 3 - c','not ok 4 - d # SKIP contradictory'],                 // a failed skip
    ['ok 1 - a','ok 2 - b','ok   3 - c'],                                                   // malformed result line
  ])assert.throws(()=>parseTapSummary(tap(lines,counts,'1..'+lines.filter(l=>/^(?:not )?ok /.test(l)).length)),code('PREFLIGHT_TEST_OUTPUT_INVALID'),JSON.stringify(lines));
  assert.throws(()=>parseTapSummary(tap(['ok 1 - a'],{},'1..1').replace('# tests','ok 2 - late\n# tests')),code('PREFLIGHT_TEST_OUTPUT_INVALID'),'result after the plan');
  const unterminated=tap(['not ok 1 - a','  ---',"  error: 'x'"],{pass:0,fail:1},'1..1');assert.throws(()=>parseTapSummary(unterminated),code('PREFLIGHT_TEST_OUTPUT_INVALID'),'unterminated YAML');
});

test('D-F1 failure text inside YAML diagnostics cannot pose as results, and the real Node layout is accepted',()=>{
  // Captured shape of Node 24 `--test-reporter=tap` (stack lines removed): nested blocks, YAML with result-looking text,
  // escaped names, SKIP/TODO directives, a failing TODO and the trailer with suites and duration_ms.
  const real=['TAP version 13','# Subtest: suite parent','    # Subtest: inner ok','    ok 1 - inner ok','      ---','      duration_ms: 0.4',"      type: 'test'",'      ...',
    '    # Subtest: inner fail','    not ok 2 - inner fail','      ---','      duration_ms: 0.6',"      failureType: 'testCodeFailure'",'      error: |-','        ok 1 - fake',
    '        not ok 2 - fake','        Bail out! fake',"      code: 'ERR_TEST_FAILURE'",'      ...','    1..2','not ok 1 - suite parent','  ---','  duration_ms: 2',"  type: 'test'",
    "  error: '1 subtest failed'",'  ...','# Subtest: skipped \\# hash','ok 2 - skipped \\# hash # SKIP why','  ---','  duration_ms: 0','  ...','# Subtest: todo failing',
    'not ok 3 - todo failing # TODO','  ---','  duration_ms: 0.2','  ...','# stdout from a test: # tests 99','ok 4 - plain','  ---','  duration_ms: 0.1','  ...','1..4',
    '# tests 6','# suites 0','# pass 2','# fail 2','# cancelled 0','# skipped 1','# todo 1','# duration_ms 77.9'].join('\n')+'\n';
  assert.deepEqual(parseTapSummary(real),{tests:6,pass:2,fail:2,cancelled:0,skipped:1,todo:1,skippedNames:['skipped # hash'],todoNames:['todo failing'],failingNames:['inner fail','suite parent']});
  assert.deepEqual(parseTapSummary(real.replace(/\n/g,'\r\n')).failingNames,['inner fail','suite parent'],'CRLF');
});

// ----- Every readiness failure is checked by gatedInvoke with a no-invocation spy as well as the pure evaluator -----
type FailureCase={name:string;expected:string;change:(f:PreflightInputs)=>void};
const failures:FailureCase[]=[
  {name:'record holder absent',expected:'PREFLIGHT_RECORD_MISSING',change:f=>{f.record=null;}},
  {name:'mandatory record absent from holder',expected:'PREFLIGHT_RECORD_MISSING',change:f=>{f.record!.record=null;}},
  {name:'source identity unavailable',expected:'PREFLIGHT_RECORD_STALE',change:f=>{f.sourceFingerprint=null;}},
  {name:'different source fingerprint',expected:'PREFLIGHT_RECORD_STALE',change:f=>{f.sourceFingerprint='0'.repeat(64);}},
  {name:'record older than exact maxAge',expected:'PREFLIGHT_RECORD_EXPIRED',change:f=>{rec(f).createdAt=new Date(NOW-DAY-1).toISOString();}},
  {name:'record 60001ms in future',expected:'PREFLIGHT_RECORD_EXPIRED',change:f=>{rec(f).createdAt=new Date(NOW+60001).toISOString();}},
  {name:'record not anchored',expected:'PREFLIGHT_RECORD_UNANCHORED',change:f=>{f.record!.anchored=false;}},
  {name:'typecheck returned nonzero',expected:'PREFLIGHT_TYPECHECK_FAILED',change:f=>{rec(f).typecheck.exitCode=1;}},
  {name:'typecheck failed despite zero status',expected:'PREFLIGHT_TYPECHECK_FAILED',change:f=>{rec(f).typecheck.failure='SYNTHETIC_TIMEOUT';}},
  {name:'mandatory test summary missing',expected:'PREFLIGHT_TEST_OUTPUT_INVALID',change:f=>{rec(f).tests.summary=null;}},
  {name:'failure has an exact name',expected:'PREFLIGHT_TEST_FAILED',change:f=>{sum(f).pass--;sum(f).fail++;sum(f).failingNames=['independent failure'];rec(f).tests.exitCode=1;}},
  {name:'cancellation has an exact name',expected:'PREFLIGHT_TEST_FAILED',change:f=>{sum(f).pass--;sum(f).cancelled++;sum(f).failingNames=['independent cancellation'];}},
  {name:'todo cannot authorize a session',expected:'PREFLIGHT_TEST_TODO',change:f=>{sum(f).pass--;sum(f).todo++;sum(f).todoNames=['unfinished'];}},
  {name:'historical skip prefix is insufficient',expected:'PREFLIGHT_TEST_SKIPPED',change:f=>{sum(f).skippedNames=[HISTORICAL_SKIP.slice(0,-1)];}},
  {name:'historical skip suffix is insufficient',expected:'PREFLIGHT_TEST_SKIPPED',change:f=>{sum(f).skippedNames=[HISTORICAL_SKIP+' extra'];}},
  {name:'historical skip differs in case',expected:'PREFLIGHT_TEST_SKIPPED',change:f=>{sum(f).skippedNames=[HISTORICAL_SKIP.toLowerCase()];}},
  {name:'runner crashed without result',expected:'PREFLIGHT_TESTS_NOT_RUN',change:f=>{rec(f).tests.exitCode=null;rec(f).tests.failure='SYNTHETIC_CRASH';}},
  {name:'no tests actually ran',expected:'PREFLIGHT_TESTS_NOT_RUN',change:f=>{Object.assign(sum(f),{tests:0,pass:0,skipped:0,skippedNames:[]});}},
  {name:'provider version changed',expected:'PREFLIGHT_PROVIDER_UNQUALIFIED',change:f=>{f.executable.version='0.169.1';}},
  {name:'provider executable bytes changed',expected:'PREFLIGHT_PROVIDER_UNQUALIFIED',change:f=>{f.executable.sha256='b'.repeat(64);}},
  {name:'qualification revoked',expected:'PREFLIGHT_PROVIDER_UNQUALIFIED',change:f=>{f.registry.providers.codex!.qualified[0].revoked={at:new Date(NOW-1).toISOString(),reason:'synthetic revocation'};}},
  {name:'only offline qualification',expected:'PREFLIGHT_PROVIDER_UNQUALIFIED',change:f=>{f.registry.providers.codex!.qualified[0].level='offline';}},
  {name:'wrong qualified surface',expected:'PREFLIGHT_PROVIDER_UNQUALIFIED',change:f=>{f.registry.providers.codex!.qualified[0].surfaces=['toolless-exec'];}},
  {name:'provider qualification missing',expected:'PREFLIGHT_PROVIDER_UNQUALIFIED',change:f=>{delete f.registry.providers.codex;}},
  {name:'toolchain missing',expected:'PREFLIGHT_TOOLCHAIN_UNAVAILABLE',change:f=>{f.toolchain=false;}},
  {name:'sandbox conformance missing',expected:'PREFLIGHT_SANDBOX_UNVERIFIED',change:f=>{f.conformance=null;}},
  {name:'sandbox conformance failed',expected:'PREFLIGHT_SANDBOX_UNVERIFIED',change:f=>{f.conformance!.passed=false;}},
  {name:'sandbox has another profile',expected:'PREFLIGHT_SANDBOX_UNVERIFIED',change:f=>{f.conformance!.profile='native-review';}},
  {name:'sandbox has another executable hash',expected:'PREFLIGHT_SANDBOX_UNVERIFIED',change:f=>{f.conformance!.cliSha256='b'.repeat(64);}},
  {name:'sandbox older than exact maxAge',expected:'PREFLIGHT_SANDBOX_UNVERIFIED',change:f=>{f.conformance!.createdAt=new Date(NOW-7*DAY-1).toISOString();}},
  {name:'sandbox 60001ms in future',expected:'PREFLIGHT_SANDBOX_UNVERIFIED',change:f=>{f.conformance!.createdAt=new Date(NOW+60001).toISOString();}},
  {name:'sandbox timestamp invalid',expected:'PREFLIGHT_SANDBOX_UNVERIFIED',change:f=>{f.conformance!.createdAt='invalid';}},
  {name:'quota evidence missing',expected:'PREFLIGHT_QUOTA_INELIGIBLE',change:f=>{f.quota=null;}},
  {name:'quota evidence stale',expected:'PREFLIGHT_QUOTA_INELIGIBLE',change:f=>{f.quota![0].updatedAt=new Date(NOW-f.config.quotaMaxAgeMs-1).toISOString();}},
  {name:'quota evidence from future',expected:'PREFLIGHT_QUOTA_INELIGIBLE',change:f=>{f.quota![0].updatedAt=new Date(NOW+60001).toISOString();}},
  {name:'quota window at reset requires refresh',expected:'PREFLIGHT_QUOTA_INELIGIBLE',change:f=>{f.quota![0].windows[0].resetsAt=new Date(NOW).toISOString();}},
  {name:'quota projected reserve crossed',expected:'PREFLIGHT_QUOTA_INELIGIBLE',change:f=>{f.quota![0].windows[0].usedPercent=80;}},
  {name:'second mandatory quota window exhausted',expected:'PREFLIGHT_QUOTA_INELIGIBLE',change:f=>{f.quota![0].windows.push({...f.quota![0].windows[0],id:'secondary',usedPercent:99});}},
  {name:'unconfirmed subscription',expected:'PREFLIGHT_QUOTA_INELIGIBLE',change:f=>{f.quota![0].entitlement='unknown';}},
];
for(const id of EVIDENCE_IDS){
  failures.push({name:id+' missing',expected:'PREFLIGHT_EVIDENCE_MISSING',change:f=>{rec(f).evidence=rec(f).evidence.filter(e=>e.id!==id);}});
  failures.push({name:id+' invalid',expected:'PREFLIGHT_EVIDENCE_INVALID',change:f=>{rec(f).evidence.find(e=>e.id===id)!.valid=false;}});
}
for(const spec of failures)test('D mandatory check refuses '+spec.name,()=>withStore(async store=>{
  const f=facts();spec.change(f);const before=JSON.stringify(f),d=decide(f);assert.equal(d.passed,false);assert(d.failures.includes(spec.expected),d.failures.join(','));assert.equal(JSON.stringify(f),before);
  let invoked=0;await assert.rejects(gatedInvoke(store,null,acceptance(),async()=>f,async()=>{invoked++;}),e=>{
    assert(code('PREFLIGHT_FAILED')(e));assert.deepEqual((e as SafeError&{decision:unknown}).decision,d);return true;});
  assert.equal(invoked,0);assert.deepEqual(auditDecisions(store).map(a=>a.passed),[false]);assert(store.verifyAudit().valid);
}));

test('D every failure is reported in fixed check order and frozen inputs remain unchanged',()=>{
  const f=facts();rec(f).source.fingerprint='0'.repeat(64);rec(f).createdAt=new Date(NOW-DAY-1).toISOString();f.record!.anchored=false;rec(f).typecheck.exitCode=2;
  Object.assign(sum(f),{tests:5,pass:0,fail:1,cancelled:1,skipped:2,todo:1,failingNames:['failed','cancelled'],skippedNames:[HISTORICAL_SKIP,'unexpected'],todoNames:['later']});rec(f).tests.exitCode=1;
  rec(f).evidence=[];f.registry.providers={};f.toolchain=false;f.conformance=null;f.quota=null;
  const auth={reference:'one exact test only',exceptions:[{check:'test',name:'failed'}]},before=JSON.stringify({f,auth});freeze(f);freeze(auth);
  const a=decide(f,auth),b=decide(f,auth);assert.deepEqual(a,b);assert.equal(JSON.stringify({f,auth}),before);
  assert.deepEqual(a.checks.map(c=>c.id),['requirement-registered','authorization-valid','record-present','record-anchored','record-valid','record-current-source','record-fresh','typecheck',
    'tests-consistent','tests-run','tests-no-failures','tests-no-todo','tests-only-allowed-skips',...EVIDENCE_IDS.map(id=>'evidence:'+id),'provider-qualified','toolchain','sandbox-ready','quota']);
  // The unexcepted cancellation also leaves the non-zero exit unexplained (PREFLIGHT_TESTS_NOT_RUN).
  assert.deepEqual(a.failures,['PREFLIGHT_RECORD_UNANCHORED','PREFLIGHT_RECORD_STALE','PREFLIGHT_RECORD_EXPIRED','PREFLIGHT_TYPECHECK_FAILED','PREFLIGHT_TESTS_NOT_RUN','PREFLIGHT_TEST_FAILED',
    'PREFLIGHT_TEST_TODO','PREFLIGHT_TEST_SKIPPED','PREFLIGHT_EVIDENCE_MISSING','PREFLIGHT_PROVIDER_UNQUALIFIED','PREFLIGHT_TOOLCHAIN_UNAVAILABLE','PREFLIGHT_SANDBOX_UNVERIFIED','PREFLIGHT_QUOTA_INELIGIBLE']);
  assert.deepEqual(a.exceptionsApplied,[{check:'test',name:'failed',outcome:'fail'}]);
});

test('D exact record/sandbox expiry and clock-skew boundaries are inclusive, one millisecond beyond is refused',()=>{
  for(const [age,allowed] of [[DAY,true],[DAY+1,false],[-60000,true],[-60001,false]] as const){const f=facts();rec(f).createdAt=new Date(NOW-age).toISOString();assert.equal(decide(f).passed,allowed,'record age '+age);}
  for(const [age,allowed] of [[7*DAY,true],[7*DAY+1,false],[-60000,true],[-60001,false]] as const){const f=facts();f.conformance!.createdAt=new Date(NOW-age).toISOString();assert.equal(decide(f).passed,allowed,'sandbox age '+age);}
});

test('D all integer planned-session counts 1..50 reach quota accounting; malformed counts are refused',()=>{
  const f=facts();f.config.quotaGuard.defaultShortWindowPoints=1;f.config.quotaGuard.defaultLongWindowPoints=1;
  for(let n=1;n<=50;n++){f.plannedSessions=n;const d=decide(f);assert.equal(d.passed,true,JSON.stringify({n,failures:d.failures}));assert.equal(d.checks.at(-1)!.detail.plannedSessions,n);}
  for(const n of [0,-1,51,1.5,NaN,Infinity]){f.plannedSessions=n;assert.deepEqual(decide(f).failures,['PREFLIGHT_QUOTA_INELIGIBLE']);}
  f.plannedSessions=undefined;assert.equal(decide(f).passed,true);
});

test('D both production profiles omit test records but enforce their own registered sandbox, qualification and quota',()=>{
  for(const name of ['native-production-task','native-ceo-session']){
    const req=requirement(name),f=facts();f.record=null;f.sourceFingerprint=null;f.conformance!.profile=req.sandbox!.profile;
    assert.equal(evaluatePreflight(req,f).passed,true);assert.deepEqual(evaluatePreflight(req,f).checks.map(c=>c.id),['requirement-registered','provider-qualified','toolchain','sandbox-ready','quota']);
    f.registry.providers.codex!.qualified[0].revoked={at:new Date(NOW).toISOString(),reason:'synthetic'};f.quota=null;
    assert.deepEqual(evaluatePreflight(req,f).failures,['PREFLIGHT_PROVIDER_UNQUALIFIED','PREFLIGHT_QUOTA_INELIGIBLE']);
  }
});

test('D requirement registration refuses every weakening and the registered tree is frozen at every depth',()=>{
  for(const mutate of [(r:ReturnType<typeof acceptance>)=>{r.record!.maxAgeMs++;},(r:ReturnType<typeof acceptance>)=>{r.record!.requiredEvidence=r.record!.requiredEvidence.slice(1);},
    (r:ReturnType<typeof acceptance>)=>{r.record!.allowedSkips=[...r.record!.allowedSkips,'new skip'];},(r:ReturnType<typeof acceptance>)=>{r.profile='production';},
    (r:ReturnType<typeof acceptance>)=>{r.provider.level='offline';},(r:ReturnType<typeof acceptance>)=>{r.sandbox!.profile='native-workspace';},
    (r:ReturnType<typeof acceptance>)=>{r.sandbox=null;},(r:ReturnType<typeof acceptance>)=>{r.quota=null;}]){
    const req=acceptance();mutate(req);const d=evaluatePreflight(req,facts());assert.equal(d.checks[0].id,'requirement-registered');assert.equal(d.checks[0].passed,false);assert(d.failures.includes('PREFLIGHT_REQUIREMENT_UNKNOWN'));
  }
  const visit=(v:any)=>{if(v&&typeof v==='object'){assert(Object.isFrozen(v));assert.throws(()=>Object.defineProperty(v,'injected',{value:true}),TypeError);Object.values(v).forEach(visit);}};visit(PREFLIGHT_REQUIREMENTS);
  const clone=acceptance();clone.record!.requiredEvidence=[];assert.equal(acceptance().record!.requiredEvidence.length,4);assert.equal(decide().passed,true);
});

test('D exceptions match complete case-sensitive names, include cancellations and never cover TODO',()=>{
  const f=facts();Object.assign(sum(f),{tests:6,pass:2,fail:1,cancelled:1,skipped:2,failingNames:['failed # special','cancelled'],skippedNames:[HISTORICAL_SKIP,'optional']});rec(f).tests.exitCode=1;
  const auth={reference:'explicit names',exceptions:['failed # special','cancelled','optional'].map(name=>({check:'test',name}))};assert.equal(decide(f,auth).passed,true);
  for(const badName of ['Failed # special','failed #','failed # special ','.*']){const a=structuredClone(auth);a.exceptions[0].name=badName;assert(decide(f,a).failures.includes('PREFLIGHT_TEST_FAILED'));}
  sum(f).todo=1;sum(f).todoNames=['later'];sum(f).pass--;auth.exceptions.push({check:'test',name:'later'});assert(decide(f,auth).failures.includes('PREFLIGHT_TEST_TODO'));
});

test('D malformed/unsupported authorizations fail closed; no exception can waive non-test readiness',()=>{
  for(const authorization of [{},[],{reference:' ',exceptions:[]},{reference:'r'.repeat(201),exceptions:[]},{reference:'r',exceptions:null},
    {reference:'r',exceptions:[null]},{reference:'r',exceptions:[{check:1,name:'x'}]},{reference:'r',exceptions:[{check:'test',name:''}]},
    {reference:'r',exceptions:Array.from({length:21},()=>({check:'test',name:'x'}))}])assert(decide(facts(),authorization as any).failures.includes('PREFLIGHT_AUTHORIZATION_INVALID'));
  for(const check of ['typecheck','evidence','provider','sandbox','quota','record','tests','Test'])assert(decide(facts(),{reference:'u',exceptions:[{check,name:'anything'}]}).failures.includes('PREFLIGHT_EXCEPTION_UNSUPPORTED'));
  for(const spec of failures.filter(x=>!['PREFLIGHT_TEST_FAILED','PREFLIGHT_TEST_SKIPPED'].includes(x.expected))){const f=facts();spec.change(f);
    const d=decide(f,{reference:'test-only',exceptions:[{check:'test',name:'anything'}]});assert.equal(d.passed,false,spec.name);assert(d.failures.includes(spec.expected));}
});

// D-F2 (fixed): the gate re-validates the record and treats the counters as authoritative. These were CONTRACT GAP
// witnesses of the opposite behavior before the fix.
test('D-F2 evaluator refuses invalid record discriminants and every summary whose counters, names or exit status disagree',()=>{
  for(const change of [(f:PreflightInputs)=>{(rec(f) as any).version=2;},(f:PreflightInputs)=>{(rec(f) as any).kind='unverified-record';},
    (f:PreflightInputs)=>{(rec(f) as any).typecheck=null;},(f:PreflightInputs)=>{(rec(f).evidence as any)=[{id:1,valid:true}];}]){
    const f=facts();change(f);assert.throws(()=>validateRecord(rec(f)),code('PREFLIGHT_RECORD_INVALID'));
    const d=decide(f);assert.equal(d.passed,false);assert.deepEqual(d.failures,['PREFLIGHT_RECORD_INVALID']);
  }
  const cases:[string,(f:PreflightInputs)=>void,string[]][]=[
    ['unnamed failure',f=>{sum(f).fail=1;sum(f).pass--;},['PREFLIGHT_TEST_OUTPUT_INVALID','PREFLIGHT_TEST_FAILED']],
    ['unnamed failure with matching exit',f=>{sum(f).fail=1;sum(f).pass--;rec(f).tests.exitCode=1;},['PREFLIGHT_TEST_OUTPUT_INVALID','PREFLIGHT_TESTS_NOT_RUN','PREFLIGHT_TEST_FAILED']],
    ['unnamed cancellation',f=>{sum(f).cancelled=1;sum(f).pass--;},['PREFLIGHT_TEST_OUTPUT_INVALID','PREFLIGHT_TEST_FAILED']],
    ['skip counted but unnamed',f=>{sum(f).skippedNames=[];},['PREFLIGHT_TEST_OUTPUT_INVALID','PREFLIGHT_TEST_SKIPPED']],
    ['todo named but uncounted',f=>{sum(f).todoNames=['unfinished'];},['PREFLIGHT_TEST_OUTPUT_INVALID','PREFLIGHT_TEST_TODO']],
    ['pass inflated',f=>{sum(f).pass=999;},['PREFLIGHT_TEST_OUTPUT_INVALID']],
    ['tests deflated',f=>{sum(f).tests=3;},['PREFLIGHT_TEST_OUTPUT_INVALID']],
    ['named failure with exit zero',f=>{sum(f).fail=1;sum(f).pass--;sum(f).failingNames=['x'];},['PREFLIGHT_TEST_OUTPUT_INVALID','PREFLIGHT_TEST_FAILED']],
  ];
  for(const [name,change,expected] of cases){const f=facts();change(f);assert.doesNotThrow(()=>validateRecord(rec(f)),name);
    const d=decide(f);assert.equal(d.passed,false,name);assert.deepEqual(d.failures,expected,name);}
});

test('D-F2 a failing test cannot hide behind excepted, allowed or expected names',()=>{
  const failing=(names:string[],over:Partial<TestSummary>={})=>{const f=facts();Object.assign(sum(f),{tests:4+names.length,pass:3,fail:names.length,failingNames:names},over);rec(f).tests.exitCode=1;return f;};
  const auth={reference:'user names one flaky test',exceptions:[{check:'test',name:'flaky'}]};
  assert.equal(decide(failing(['flaky']),auth).passed,true,'the one named failure is excepted');
  // A second failing test that carries the same name is a different outcome the user never named.
  assert(decide(failing(['flaky','flaky']),auth).failures.includes('PREFLIGHT_TEST_FAILED'));
  assert.deepEqual(decide(failing(['flaky','flaky']),auth).exceptionsApplied,[]);
  // Two failures counted, one named: the counter decides.
  const hidden=failing(['flaky'],{tests:6,fail:2});assert(decide(hidden,auth).failures.includes('PREFLIGHT_TEST_FAILED'));assert(decide(hidden,auth).failures.includes('PREFLIGHT_TEST_OUTPUT_INVALID'));
  // An excepted failure with exit status zero is a contradiction, not an exception.
  const zero=failing(['flaky']);rec(zero).tests.exitCode=0;assert.deepEqual(decide(zero,auth).failures,['PREFLIGHT_TEST_OUTPUT_INVALID']);
  // The historical skip covers exactly one skipped test of that name.
  const twice=facts();Object.assign(sum(twice),{tests:5,skipped:2,skippedNames:[HISTORICAL_SKIP,HISTORICAL_SKIP]});assert.deepEqual(decide(twice).failures,['PREFLIGHT_TEST_SKIPPED']);
  // End to end through the parser: a failing nested test under a parent whose failure is excepted still fails the gate.
  const output=tap(['    ok 1 - expected child','    not ok 2 - concealed child','    1..2','not ok 1 - flaky','ok 2 - '+HISTORICAL_SKIP+' # SKIP absent'],{tests:4,pass:1,fail:2,skipped:1},'1..2');
  const parsed=parseTapSummary(output);assert.deepEqual(parsed.failingNames,['concealed child','flaky']);
  const f=facts();rec(f).tests.summary=parsed;rec(f).tests.exitCode=1;assert.deepEqual(decide(f,auth).failures,['PREFLIGHT_TESTS_NOT_RUN','PREFLIGHT_TEST_FAILED']);
});

test('D-F2 an anchored record with one unnamed failed test never reaches the invocation spy',()=>withLedger(async ledger=>{
  const f=facts();sum(f).fail=1;sum(f).pass--;ledger.save(rec(f));f.record=ledger.latest();assert.equal(f.record.anchored,true);
  let invoked=0;await assert.rejects(gatedInvoke(ledger.store,null,acceptance(),async()=>f,async()=>{invoked++;}),code('PREFLIGHT_FAILED'));assert.equal(invoked,0);
  assert.deepEqual(auditDecisions(ledger.store).map(d=>[d.passed,d.failures]),[[false,['PREFLIGHT_TEST_OUTPUT_INVALID','PREFLIGHT_TEST_FAILED']]]);
}));

// D-F3 (fixed): one verification per evidence id; any duplicate is refused in either order, whatever the copies say.
test('D-F3 duplicate evidence ids are refused in both orders, conflicting or identical, by the gate and by the ledger',()=>withLedger(async(ledger,root)=>{
  for(const id of EVIDENCE_IDS)for(const second of [false,true]){
    const copy={id,valid:second,detail:{reason:'synthetic second verification'}};
    for(const order of ['valid-first','duplicate-first'] as const){
      const f=facts();rec(f).evidence=order==='valid-first'?[...rec(f).evidence,copy]:[copy,...rec(f).evidence];
      const d=decide(f);assert.equal(d.passed,false,id+order);assert.deepEqual(d.failures,['PREFLIGHT_EVIDENCE_DUPLICATE'],id+order);
      assert.throws(()=>validateRecord(rec(f)),code('PREFLIGHT_EVIDENCE_DUPLICATE'));
      const count=ledger.store.verifyAudit().count;assert.throws(()=>ledger.save(rec(f)),code('PREFLIGHT_EVIDENCE_DUPLICATE'));assert.equal(ledger.store.verifyAudit().count,count,'nothing anchored');
    }
  }
  // A duplicate record written and anchored by hand (outside save) is not read back, so it cannot authorize.
  const r=record();r.evidence.push({id:'n4.2-live',valid:false,detail:{}});const text=JSON.stringify(r,null,2)+'\n',name='forged-duplicate.json';
  fs.writeFileSync(path.join(root,'records',name),text);ledger.store.audit(null,'preflight.record',{file:name,sha256:digest(text)});
  const f=facts();f.record=ledger.latest();assert.equal(f.record.record,null);let invoked=0;
  await assert.rejects(gatedInvoke(ledger.store,null,acceptance(),async()=>f,async()=>{invoked++;}),code('PREFLIGHT_FAILED'));assert.equal(invoked,0);
}));

// ----- Invocation provenance, audit ordering, collection and write failure -----
test('D decision and exception audits exist before invocation; only the actual frozen pass has provenance',()=>withStore(async store=>{
  const f=facts();sum(f).fail=1;sum(f).pass--;sum(f).failingNames=['named exception'];rec(f).tests.exitCode=1;
  const auth={reference:'explicit exception',exceptions:[{check:'test',name:'named exception'}]};let authentic:PreflightPass|undefined;
  await gatedInvoke(store,null,acceptance(),async()=>f,async pass=>{
    authentic=pass;assert(Object.isFrozen(pass));assert(isPreflightPass(pass));const rows=store.db.prepare('SELECT kind,detail_json FROM actions ORDER BY seq').all() as {kind:string;detail_json:string}[];
    assert.deepEqual(rows.map(r=>r.kind),['preflight.decision','preflight.exception_applied']);const d=JSON.parse(rows[0].detail_json);assert.equal(d.decisionSha256,pass.decisionSha256);
    assert.equal(d.passed,true);assert.equal(JSON.parse(rows[1].detail_json).reference,auth.reference);assert(store.verifyAudit().valid);
  },auth);
  assert(authentic);for(const fake of [null,{},structuredClone(authentic),{...authentic},Object.freeze({...authentic}),Object.create(authentic)])assert.equal(isPreflightPass(fake),false);
  assert.equal(isPreflightPass(authentic),true);
}));

test('D thrown or malformed collection inputs are audited without exposing diagnostics and invoke zero times',()=>withStore(async store=>{
  let invoked=0;const secretDiagnostic='synthetic-private-diagnostic-do-not-store';
  for(const collect of [async()=>{throw new Error(secretDiagnostic);},async()=>{throw new SafeError('SYNTHETIC_COLLECT_FAILURE',secretDiagnostic);},async()=>({}) as PreflightInputs])
    await assert.rejects(gatedInvoke(store,null,acceptance(),collect,async()=>{invoked++;}),code('PREFLIGHT_FAILED'));
  assert.equal(invoked,0);const d=auditDecisions(store);assert.equal(d.length,3);assert(d.every(a=>!a.passed&&a.failures.join(',')==='PREFLIGHT_INPUTS_UNAVAILABLE'));
  assert(!JSON.stringify(d).includes(secretDiagnostic));assert.deepEqual(d.map(a=>a.checks[0].detail.error),['INTERNAL','SYNTHETIC_COLLECT_FAILURE','INTERNAL']);assert(store.verifyAudit().valid);
}));

test('D a refused audit write stops invocation even when all readiness facts pass',()=>withStore(async store=>{
  store.db.exec("CREATE TRIGGER synthetic_audit_refusal BEFORE INSERT ON actions BEGIN SELECT RAISE(ABORT,'synthetic audit refusal');END;");
  let invoked=0;await assert.rejects(gatedInvoke(store,null,acceptance(),async()=>facts(),async()=>{invoked++;}),/synthetic audit refusal/);
  assert.equal(invoked,0);assert.deepEqual(auditDecisions(store),[]);
}));

test('D replayed authorization/reference and an earlier authentic pass never excuse newly failed mandatory checks',()=>withStore(async store=>{
  const auth={reference:'same-user-task-reference',exceptions:[]};let calls=0,oldPass:PreflightPass|undefined;
  await gatedInvoke(store,null,acceptance(),async()=>facts(),async p=>{oldPass=p;calls++;},auth);assert(oldPass&&isPreflightPass(oldPass));
  for(const spec of failures){const f=facts();spec.change(f);await assert.rejects(gatedInvoke(store,null,acceptance(),async()=>f,async()=>{calls++;},auth),code('PREFLIGHT_FAILED'));}
  assert.equal(calls,1);assert.equal(auditDecisions(store).length,failures.length+1);assert(auditDecisions(store).slice(1).every(d=>!d.passed));
}));

// ----- Record ledger: append-only files, anchor/chain integrity, stale and conflicting replays -----
test('D ledger wx refuses duplicate record writes without adding an authorization audit row',()=>withLedger(ledger=>{
  const r=record(),saved=ledger.save(r),bytes=fs.readFileSync(saved.file),count=ledger.store.verifyAudit().count;
  assert.throws(()=>ledger.save(r),(e:unknown)=>(e as NodeJS.ErrnoException).code==='EEXIST');assert.equal(ledger.store.verifyAudit().count,count);assert.deepEqual(fs.readFileSync(saved.file),bytes);
  assert.equal(ledger.latest().anchored,true);
}));

for(const damage of ['edited-file','malformed-file','missing-file','missing-anchor','tampered-chain'] as const)test('D ledger '+damage+' cannot authorize invocation',()=>withLedger(async ledger=>{
  const r=record(),saved=ledger.save(r);
  if(damage==='edited-file'){const changed=structuredClone(r);changed.typecheck.exitCode=1;fs.writeFileSync(saved.file,JSON.stringify(changed));}
  else if(damage==='malformed-file')fs.writeFileSync(saved.file,'{broken');
  else if(damage==='missing-file')fs.unlinkSync(saved.file);
  else if(damage==='missing-anchor')ledger.store.db.exec("DELETE FROM actions WHERE kind='preflight.record'");
  else ledger.store.db.exec("UPDATE actions SET detail_json='{}' WHERE kind='preflight.record'");
  const holder=ledger.latest();assert.equal(holder.anchored,false);if(damage!=='edited-file')assert.equal(holder.record,null);
  const f=facts();f.record=holder;let invoked=0;await assert.rejects(gatedInvoke(ledger.store,null,acceptance(),async()=>f,async()=>{invoked++;}),code('PREFLIGHT_FAILED'));assert.equal(invoked,0);
}));

test('D forged fresh anchor metadata cannot freshen an expired record, and path traversal anchors are refused',()=>withLedger(async(ledger,root)=>{
  const r=record();r.createdAt=new Date(NOW-2*DAY).toISOString();const saved=ledger.save(r);
  ledger.store.audit(null,'preflight.record',{file:path.basename(saved.file),sha256:saved.sha256,createdAt:new Date(NOW).toISOString(),fingerprint:FP});
  const f=facts();f.record=ledger.latest();assert.equal(f.record.anchored,true);assert(decide(f).failures.includes('PREFLIGHT_RECORD_EXPIRED'));
  fs.writeFileSync(path.join(root,'outside-record.json'),JSON.stringify(record()));ledger.store.audit(null,'preflight.record',{file:'../outside-record.json',sha256:digest(JSON.stringify(record()))});
  assert.equal(ledger.latest().anchored,false);assert.equal(ledger.latest().record,null);
}));

// ----- Fake record runner and source binding. No real tsc, test process or provider is invoked here. -----
function runner(output=tap(),change?:(stage:'typecheck'|'tests'|'evidence')=>void){
  const calls:{argv:string[];keepStdout:boolean;timeoutMs:number}[]=[];
  const fake:RecordRunner={now:()=>new Date(NOW),run:async(argv,options)=>{calls.push({argv:[...argv],...options});change?.(options.keepStdout?'tests':'typecheck');
    return {exitCode:0,failure:null,durationMs:1,stdout:options.keepStdout?output:'synthetic-typecheck-raw-output'};},
    evidence:async()=>{change?.('evidence');return EVIDENCE_IDS.map(id=>({id,valid:true,detail:{}}));}};
  return {fake,calls};
}
function project(root:string){const p=path.join(root,'project');fs.mkdirSync(path.join(p,'src'),{recursive:true});fs.writeFileSync(path.join(p,'src','a.ts'),'export const a=1;\n');return p;}

test('D producer stores only outcomes, exact names and TAP hash; raw diagnostics never enter record or ledger',()=>withLedger(async(ledger,root)=>{
  const p=project(root),privateText='synthetic-raw-diagnostic-only',output=tap(['# '+privateText,'ok 1 - allowed name','ok 2 - '+HISTORICAL_SKIP+' # SKIP synthetic reason'],{tests:2,pass:1,skipped:1},'1..2');
  const r=runner(output),produced=await producePreflightRecord(p,'C:\\synthetic-node.exe',r.fake);assert.equal(produced.tests.outputSha256,digest(output));
  assert.deepEqual(produced.tests.summary!.skippedNames,[HISTORICAL_SKIP]);assert.equal(produced.createdAt,new Date(NOW).toISOString());assert.deepEqual(produced.source,sourceFingerprint(p));
  assert.equal(r.calls.length,2);assert.equal(r.calls[0].keepStdout,false);assert(r.calls[0].argv.includes('--noEmit'));assert.equal(r.calls[1].keepStdout,true);assert(r.calls[1].argv.includes('--test-reporter=tap'));
  const saved=ledger.save(produced),audit=ledger.store.db.prepare('SELECT detail_json FROM actions').all();
  for(const text of [JSON.stringify(produced),fs.readFileSync(saved.file,'utf8'),JSON.stringify(audit)]){assert(!text.includes(privateText));assert(!text.includes('synthetic-typecheck-raw-output'));assert(!text.includes('stdout'));}
}));

for(const stage of ['typecheck','tests','evidence'] as const)test('D producer refuses source mutation during '+stage,async()=>{
  const root=scratch();try{const p=project(root),r=runner(tap(),current=>{if(current===stage)fs.appendFileSync(path.join(p,'src','a.ts'),'// changed\n');});
    await assert.rejects(producePreflightRecord(p,'C:\\synthetic-node.exe',r.fake),code('PREFLIGHT_SOURCE_CHANGED'));}finally{cleanup(root);}
});

test('D every fingerprint root affects source binding, including a previously missing root',async()=>{
  const root=scratch();try{const p=project(root);for(const name of FINGERPRINT_ROOTS){const before=sourceFingerprint(p).fingerprint,full=path.join(p,name);
    if(name.endsWith('.json')){fs.mkdirSync(path.dirname(full),{recursive:true});fs.writeFileSync(full,'{"synthetic":true}\n');}else{fs.mkdirSync(full,{recursive:true});fs.writeFileSync(path.join(full,'witness.txt'),'synthetic\n');}
    assert.notEqual(sourceFingerprint(p).fingerprint,before,name);}
    const r=await producePreflightRecord(p,'C:\\synthetic-node.exe',runner().fake);fs.appendFileSync(path.join(p,'src','a.ts'),'// after recording\n');
    const f=facts();f.sourceFingerprint=sourceFingerprint(p).fingerprint;f.record={record:r,anchored:true,sha256:'e'.repeat(64)};assert(decide(f).failures.includes('PREFLIGHT_RECORD_STALE'));
  }finally{cleanup(root);}
});

for(const name of ['src','scripts','test','tools','src/nested'] as const)test('D fingerprint junction at '+name+' is refused before any runner command',async()=>{
  const root=scratch();let link:string|undefined;try{
    const p=path.join(root,'project'),target=path.join(root,'target');fs.mkdirSync(p);fs.mkdirSync(target);fs.writeFileSync(path.join(target,'a.ts'),'synthetic\n');
    link=path.join(p,...name.split('/'));fs.mkdirSync(path.dirname(link),{recursive:true});fs.symlinkSync(target,link,'junction');
    const r=runner();assert.throws(()=>sourceFingerprint(p),code('PREFLIGHT_SOURCE_LINK'));await assert.rejects(producePreflightRecord(p,'C:\\synthetic-node.exe',r.fake),code('PREFLIGHT_SOURCE_LINK'));assert.equal(r.calls.length,0);
  }finally{if(link&&fs.lstatSync(link,{throwIfNoEntry:false})?.isSymbolicLink())fs.unlinkSync(link);cleanup(root);}
});

test('D malformed runner output remains unusable even with exit zero and a named-test exception',()=>withLedger(async(ledger,root)=>{
  const p=project(root),produced=await producePreflightRecord(p,'C:\\synthetic-node.exe',runner('unreadable output').fake);assert.equal(produced.tests.summary,null);
  ledger.save(produced);const f=facts();f.sourceFingerprint=produced.source.fingerprint;f.record=ledger.latest();let calls=0;
  await assert.rejects(gatedInvoke(ledger.store,null,acceptance(),async()=>f,async()=>{calls++;},{reference:'u',exceptions:[{check:'test',name:'unreadable output'}]}),code('PREFLIGHT_FAILED'));assert.equal(calls,0);
}));

test('D-F1 incomplete TAP from a fake runner is recorded without a summary and cannot authorize the invocation spy',()=>withLedger(async(ledger,root)=>{
  const p=project(root);let calls=0;
  const outputs=[tap(undefined,{},null),tap(undefined,{},'1..9'),tap()+'Bail out! stopped\n',tap(undefined,{pass:0}),tap().split('\n').slice(0,4).join('\n')+'\n'];
  for(const output of outputs){
    const produced=await producePreflightRecord(p,'C:\\synthetic-node.exe',runner(output).fake);assert.equal(produced.tests.summary,null);assert.equal(produced.tests.outputSha256,digest(output));
    ledger.save(produced);const f=facts();f.sourceFingerprint=produced.source.fingerprint;f.record=ledger.latest();assert.equal(f.record.anchored,true);
    await assert.rejects(gatedInvoke(ledger.store,null,acceptance(),async()=>f,async()=>{calls++;},{reference:'u',exceptions:[{check:'test',name:'ordinary'}]}),code('PREFLIGHT_FAILED'));
  }
  assert.equal(calls,0,'no incomplete output authorizes; no model/session/provider exists here');assert.equal(ledger.store.verifyAudit().valid,true);
  const d=auditDecisions(ledger.store);assert.equal(d.length,outputs.length);assert(d.every(x=>!x.passed&&x.failures.includes('PREFLIGHT_TEST_OUTPUT_INVALID')));
}));

test('D-F1 regression: complete fake-runner output still records, anchors and authorizes exactly once',()=>withLedger(async(ledger,root)=>{
  const p=project(root),output=tap(['ok 1 - ordinary','ok 2 - '+HISTORICAL_SKIP+' # SKIP synthetic'],{tests:2,pass:1,skipped:1},'1..2');
  const produced=await producePreflightRecord(p,'C:\\synthetic-node.exe',runner(output).fake);ledger.save(produced);
  const f=facts();f.sourceFingerprint=produced.source.fingerprint;f.record=ledger.latest();let calls=0;
  await gatedInvoke(ledger.store,null,acceptance(),async()=>f,async pass=>{assert(isPreflightPass(pass));calls++;});assert.equal(calls,1);
}));

test('D-F3 a runner that reports one evidence id twice produces a record the ledger refuses to anchor',()=>withLedger(async(ledger,root)=>{
  const p=project(root),r=runner();r.fake.evidence=async()=>[...EVIDENCE_IDS.map(id=>({id,valid:true,detail:{}})),{id:'r0-archive',valid:false,detail:{}}];
  const produced=await producePreflightRecord(p,'C:\\synthetic-node.exe',r.fake);assert.throws(()=>ledger.save(produced),code('PREFLIGHT_EVIDENCE_DUPLICATE'));
  assert.deepEqual(ledger.latest(),{record:null,anchored:false,sha256:null});
}));
