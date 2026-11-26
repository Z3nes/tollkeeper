// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {PROJECT,defaults} from '../src/config.ts';
import {SafeError} from '../src/security.ts';
import type {QuotaSnapshot} from '../src/types.ts';
import {recordQualification} from '../src/providers/versions.ts';
import {globMatch} from '../src/repository/inspection.ts';
import {assertPattern,foldCase,grantReserve,pathTextProblem,patternCovered,patternsOverlap,UNSUPPORTED_CAPABILITIES,validateNativeGrant} from '../src/native/grant.ts';
import type {NativeGrant} from '../src/native/grant.ts';
import {DECISION_LIMITS,parseCeoDecision,proposalSessionCap,strandedTasks,validateCeoDecision} from '../src/native/ceo-decision.ts';
import type {CeoDecision,DecisionParseCode,LedgerView,TaskProposal} from '../src/native/ceo-decision.ts';
import {executeGrantTask,NativeGrantState,recoverNativeGrant} from '../src/native/grant-runner.ts';
import type {GrantTaskRuntime} from '../src/native/grant-runner.ts';
import {NativeEventCollector} from '../src/native/exec-events.ts';
import {removeTree} from '../src/native/manifest.ts';
import type {NativeSessionRequest,NativeSessionResult} from '../src/native/session.ts';

// Independent fixtures: no imports from another test, CLI, network, subprocess or wall-clock eligibility checks.
const NOW=Date.parse('2026-12-03T12:00:00.000Z'),SHA='a'.repeat(64),THREAD='11111111-1111-4111-8111-111111111111';
const digest=(s:string)=>createHash('sha256').update(s).digest('hex');
const code=(c:string)=>(e:unknown)=>e instanceof SafeError&&e.code===c;
const grant=():NativeGrant=>({version:1,kind:'native-grant',goal:'Independently verify a bounded source change.',repository:{source:'D:\\synthetic-source'},
  scope:{paths:['src/**','test/**'],deletePaths:['src/obsolete/**'],protectedPaths:['src/secret/**'],maxFiles:4,maxTotalBytes:8192},
  commands:[{id:'check',argv:['{node}','--test'],expectExit:0,timeoutMs:1000},{id:'syntax',argv:['{node}','--check','src/a.mjs'],expectExit:0,timeoutMs:1000}],requiredCommands:['check'],
  models:['ceo','worker','reviewer'].map(role=>({role:role as 'ceo'|'worker'|'reviewer',model:'gpt-6.1-sol',efforts:['low']})),
  limits:{maxTasks:8,maxTaskSessions:30,maxCeoSessions:12,maxRepairsPerTask:3,maxFollowUpsPerTask:2,maxConcurrentSessions:1,sessionTimeoutMs:5000,ceoTimeoutMs:5000},
  review:{required:true},quota:{minRemainingPercent:20},capabilities:{persistentWorkerSessions:true,ceoResearch:false,commandNetwork:false,paidApi:false,gitCommit:false,gitPush:false,publish:false,deploy:false,applyToRepository:false}});
const proposal=(key='a'):TaskProposal=>({key,objective:'Change one source file.',dependsOn:[],scope:{paths:['src/'+key+'.mjs'],deletePaths:[],maxFiles:1,maxTotalBytes:1024},
  worker:{model:'gpt-6.1-sol',effort:'low'},review:{model:'gpt-6.1-sol',effort:'low',objective:null},verification:['check'],limits:{maxRepairs:0,maxReviews:1},
  persistentWorker:false,commandNetwork:false,rationale:'A bounded task.'});
const plan=(...tasks:TaskProposal[]):CeoDecision=>({kind:'plan',summary:'Perform bounded work.',tasks,followUp:null,escalation:null});
const complete=():CeoDecision=>({kind:'complete',summary:'Work has finished.',tasks:[],followUp:null,escalation:null});
const follow=(of:string,p:TaskProposal):CeoDecision=>({kind:'follow_up',summary:'Retry within the original scope.',tasks:[],followUp:{of,task:p},escalation:null});
const escalate=():CeoDecision=>({kind:'escalate',summary:'Need clarification.',tasks:[],followUp:null,escalation:{needs:['clarification'],question:'Which behavior is intended?'}});
const empty=():LedgerView=>({tasks:[],taskSessionsCommitted:0,ceoSessionsUsed:0});
const row=(key:string,status:LedgerView['tasks'][number]['status']='rejected',over:Partial<LedgerView['tasks'][number]>={}):LedgerView['tasks'][number]=>
  ({key,status,paths:['src/'+key+'.mjs'],deletePaths:[],dependsOn:[],followUpOf:null,sessionCap:2,sessionsSpent:status==='queued'||status==='running'?null:2,...over});
const view=(tasks:LedgerView['tasks'],committed=tasks.length*2):LedgerView=>({tasks,taskSessionsCommitted:committed,ceoSessionsUsed:1});
const codes=(d:CeoDecision,g=grant(),l=empty())=>{const r=validateCeoDecision(d,g,l);return r.ok?[]:[...new Set(r.violations.map(v=>v.code))].sort();};
const parsedCode=(raw:string|null|undefined)=>{const r=parseCeoDecision(raw);return r.ok?'accepted':r.code;};
const at=(value:any,parts:string[]):any=>parts.reduce((v,k)=>v[k],value);
const freeze=<T,>(v:T):T=>{if(v&&typeof v==='object'){Object.values(v).forEach(freeze);Object.freeze(v);}return v;};

// ----- Grant shape, capabilities, pattern language and bounded soundness witnesses -----
const grantObjects=[[],['repository'],['scope'],['commands','0'],['models','0'],['limits'],['review'],['quota'],['capabilities']];
for(const parts of grantObjects)test('B grant exact keys at '+(parts.join('.')||'root')+': missing, extra and prototype-named own keys',()=>{
  for(const kind of ['missing','extra','__proto__','constructor']){
    const g=grant(),o=at(g,parts);
    if(kind==='missing')delete o[Object.keys(o)[0]];
    else Object.defineProperty(o,kind,{value:true,enumerable:true,configurable:true});
    assert.throws(()=>validateNativeGrant(g),code('GRANT_INVALID'),kind);
  }
});

test('B grant role requirements, model-specific efforts and deep copy resist caller-side authority mutation',()=>{
  for(const role of ['ceo','worker','reviewer']){const g=grant();g.models=g.models.filter(m=>m.role!==role);assert.throws(()=>validateNativeGrant(g),code('GRANT_INVALID'),role);}
  const optional=grant();optional.review.required=false;optional.models=optional.models.filter(m=>m.role!=='reviewer');assert.doesNotThrow(()=>validateNativeGrant(optional));
  for(const effort of ['ultra','bogus']){const g=grant();g.models[1]={role:'worker',model:'gpt-6-luna',efforts:[effort as any]};assert.throws(()=>validateNativeGrant(g),code('EFFORT_UNSUPPORTED'));}
  const input=grant(),copy=validateNativeGrant(input);input.scope.paths.push('foreign/**');input.limits.maxTasks=32;input.models[0].efforts.push('high');
  assert.deepEqual(copy,grant());copy.commands[0].argv.push('different');assert.equal(input.commands[0].argv.length,2);
});

test('B every unsupported grant capability, combinations and valid concurrency boundaries fail closed',()=>{
  for(const cap of UNSUPPORTED_CAPABILITIES){const g=grant();g.capabilities[cap]=true;assert.throws(()=>validateNativeGrant(g),code('CAPABILITY_NOT_IMPLEMENTED'),cap);}
  const all=grant();UNSUPPORTED_CAPABILITIES.forEach(c=>{all.capabilities[c]=true;});assert.throws(()=>validateNativeGrant(all),code('CAPABILITY_NOT_IMPLEMENTED'));
  for(const n of [2,8,16]){const g=grant();g.limits.maxConcurrentSessions=n;assert.throws(()=>validateNativeGrant(g),code('CAPABILITY_NOT_IMPLEMENTED'));}
  for(const n of [0,-1,1.5,17]){const g=grant();g.limits.maxConcurrentSessions=n;assert.throws(()=>validateNativeGrant(g),SafeError);}
});

test('B grant numeric endpoints, secrets at nested leaves and reserves never reduce configured protection',()=>{
  for(const percent of [0,90]){const g=grant();g.quota.minRemainingPercent=percent;validateNativeGrant(g);for(const configured of [0,10,50,95])assert.equal(grantReserve(g,configured),Math.max(configured,percent));}
  for(const percent of [-1,90.01,91,NaN,Infinity]){const g=grant();g.quota.minRemainingPercent=percent;assert.throws(()=>validateNativeGrant(g),code('GRANT_INVALID'));}
  for(const mutate of [(g:NativeGrant)=>{g.goal='password=synthetic-value';},(g:NativeGrant)=>{g.commands[0].argv.push('Bearer synthetic-token');},
    (g:NativeGrant)=>{g.scope.paths=['src/sk-proj-synthetic0123456789/**'];}]){const g=grant();mutate(g);assert.throws(()=>validateNativeGrant(g),code('SECRET_DETECTED'));}
});

test('B pattern grammar rejects Windows aliases and metacharacters in every scope list',()=>{
  const bad=['src/git~1/a','src/GIT~27/a','src/.gitmodules','src/.GITATTRIBUTES','src/a.. /b','src//a','src/a/','src/a**/b','src/**x','src/[ab]','src/{a,b}',
    '!src/a','src\\a','src:stream','//host/share','/src/a','src/../a','src/./a','src/.git/a','src/NUL.txt'];
  for(const pattern of bad)for(const list of ['paths','deletePaths','protectedPaths'] as const){const g=grant();g.scope[list]=[pattern];assert.throws(()=>validateNativeGrant(g),code('PATTERN_INVALID'),list+':'+pattern);}
  for(const p of ['src/*','src/**/a','src/?x','src/x?','src/a..b'])assert.doesNotThrow(()=>assertPattern(p));
});

test('B seeded pattern soundness against enumerated globMatch paths, depths 1 through 4',t=>{
  const segments=['src','a','b','secret','*','**','?x','x?'],literals=['src','a','b','secret','ax','xa','xx'];
  let seed=0x5b17c0de;const next=()=>{seed=(Math.imul(seed,1664525)+1013904223)>>>0;return seed;};
  const generated=new Set<string>(segments);
  for(const a of segments)for(const b of segments)generated.add(a+'/'+b);
  for(let i=0;i<320;i++)generated.add(Array.from({length:1+next()%4},()=>segments[(next()>>>16)%segments.length]).join('/'));
  // Include literal-prefix boundary and case variants, not only randomly reached patterns.
  for(const p of ['src/**','src/ax/**','src/ax*','SRC/**','srcx/**','src/secret/**'])generated.add(p);
  const patterns=[...generated],paths:string[]=[];
  const enumerate=(prefix:string[],depth:number)=>{if(prefix.length)paths.push(prefix.join('/'));if(depth)for(const s of literals)enumerate([...prefix,s],depth-1);};enumerate([],4);
  const matches=patterns.map(p=>new Set(paths.filter(v=>globMatch(p,v))));
  let covered=0,disjoint=0;
  for(let a=0;a<patterns.length;a++)for(let b=0;b<patterns.length;b++){
    if(patternCovered(patterns[a],patterns[b])){covered++;for(const witness of matches[a])assert(matches[b].has(witness),'UNSOUND COVERAGE '+JSON.stringify({inner:patterns[a],outer:patterns[b],witness}));}
    if(!patternsOverlap(patterns[a],patterns[b])){disjoint++;for(const witness of matches[a])assert(!matches[b].has(witness),'UNSOUND DISJOINTNESS '+JSON.stringify({a:patterns[a],b:patterns[b],witness}));}
    assert.equal(patternsOverlap(patterns[a],patterns[b]),patternsOverlap(patterns[b],patterns[a]),'overlap symmetry');
  }
  assert.equal(paths.length,2800);assert(patterns.length>200&&covered>500&&disjoint>10000);
  t.diagnostic(JSON.stringify({seed:'0x5b17c0de',patterns:patterns.length,paths:paths.length,pairs:patterns.length**2,coverageClaims:covered,disjointClaims:disjoint}));
});

// ----- Strict parser: raw syntax, every closed object, payload truth table, numeric lexemes -----
const parseFailures:[DecisionParseCode,()=>string|null|undefined][]=[
  ['DECISION_MISSING',()=>undefined],['DECISION_TOO_LARGE',()=>JSON.stringify(complete())+' '.repeat(DECISION_LIMITS.rawBytes)],
  ['DECISION_NOT_JSON',()=>'\ufeff'+JSON.stringify(complete())],['DECISION_DUPLICATE_KEY',()=>JSON.stringify(complete()).replace('"summary":','"summary":"earlier","summary":')],
  ['DECISION_SHAPE',()=>'[]'],['DECISION_KIND_INVALID',()=>JSON.stringify({...complete(),kind:'grant'})],
  ['DECISION_INCONSISTENT',()=>JSON.stringify({...complete(),followUp:{of:'a',task:proposal('retry')}})],
  ['DECISION_TEXT_INVALID',()=>JSON.stringify({...complete(),summary:'x\u2066y'})],
];
for(const [expected,input] of parseFailures)test('B parser independently reaches '+expected,()=>assert.equal(parsedCode(input()),expected));

test('B 128 KiB limit counts original UTF-8 bytes including padding and hashes the exact raw input',()=>{
  const d=plan(proposal());d.tasks[0].objective='界🙂'.repeat(800);const base=JSON.stringify(d);
  for(const delta of [-1,0,1]){const bytes=DECISION_LIMITS.rawBytes+delta,raw=base+' '.repeat(bytes-Buffer.byteLength(base));assert.equal(Buffer.byteLength(raw),bytes);assert(raw.length<DECISION_LIMITS.rawBytes);
    const r=parseCeoDecision(raw);assert.equal(r.ok,delta<=0);assert.equal(r.rawSha256,digest(raw));if(!r.ok)assert.equal(r.code,'DECISION_TOO_LARGE');}
});

const decisionObjects=[[],['tasks','0'],['tasks','0','scope'],['tasks','0','worker'],['tasks','0','review'],['tasks','0','limits'],['followUp'],['followUp','task'],['escalation']];
for(const parts of decisionObjects)test('B parser duplicates and prototype keys at '+(parts.join('.')||'root'),()=>{
  const make=()=>parts[0]==='followUp'?follow('a',proposal('retry')):parts[0]==='escalation'?escalate():plan(proposal());
  for(const key of ['__proto__','constructor']){const d=make();Object.defineProperty(at(d,parts),key,{value:{malicious:true},enumerable:true});assert.equal(parsedCode(JSON.stringify(d)),'DECISION_SHAPE');}
  const d=make(),obj=at(d,parts),key=Object.keys(obj)[0],original=JSON.stringify(obj),duplicate='{"'+key+'":null,'+original.slice(1);
  assert.equal(parsedCode(JSON.stringify(d).replace(original,duplicate)),'DECISION_DUPLICATE_KEY');
  const escaped='"'+key[0].split('').map(c=>'\\u'+c.charCodeAt(0).toString(16).padStart(4,'0')).join('')+key.slice(1)+'"';
  assert.equal(parsedCode(JSON.stringify(d).replace(original,'{'+escaped+':null,'+original.slice(1))),'DECISION_DUPLICATE_KEY','decoded keys are compared');
});

test('B parser rejects wrappers, primitives and inconsistent kind/payload combinations exhaustively',()=>{
  for(const raw of ['null','true','1','"plan"','[{}]'])assert.equal(parsedCode(raw),'DECISION_SHAPE');
  for(const raw of ['```json\n'+JSON.stringify(complete())+'\n```',JSON.stringify(complete())+'\n'+JSON.stringify(complete())])assert.equal(parsedCode(raw),'DECISION_NOT_JSON');
  for(const kind of ['plan','follow_up','complete','escalate'] as const)for(let mask=0;mask<8;mask++){
    const d:CeoDecision={kind,summary:'Payload matrix.',tasks:mask&1?[proposal()]:[],followUp:mask&2?{of:'old',task:proposal('retry')}:null,escalation:mask&4?escalate().escalation:null};
    const valid=mask===({plan:1,follow_up:2,complete:0,escalate:4}[kind]);assert.equal(parsedCode(JSON.stringify(d)),valid?'accepted':'DECISION_INCONSISTENT',kind+':'+mask);
  }
});

test('B integer fields use numeric value semantics for 1.0, 1e0 and -0; fractional/unsafe numbers are rejected',()=>{
  const fields=[['scope','maxFiles'],['scope','maxTotalBytes'],['limits','maxRepairs'],['limits','maxReviews']];
  for(const [parent,key] of fields)for(const lexeme of ['1.0','1e0','-0']){
    const d=plan(proposal()),old=at(d.tasks[0],[parent,key]),raw=JSON.stringify(d).replace('"'+key+'":'+old,'"'+key+'":'+lexeme),r=parseCeoDecision(raw);assert(r.ok);
    assert(Object.is(at(r.decision.tasks[0],[parent,key]),Number(lexeme)));
    if(parent==='scope')assert.deepEqual(codes(r.decision),lexeme==='-0'?['DECISION_LIMIT_EXCEEDED']:[],'parsing an integer does not authorize zero files/bytes');
  }
  for(const [parent,key] of fields)for(const lexeme of ['1.5','9007199254740992','1e309']){
    const d=plan(proposal()),old=at(d.tasks[0],[parent,key]);assert.equal(parsedCode(JSON.stringify(d).replace('"'+key+'":'+old,'"'+key+'":'+lexeme)),'DECISION_SHAPE');
  }
});

test('B parser refuses bidi, line separators and secret-like text in each human-readable decision field',()=>{
  for(const control of ['\u2028','\u2029','\u202a','\u202b','\u202c','\u202d','\u202e','\u2066','\u2067','\u2068','\u2069','\u200e','\u200f','\u061c','\u0085','sk-proj-synthetic0123456789'])
    for(const field of ['summary','objective','rationale','review.objective','question']){
      const d=field==='question'?escalate():plan(proposal()),p=d.tasks[0];
      if(field==='summary')d.summary='a'+control+'b';else if(field==='question')d.escalation!.question='a'+control+'b';
      else if(field==='review.objective')p.review!.objective='a'+control+'b';else p[field as 'objective'|'rationale']='a'+control+'b';
      assert.equal(parsedCode(JSON.stringify(d)),'DECISION_TEXT_INVALID',field+':'+control.codePointAt(0));
    }
});

// B-F1 (fixed): identifiers are ASCII words and paths follow the Unicode path policy. These were CONTRACT GAP witnesses
// of the opposite behavior before the fix.
const UNSAFE=['\u202e','\u202a','\u2066','\u2069','\u200e','\u200f','\u061c','\u2028','\u2029','\u200b','\u200c','\u200d','\u2060','\ufeff','\u00ad','\u180e','\u034f','\ufe0f',
  '\u00a0','\u3000','\u0085','\u007f','\u0000','\ue000','\udb40\udc41','\ud800','\u0378'];
test('B-F1 every identifier and path field refuses bidi, invisible, separator, control, private-use, lone-surrogate and unassigned code points',()=>{
  const fields=[['key'],['dependsOn','0'],['scope','paths','0'],['scope','deletePaths','0'],['worker','model'],['worker','effort'],['review','model'],['review','effort'],['verification','0']];
  for(const control of UNSAFE)for(const parts of fields){const d=plan(proposal()),p=d.tasks[0] as any;p.dependsOn=['known'];p.scope.deletePaths=['src/obsolete/a.mjs'];
    at(p,parts.slice(0,-1))[parts.at(-1)!]='a'+control+'b';assert.equal(parsedCode(JSON.stringify(d)),'DECISION_IDENTIFIER_INVALID',parts.join('.')+':U+'+control.codePointAt(0)!.toString(16));}
  for(const control of UNSAFE)assert.equal(parsedCode(JSON.stringify(follow('a'+control+'other',proposal('retry')))),'DECISION_IDENTIFIER_INVALID','followUp.of');
  // Identifiers are ASCII words: homoglyphs, accents, spaces and separators are refused there even though paths may carry letters.
  for(const key of ['k\u0435y','caf\u00e9','a b','a/b','a:b','','-a','a'.repeat(65)]){const p=proposal();p.key=key;assert.equal(parsedCode(JSON.stringify(plan(p))),'DECISION_IDENTIFIER_INVALID',JSON.stringify(key));}
});

test('B-F1 paths refuse non-NFC spellings and case-ambiguous letters but keep ordinary Unicode file names',()=>{
  const g=grant(),accept=(path:string)=>{const p=proposal();p.scope.paths=[path];const r=parseCeoDecision(JSON.stringify(plan(p)));assert(r.ok,path);assert.deepEqual(codes(r.decision,g),[],path);};
  for(const path of ['src/\u00fcber.mjs','src/\u015fehir/\u011fol.mjs','src/\u0130stanbul.mjs','src/\u0131rmak.mjs','src/caf\u00e9.mjs','src/\u754c.mjs','src/\u0436\u0443\u043a.mjs',
    'src/stra\u00dfe.mjs','src/\u017fx.mjs','src/emoji\ud83d\ude00.mjs','src/\u0627\u0644\u0639\u0631\u0628\u064a\u0629.mjs','src/with space.mjs'])accept(path);
  // NFD spelling of an NFC name, compatibility singletons, and letters whose case class differs between the Host's
  // comparisons (and NTFS): final sigma, micro sign, titlecase digraph, capital sharp s, a cased letter outside the BMP.
  for(const path of ['src/cafe\u0301.mjs','src/\u212a.mjs','src/\u2126.mjs','src/\u03c2.mjs','src/\u00b5.mjs','src/\u01c5.mjs','src/\u1e9e.mjs','src/\ud801\udc00.mjs']){
    const p=proposal();p.scope.paths=[path];assert.equal(parsedCode(JSON.stringify(plan(p))),'DECISION_IDENTIFIER_INVALID',JSON.stringify(path));
    assert.notEqual(pathTextProblem(path),null);assert.throws(()=>assertPattern(path),code('PATTERN_INVALID'));
  }
  // The same policy closes the grant: scope lists, repository source, argv, goal and model ids.
  for(const change of [(x:NativeGrant)=>{x.scope.paths=['src/visible\u202ename/**'];},(x:NativeGrant)=>{x.scope.protectedPaths=['src/se\u200bcret/**'];},
    (x:NativeGrant)=>{x.scope.deletePaths=['src/cafe\u0301/**'];}])assert.throws(()=>{const y=grant();change(y);validateNativeGrant(y);},code('PATTERN_INVALID'));
  for(const change of [(x:NativeGrant)=>{x.repository.source='D:\\synthetic\u202esource';},(x:NativeGrant)=>{x.commands[0].argv.push('--name=\u2066x\u2069');},
    (x:NativeGrant)=>{x.goal='Change \u202eelif.';},(x:NativeGrant)=>{x.models[1].model='gpt\u200b-6.1-sol';},(x:NativeGrant)=>{x.repository.source='D:\\cafe\u0301';}])
    assert.throws(()=>{const y=grant();change(y);validateNativeGrant(y);},code('GRANT_INVALID'));
  assert.doesNotThrow(()=>{const y=grant();y.repository.source='D:\\Projeler\\\u0130\u015f';y.goal='Kullan\u0131c\u0131 hedefi: \u00fc\u011f\u00e7.';validateNativeGrant(y);});
});

test('B-F1 case comparisons of admitted characters agree with globMatch and never change length or reach ASCII',()=>{
  assert.equal(foldCase('SRC/\u0130/\u00dc/A'),'src/\u0130/\u00fc/a');
  // Before the fix String#toLowerCase made U+0130 equal to i + U+0307 and claimed coverage of a different file.
  assert.equal(patternCovered('src/\u0130.mjs','src/i\u0307.mjs'),false);assert.equal(patternsOverlap('src/\u0130.mjs','src/i\u0307.mjs'),false);
  assert.equal(patternCovered('src/\u00dcber.mjs','src/\u00fcber.mjs'),true);assert.equal(patternsOverlap('SRC/\u015eEH\u0130R/**','src/\u015feh\u0130r/a.mjs'),true);
  const letters=['a','Z','\u00fc','\u00dc','\u011f','\u011e','\u0131','\u0130','I','i','\u00df','\u017f','s','S','\u0436','\u0416','\u754c','\u03c3','\u03a3'];
  for(const a of letters)for(const b of letters){assert.equal(pathTextProblem(a),null,a);assert.equal(foldCase(a)===foldCase(b),globMatch(a,b),JSON.stringify([a,b]));}
});

// ----- One minimal independent witness per validation code; multi-error atomic refusal -----
type ViolationCase={code:string;change?:(p:TaskProposal,g:NativeGrant,l:LedgerView)=>void;decision?:(p:TaskProposal)=>CeoDecision};
const violationCases:ViolationCase[]=[
  {code:'DECISION_PATTERN_INVALID',change:p=>{p.scope.deletePaths=['src/obsolete/git~1/a'];}},
  {code:'DECISION_SCOPE_DENIED',change:p=>{p.scope.paths=[];}},
  {code:'DECISION_PROTECTED_PATH',change:p=>{p.scope.deletePaths=['SRC/OBSOLETE/Secret/a'];},decision:p=>{p.scope.paths=['src/a.mjs'];return plan(p);}},
  {code:'DECISION_LIMIT_EXCEEDED',change:p=>{p.scope.maxTotalBytes=0;}},
  {code:'DECISION_MODEL_DENIED',change:(p,g)=>{g.models.push({role:'ceo',model:'gpt-6-astra',efforts:['high']});p.worker={model:'gpt-6-astra',effort:'high'};}},
  {code:'DECISION_REVIEW_REQUIRED',change:p=>{p.review=null;p.limits.maxReviews=0;}},
  {code:'DECISION_COMMAND_DENIED',change:p=>{p.verification=['check','syntax','syntax'];}},
  {code:'DECISION_VERIFICATION_REQUIRED',change:(p,g)=>{g.requiredCommands.push('syntax');}},
  {code:'DECISION_REPAIR_LIMIT',change:(p,g)=>{g.review.required=false;p.review=null;p.limits={maxRepairs:-1,maxReviews:0};}},
  {code:'DECISION_REVIEW_LIMIT',change:p=>{p.limits.maxReviews=-1;}},
  {code:'DECISION_INCONSISTENT',change:p=>{p.persistentWorker=true;}},
  {code:'DECISION_PERSISTENT_DENIED',change:(p,g)=>{p.limits.maxRepairs=1;p.persistentWorker=true;g.capabilities.persistentWorkerSessions=false;}},
  {code:'CAPABILITY_NOT_IMPLEMENTED',change:p=>{p.commandNetwork=true;}},
  {code:'DECISION_TASK_KEY_INVALID',change:p=>{p.key='A';}},
  {code:'DECISION_TASK_DUPLICATE',change:(p,g,l)=>{l.tasks.push(row('a','accepted',{paths:['test/previous.mjs']}));}},
  {code:'DECISION_DEPENDENCY_INVALID',change:p=>{p.dependsOn=['missing','missing'];}},
  {code:'DECISION_SCOPE_OVERLAP',change:(p,g,l)=>{l.tasks.push(row('previous','accepted',{paths:[],deletePaths:['src/a.mjs']}));}},
  {code:'DECISION_BUDGET_EXCEEDED',change:(p,g,l)=>{l.taskSessionsCommitted=g.limits.maxTaskSessions-1;}},
  {code:'DECISION_FOLLOW_UP_DENIED',decision:p=>follow('missing',p)},
  {code:'DECISION_FOLLOW_UP_LIMIT',change:(p,g,l)=>{g.limits.maxFollowUpsPerTask=0;l.tasks.push(row('root','blocked',{paths:['src/a.mjs']}));},decision:p=>follow('root',p)},
  {code:'DECISION_COMPLETE_DENIED',decision:()=>complete()},
];
for(const spec of violationCases)test('B minimal independent validation witness: '+spec.code,()=>{
  const p=proposal(),g=grant(),l=empty();if(spec.code==='DECISION_PROTECTED_PATH')g.scope.protectedPaths=['src/obsolete/secret/**'];
  spec.change?.(p,g,l);assert.deepEqual(codes(spec.decision?.(p)??plan(p),g,l),[spec.code]);
});

test('B validation reports all combined violations and leaves every authority input unchanged',()=>{
  const p=proposal();p.key='Bad';p.scope={paths:['foreign/**','SRC/Secret/a'],deletePaths:['../x'],maxFiles:0,maxTotalBytes:9000};
  p.worker={model:'gpt-6-astra',effort:'high'};p.review=null;p.verification=['unknown'];p.limits={maxRepairs:4,maxReviews:1};p.persistentWorker=false;p.commandNetwork=true;p.dependsOn=['unknown'];
  const g=grant();g.capabilities.persistentWorkerSessions=false;const l=empty();l.taskSessionsCommitted=30;const d=plan(p),before=JSON.stringify({g,l,d});
  freeze(g);freeze(l);freeze(d);
  assert.deepEqual(codes(d,g,l),['CAPABILITY_NOT_IMPLEMENTED','DECISION_BUDGET_EXCEEDED','DECISION_COMMAND_DENIED','DECISION_DEPENDENCY_INVALID','DECISION_INCONSISTENT',
    'DECISION_LIMIT_EXCEEDED','DECISION_MODEL_DENIED','DECISION_PATTERN_INVALID','DECISION_PERSISTENT_DENIED','DECISION_PROTECTED_PATH','DECISION_REPAIR_LIMIT','DECISION_REVIEW_LIMIT',
    'DECISION_REVIEW_REQUIRED','DECISION_SCOPE_DENIED','DECISION_TASK_KEY_INVALID','DECISION_VERIFICATION_REQUIRED'].sort());
  assert.equal(JSON.stringify({g,l,d}),before);
});

test('B exact session budget counts every repair/review and existing commitments at both sides of the boundary',()=>{
  for(let repairs=0;repairs<=3;repairs++)for(let reviews=1;reviews<=repairs+1;reviews++){
    const p=proposal(),g=grant();p.limits={maxRepairs:repairs,maxReviews:reviews};p.persistentWorker=repairs>0;const cap=1+repairs+reviews;
    assert.equal(proposalSessionCap(p),cap);assert.deepEqual(codes(plan(p),g,{...empty(),taskSessionsCommitted:30-cap}),[]);
    assert.deepEqual(codes(plan(p),g,{...empty(),taskSessionsCommitted:31-cap}),['DECISION_BUDGET_EXCEEDED']);
  }
  const g=grant();g.limits.maxTaskSessions=4;assert.deepEqual(codes(plan(proposal('a'),proposal('b')),g),[]);g.limits.maxTaskSessions=3;
  assert.deepEqual(codes(plan(proposal('a'),proposal('b')),g),['DECISION_BUDGET_EXCEEDED']);
});

test('B follow-up limit is rooted across generations and sibling retries; original scope is never widened',()=>{
  const root=row('root','interrupted',{paths:['src/a.mjs'],deletePaths:['src/obsolete/a.mjs']}),retry=row('retry','rejected',{paths:root.paths,deletePaths:root.deletePaths,followUpOf:'root'});
  assert.deepEqual(codes(follow('retry',proposal('next')),grant(),view([root,retry])),['DECISION_SCOPE_DENIED'],'a retry must fit the root, not just the grant');
  const p=proposal('next');p.scope.paths=['src/a.mjs'];p.scope.deletePaths=['src/obsolete/a.mjs'];
  assert.deepEqual(codes(follow('retry',p),grant(),view([root,retry])),[]);
  const third=row('next','blocked',{paths:root.paths,deletePaths:root.deletePaths,followUpOf:'retry'});
  for(const parent of ['root','retry','next'])assert(codes(follow(parent,{...p,key:'fourth'}),grant(),view([root,retry,third])).includes('DECISION_FOLLOW_UP_LIMIT'),parent);
  for(const status of ['accepted','queued','running'] as const)assert(codes(follow('root',p),grant(),view([{...root,status}])).includes('DECISION_FOLLOW_UP_DENIED'),status);
});

test('B strandedTasks matches independent reachability on 216 lineage states and reversed dependency order',()=>{
  const statuses=['queued','running','accepted','rejected','interrupted','blocked'] as const;
  for(const a of statuses)for(const b of statuses)for(const c of statuses){
    const tasks=[row('root',a),row('retry',b,{followUpOf:'root'}),row('retry2',c,{followUpOf:'retry'}),row('dependent','queued',{dependsOn:['root']}),
      row('transitive','queued',{dependsOn:['dependent']}),row('unrelated','queued')];
    const alive=[a,b,c].some(s=>s==='queued'||s==='running'||s==='accepted');
    const expected=alive?[]:['dependent','transitive'];const l=view(tasks),before=JSON.stringify(l);
    assert.deepEqual([...strandedTasks(l)].sort(),expected);assert.deepEqual([...strandedTasks(view([...tasks].reverse()))].sort(),expected);assert.equal(JSON.stringify(l),before);
    assert.equal(codes(complete(),grant(),l).includes('DECISION_COMPLETE_DENIED'),true,'the independent queued task still prevents completion');
  }
  const tasks=[row('failed','rejected'),row('retry','queued',{followUpOf:'failed',dependsOn:['dead']}),row('dead','blocked'),
    row('dependent','queued',{dependsOn:['failed']}),row('grandchild','queued',{dependsOn:['dependent']})];
  assert.deepEqual([...strandedTasks(view(tasks))].sort(),['dependent','grandchild','retry']);
  tasks.push(row('rescued','accepted',{followUpOf:'failed'}));assert.deepEqual([...strandedTasks(view(tasks))],['retry']);
});

// ----- Durable Host contract. All writes and trigger tampering are confined to newly created disposable ledgers. -----
function world(over?:(g:NativeGrant)=>void){
  const parent=path.join(PROJECT,'.state','tests');fs.mkdirSync(parent,{recursive:true});const root=fs.mkdtempSync(path.join(parent,'sol-n5b-'));
  const source=path.join(root,'source'),project=path.join(root,'project'),executable=path.join(root,'fake-codex.exe');fs.mkdirSync(path.join(source,'src'),{recursive:true});fs.mkdirSync(project);
  fs.writeFileSync(path.join(source,'src','a.mjs'),'export const a=0;\n');fs.writeFileSync(executable,'synthetic non-executable');
  recordQualification(project,'codex',{version:'9.9.9',sha256:SHA,surfaces:['native-exec'],level:'live',qualifiedAt:'2026-11-01T00:00:00.000Z',evidence:'synthetic'});
  const state=new NativeGrantState(path.join(root,'grant')),g=grant();g.repository.source=source;over?.(g);const grantId=state.submit(g,{actor:'user',reference:'initial'});
  let calls=0;
  const runtime=(changes:Partial<GrantTaskRuntime>={}):GrantTaskRuntime=>({project,config:structuredClone(defaults),executable,tools:{node:process.execPath,git:null,gitRoot:null},
    provider:{kind:'scripted',worker:[[]],reviewer:[[]]},now:()=>new Date(NOW),observe:async e=>({executable:e,version:'9.9.9',sha256:SHA}),
    quota:async():Promise<QuotaSnapshot[]>=>[{provider:'codex',capturedAt:new Date(NOW).toISOString(),updatedAt:new Date(NOW).toISOString(),status:'ok',source:'synthetic',windows:[{id:'primary',usedPercent:10,resetsAt:new Date(NOW+3600000).toISOString(),windowMinutes:300,informational:false}]}],
    conformance:()=>({passed:true,profile:'native-workspace',cliSha256:SHA,createdAt:new Date(NOW-1000).toISOString()}),toolchainReady:true,
    verifyRun:async()=>({exitCode:0,failure:null,durationMs:1}),
    session:async(request:NativeSessionRequest):Promise<NativeSessionResult>=>{calls++;assert.notEqual(request.profile,'review','this fixture uses Host-only verification');
      fs.writeFileSync(path.join(request.sandbox.workspace,'src','a.mjs'),'export const a=1;\n');const collector=new NativeEventCollector(request.sandbox.workspace,{transientErrorLimit:request.transientErrorLimit});
      for(const event of [{type:'thread.started',thread_id:THREAD},{type:'turn.started'},{type:'item.completed',item:{id:'m',type:'agent_message',text:'Synthetic completion.'}},
        {type:'turn.completed',usage:{input_tokens:1,cached_input_tokens:0,output_tokens:1,reasoning_output_tokens:0}}])collector.line(JSON.stringify(event));
      request.onThread?.(THREAD);return {evidence:collector.finish(0,null),durationMs:1,closed:true,processes:null};},...changes});
  const decide=(d:CeoDecision|string)=>state.admitDecision(grantId,state.reserveCeoSession(grantId,'gpt-6.1-sol','low'),typeof d==='string'?d:JSON.stringify(d));
  return {root,state,grantId,g,runtime,decide,calls:()=>calls,clean:()=>{state.close();assert(path.resolve(root).startsWith(path.resolve(parent)+path.sep));removeTree(root);}};
}
async function within(body:(w:ReturnType<typeof world>)=>void|Promise<void>,over?:(g:NativeGrant)=>void){const w=world(over);try{await body(w);}finally{w.clean();}}

test('B every immutable table rejects update/delete, CEO slots cannot be deleted and terminal tasks cannot reopen',()=>within(w=>{
  const result=w.decide(plan(proposal()));assert(result.accepted);w.state.setState(w.grantId,'blocked','SYNTHETIC');w.state.resume(w.grantId,{actor:'user',reference:'resume'});
  for(const table of ['native_grants','native_admissions','native_decisions','native_tasks','native_resumptions']){
    const columns=w.state.store.db.prepare('PRAGMA table_info('+table+')').all() as {name:string}[];const key=columns[0].name;
    assert.throws(()=>w.state.store.db.exec('UPDATE '+table+' SET '+key+'='+key),/immutable/,table+' update');assert.throws(()=>w.state.store.db.exec('DELETE FROM '+table),/immutable/,table+' delete');
  }
  assert.throws(()=>w.state.store.db.exec('DELETE FROM native_ceo_sessions'),/never refunded/);assert.throws(()=>w.state.store.db.exec('DELETE FROM native_task_state'),/never removed/);
  w.state.store.db.prepare("UPDATE native_task_state SET state='running' WHERE task_id=?").run(result.taskIds[0]);
  assert.throws(()=>w.state.store.db.exec("UPDATE native_task_state SET state='queued'"),/never runs twice/);
  recoverNativeGrant(w.state,w.grantId);assert.throws(()=>w.state.store.db.exec("UPDATE native_task_state SET state='running'"),/never runs twice/);
}));

test('B cross-grant, failed, unknown and processed CEO sessions cannot authorize tasks or regain a budget slot',()=>within(w=>{
  const other=w.state.submit(w.g,{actor:'user',reference:'second-grant'}),key=w.state.reserveCeoSession(w.grantId,'gpt-6.1-sol','low');
  assert.throws(()=>w.state.admitDecision(other,key,JSON.stringify(plan(proposal()))),code('CEO_SESSION_UNKNOWN'));
  w.state.failCeoSession(w.grantId,key,'SYNTHETIC');assert.throws(()=>w.state.admitDecision(w.grantId,key,JSON.stringify(plan(proposal()))),code('DECISION_ALREADY_RECORDED'));
  const late=w.state.reserveCeoSession(w.grantId,'gpt-6.1-sol','low');recoverNativeGrant(w.state,w.grantId);
  assert.throws(()=>w.state.admitDecision(w.grantId,late,JSON.stringify(plan(proposal()))),code('DECISION_ALREADY_RECORDED'));
  const rejected=w.decide(JSON.stringify({...plan(proposal()),limits:{maxTasks:999}}));assert.equal(rejected.parseCode,'DECISION_SHAPE');
  assert.equal(w.state.ledgerView(w.grantId).ceoSessionsUsed,3);assert.deepEqual(w.state.tasks(w.grantId),[]);
  assert.throws(()=>w.state.reserveCeoSession(w.grantId,'gpt-6.1-sol','low'),code('CEO_BUDGET_EXHAUSTED'));
},g=>{g.limits.maxCeoSessions=3;}));

test('B combined hostile decision creates zero tasks, records every refusal and cannot mutate persisted authority',()=>within(w=>{
  const original=w.state.grant(w.grantId),p=proposal();p.scope.paths=['foreign/**','SRC/Secret/a'];p.commandNetwork=true;p.verification=['unknown'];p.worker.effort='high';
  const result=w.decide(plan(p));assert.equal(result.accepted,false);assert.deepEqual(result.taskIds,[]);assert.deepEqual(w.state.tasks(w.grantId),[]);
  assert.deepEqual([...new Set(result.violations.map(v=>v.code))].sort(),codes(plan(p),w.g));assert.deepEqual(w.state.grant(w.grantId),original);assert(w.state.store.verifyAudit().valid);
}));

test('B-F1 a bidi or invisible path creates no Host task; an ordinary Unicode path creates a bound, verifiable one',()=>within(w=>{
  for(const path of ['src/visible\u202ename.mjs','src/a\u200b.mjs','src/cafe\u0301.mjs']){
    const p=proposal();p.scope.paths=[path];const result=w.decide(plan(p));
    assert.equal(result.accepted,false,path);assert.equal(result.parseCode,'DECISION_IDENTIFIER_INVALID');assert.deepEqual(result.taskIds,[]);
  }
  assert.deepEqual(w.state.tasks(w.grantId),[]);
  const p=proposal();p.scope.paths=['src/\u0130stanbul-\u00fc\u011f.mjs'];const ok=w.decide(plan(p));assert.equal(ok.accepted,true);
  assert.deepEqual(w.state.tasks(w.grantId)[0].task.scope.paths,p.scope.paths);assert.doesNotThrow(()=>w.state.verifyBinding(w.grantId,ok.taskIds[0]));assert.equal(w.calls(),0);
}));

// B-F2 (fixed): secret-like identifiers and paths are refused before anything is persisted; valid keys stay byte-identical
// from creation through storage, audit, verification and recovery.
test('B-F2 secret-like keys, dependencies, follow-up targets and paths are refused before persistence and never stored',()=>within(w=>{
  const synthetic='sk-proj-synthetic0123456789';
  const decisions:CeoDecision[]=[];
  {const p=proposal();p.key=synthetic;decisions.push(plan(p));}
  {const p=proposal();p.dependsOn=[synthetic];decisions.push(plan(p));}
  {const p=proposal();p.scope.paths=['src/'+synthetic+'.mjs'];decisions.push(plan(p));}
  {const p=proposal();p.verification=['check',synthetic];decisions.push(plan(p));}
  {const p=proposal();p.worker.model=synthetic;decisions.push(plan(p));}
  decisions.push(follow(synthetic,proposal('retry')));
  for(const d of decisions){const r=w.decide(d);assert.equal(r.accepted,false);assert.equal(r.parseCode,'DECISION_IDENTIFIER_INVALID');assert.deepEqual(r.taskIds,[]);}
  for(const field of ['objective','rationale']){const p=proposal();(p as any)[field]='uses '+synthetic;assert.equal(w.decide(plan(p)).parseCode,'DECISION_TEXT_INVALID',field);}
  assert.deepEqual(w.state.tasks(w.grantId),[]);
  // Nothing in any table or audit row carries the synthetic value, raw or redacted-in-place; only hashes of raw output.
  const tables=(w.state.store.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {name:string}[]).map(t=>t.name);
  for(const table of tables){const rows=JSON.stringify(w.state.store.db.prepare('SELECT * FROM '+table).all());assert(!rows.includes('sk-proj-synthetic'),table);assert(!rows.includes('[REDACTED]'),table);}
  assert(w.state.store.verifyAudit().valid);
},g=>{g.limits.maxCeoSessions=12;}));

test('B-F2 a valid task key stays identical across creation, storage, audit, binding verification and recovery',()=>within(async w=>{
  const keys=['task-1_a','b9','z'.repeat(41)],result=w.decide(plan(...keys.map(k=>{const p=proposal(k);return p;})));assert.equal(result.accepted,true);
  const check=()=>{for(const [i,id] of result.taskIds.entries()){
    const row=w.state.store.db.prepare('SELECT task_key,payload_json FROM native_tasks WHERE task_id=?').get(id) as {task_key:string;payload_json:string};
    const audit=JSON.parse((w.state.store.db.prepare("SELECT detail_json FROM actions WHERE task_id=? AND kind='native.task_created'").get(id) as {detail_json:string}).detail_json);
    assert.equal(row.task_key,keys[i]);assert.equal(JSON.parse(row.payload_json).key,keys[i]);assert.equal(audit.taskKey,keys[i]);
    assert.equal(w.state.verifyBinding(w.grantId,id).task.key,keys[i]);}};
  check();recoverNativeGrant(w.state,w.grantId);check();
  const reopened=new NativeGrantState(w.state.root);try{for(const id of result.taskIds)assert.doesNotThrow(()=>reopened.verifyBinding(w.grantId,id));}finally{reopened.close();}
}));

const bindingMutations:[string,(w:ReturnType<typeof world>,taskId:string)=>void][]=[
  ['grant payload and recomputed grant hash',(w)=>{const changed=w.state.grant(w.grantId).grant;changed.limits.maxTasks++;const data=JSON.stringify(changed);w.state.store.db.exec('DROP TRIGGER native_grants_no_update');w.state.store.db.prepare('UPDATE native_grants SET payload_json=?,hash=? WHERE id=?').run(data,digest(data),w.grantId);}],
  ['decision payload and recomputed decision hash',(w)=>{const changed=plan(proposal());changed.tasks[0].objective='Different intent.';const data=JSON.stringify(changed);w.state.store.db.exec('DROP TRIGGER native_decisions_no_update');w.state.store.db.prepare('UPDATE native_decisions SET payload_json=?,hash=?').run(data,digest(data));}],
  ['task payload',(w,id)=>{w.state.store.db.exec('DROP TRIGGER native_tasks_no_update');w.state.store.db.prepare("UPDATE native_tasks SET payload_json=replace(payload_json,'\"maxFiles\":1','\"maxFiles\":2') WHERE task_id=?").run(id);}],
  ['anchor',(w,id)=>{w.state.store.db.exec('DROP TRIGGER native_tasks_no_update');w.state.store.db.prepare('UPDATE native_tasks SET anchor=? WHERE task_id=?').run('0'.repeat(64),id);}],
  ['binding',(w,id)=>{w.state.store.db.exec('DROP TRIGGER native_tasks_no_update');w.state.store.db.prepare('UPDATE native_tasks SET binding=? WHERE task_id=?').run('0'.repeat(64),id);}],
  ['audit record',(w,id)=>{w.state.store.db.prepare("UPDATE actions SET detail_json='{}' WHERE task_id=? AND kind='native.task_created'").run(id);}],
  ['creation record with an internally valid audit hash',(w,id)=>{
    const r=w.state.store.db.prepare("SELECT seq,task_id,created_at,kind,detail_json,previous_hash FROM actions WHERE task_id=? AND kind='native.task_created'").get(id) as any;
    const detail=JSON.parse(r.detail_json);detail.binding='0'.repeat(64);const data=JSON.stringify(detail),hash=digest(JSON.stringify([r.task_id,r.created_at,r.kind,data,r.previous_hash]));
    w.state.store.db.prepare('UPDATE actions SET detail_json=?,hash=? WHERE seq=?').run(data,hash,r.seq);assert.equal(w.state.store.verifyAudit().valid,true);
  }],
  ['missing last creation record with a valid remaining audit prefix',(w,id)=>{
    w.state.store.db.prepare("DELETE FROM actions WHERE task_id=? AND kind='native.task_created'").run(id);assert.equal(w.state.store.verifyAudit().valid,true);
  }],
];
for(const [label,mutate] of bindingMutations)test('B verifyBinding detects tampering: '+label,()=>within(w=>{
  const result=w.decide(plan(proposal())),id=result.taskIds[0];assert.doesNotThrow(()=>w.state.verifyBinding(w.grantId,id));mutate(w,id);
  assert.throws(()=>w.state.verifyBinding(w.grantId,id),code('TASK_BINDING_INVALID'));assert.equal(w.calls(),0);
}));

for(const initial of ['blocked','waiting_user_authority','waiting_ceo','waiting_quota'] as const)test('B resume '+initial+' preserves authority, budgets, task states and reference uniqueness',()=>within(w=>{
  w.decide(plan(proposal('a'),proposal('b'),proposal('c')));const ts=w.state.tasks(w.grantId);w.state.store.db.prepare("UPDATE native_task_state SET state='blocked',sessions_spent=1 WHERE task_id=?").run(ts[0].taskId);
  w.state.store.db.prepare("UPDATE native_task_state SET state='running' WHERE task_id=?").run(ts[1].taskId);w.state.setState(w.grantId,initial,'SYNTHETIC',NOW+60000);
  const before={grant:w.state.grant(w.grantId),ledger:w.state.ledgerView(w.grantId),tasks:w.state.tasks(w.grantId)};
  w.state.resume(w.grantId,{actor:'user',reference:'resume-once',note:'Keep the original authority.'});assert.deepEqual(w.state.state(w.grantId),{state:'active',code:null,notBefore:null});
  assert.deepEqual({grant:w.state.grant(w.grantId),ledger:w.state.ledgerView(w.grantId),tasks:w.state.tasks(w.grantId)},before);
  w.state.setState(w.grantId,initial,'AGAIN');assert.throws(()=>w.state.resume(w.grantId,{actor:'user',reference:'resume-once'}),code('USER_GRANT_CONFLICT'));
  const other=w.state.submit(w.g,{actor:'user',reference:'other'});w.state.setState(other,'blocked','SYNTHETIC');
  assert.throws(()=>w.state.resume(other,{actor:'user',reference:'resume-once'}),code('USER_GRANT_CONFLICT'),'reference cannot replay across grants');
  const n=w.state.store.db.prepare('SELECT COUNT(*) n FROM native_resumptions').get() as {n:number};assert.equal(n.n,1);assert(w.state.store.verifyAudit().valid);
}));

test('B resume refuses active/completed/unknown states and malformed authority without partial ledger effects',()=>within(w=>{
  for(const state of ['active','completed','unknown']){const other=w.state.submit(w.g,{actor:'user',reference:'state-'+state});w.state.store.db.prepare('UPDATE native_grant_state SET state=? WHERE grant_id=?').run(state,other);
    const before=w.state.store.verifyAudit().count;assert.throws(()=>w.state.resume(other,{actor:'user',reference:'resume-'+state}),code('STATE_TRANSITION_DENIED'));assert.equal(w.state.store.verifyAudit().count,before);}
  w.state.setState(w.grantId,'blocked','SYNTHETIC');
  for(const approval of [{actor:'ceo',reference:'r'},{actor:'user',reference:' '},{actor:'user',reference:'r',limits:{maxTasks:999}},
    {actor:'user',reference:'r',note:12}]){
    assert.throws(()=>w.state.resume(w.grantId,approval as any),code('USER_GRANT_REQUIRED'));assert.equal(w.state.state(w.grantId).state,'blocked');}
  assert.throws(()=>w.state.resume(w.grantId,{actor:'user',reference:'r',note:'password=synthetic'}),code('SECRET_DETECTED'));
  assert.equal((w.state.store.db.prepare('SELECT COUNT(*) n FROM native_resumptions').get() as {n:number}).n,0);
}));

test('B one fake Worker runs exactly once; repeated/concurrent calls and reopened state after recovery cannot invoke',()=>within(async w=>{
  const p=proposal();p.review=null;p.limits.maxReviews=0;const id=w.decide(plan(p)).taskIds[0];
  const outcome=await executeGrantTask(w.state,w.grantId,id,w.runtime());assert.equal(outcome.state,'accepted');assert.equal(w.calls(),1);
  const replay=await Promise.allSettled([executeGrantTask(w.state,w.grantId,id,w.runtime()),executeGrantTask(w.state,w.grantId,id,w.runtime())]);
  assert(replay.every(r=>r.status==='rejected'&&(code('NATIVE_ALREADY_RUN')(r.reason)||code('BUSY')(r.reason))));
  assert.deepEqual(recoverNativeGrant(w.state,w.grantId).interrupted,[]);await assert.rejects(executeGrantTask(w.state,w.grantId,id,w.runtime()),code('NATIVE_ALREADY_RUN'));
  assert.equal(w.calls(),1);assert.equal((w.state.store.db.prepare("SELECT COUNT(*) n FROM actions WHERE kind='native.grant_task_claimed'").get() as {n:number}).n,1);
},g=>{g.review.required=false;}));

test('B crash recovery is idempotent and cannot turn a claimed task back into an invocation',()=>within(async w=>{
  const id=w.decide(plan(proposal())).taskIds[0];w.state.store.db.prepare("UPDATE native_task_state SET state='running' WHERE task_id=?").run(id);
  assert.deepEqual(recoverNativeGrant(w.state,w.grantId).interrupted,[id]);const before=w.state.store.verifyAudit().count;
  assert.deepEqual(recoverNativeGrant(w.state,w.grantId),{interrupted:[],ceoUnknown:[]});assert.equal(w.state.store.verifyAudit().count,before);
  await assert.rejects(executeGrantTask(w.state,w.grantId,id,w.runtime()),code('NATIVE_ALREADY_RUN'));assert.equal(w.calls(),0);
}));

test('B production collection failure is audited and invokes zero sessions without claiming the task',()=>within(async w=>{
  const id=w.decide(plan(proposal())).taskIds[0];const r=await executeGrantTask(w.state,w.grantId,id,w.runtime({observe:async()=>{throw new SafeError('SYNTHETIC_OBSERVE_FAILED','Synthetic.');}}));
  assert.deepEqual(r.failures,['PREFLIGHT_INPUTS_UNAVAILABLE']);assert.equal(r.preflight,'failed');assert.equal(w.calls(),0);assert.equal(w.state.tasks(w.grantId)[0].state,'queued');
  assert.equal((w.state.store.db.prepare("SELECT COUNT(*) n FROM actions WHERE kind='native.grant_task_claimed'").get() as {n:number}).n,0);assert.equal(w.state.state(w.grantId).state,'blocked');
}));
