// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
/**
 * N5.0: Host-enforced, fail-closed preflight.
 *
 * A live session may start only after every mandatory check of a registered requirement has passed. The decision is the
 * Host's, from facts it gathered itself; no role, engineer note or model claim can mark a check as passed or reclassify a
 * failure as unrelated. Every decision is written to an audit chain before anything is invoked, and `gatedInvoke` is the
 * only way the gated function is reached: a failed decision throws before it.
 *
 * Two profiles, deliberately different:
 *   acceptance  a supervised live acceptance experiment (development). Requires a Host-recorded run of the full offline
 *               suite and typecheck, bound to the current source fingerprint and fresh, with zero failures, cancellations
 *               and todos, and only the skips the requirement names; plus evidence verification, provider qualification,
 *               sandbox readiness and quota.
 *   production  one Worker/Reviewer task inside a user grant. Provider qualification, toolchain, sandbox readiness and
 *               quota for every planned session. It never requires the full repository test suite.
 *
 * Exceptions: only a failing, cancelled or skipped *test* can be excepted, only by its exact name, and only by an
 * authorization the caller passes explicitly (the user's). Typecheck, stale or missing records, evidence, qualification,
 * sandbox and quota are not waivable; an authorization that names them makes the decision fail.
 *
 * What this does not do: protect against someone with write access to the Host's own state forging a record. The
 * ledger and records live outside every sandbox profile; the defence here is against a procedural bypass.
 */
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import type {Config} from '../config.ts';
import {SafeError,jsonSafe} from '../security.ts';
import {Store} from '../store.ts';
import {quotaEligible} from '../quota.ts';
import {nativeQuota,quotaRefusal} from './consumption.ts';
import type {NativeConsumptionSample} from './consumption.ts';
import type {NativeProvider,QuotaSnapshot,Role} from '../types.ts';
import {isAntigravityProvider} from '../types.ts';
import {toVersionedProvider} from '../routing.ts';
import {providerReserve} from './quota-policy.ts';
import {isQualified} from '../providers/versions.ts';
import type {QualificationLevel,Surface,VersionRegistry} from '../providers/versions.ts';

const sha=(text:string|Buffer)=>createHash('sha256').update(text).digest('hex');

// ---------------------------------------------------------------- test results

export interface TestSummary {
  tests:number;pass:number;fail:number;cancelled:number;skipped:number;todo:number;
  /** Exact names (TAP-unescaped), in output order. */
  skippedNames:string[];todoNames:string[];
  /** `not ok` without TODO: failures and cancellations together (Node reports both as `not ok`). */
  failingNames:string[];
}
const unescapeTap=(name:string)=>name.replace(/\\([\\#])/g,'$1');
const SUMMARY_COUNTERS=['tests','pass','fail','cancelled','skipped','todo'] as const;
/**
 * Whether a summary is internally consistent: every counted test has exactly one outcome, and every named outcome list has
 * exactly as many entries as its counter. Shared by the parser and the gate, so a record that did not come from the
 * parser (or was edited after it) is held to the same rule.
 */
export function summaryConsistent(s:TestSummary):boolean {
  return SUMMARY_COUNTERS.every(k=>Number.isSafeInteger(s[k])&&s[k]>=0)&&s.pass+s.fail+s.cancelled+s.skipped+s.todo===s.tests&&
    s.failingNames.length===s.fail+s.cancelled&&s.skippedNames.length===s.skipped&&s.todoNames.length===s.todo;
}
/**
 * Reads `node --test --test-reporter=tap` output (Node 24, the supported format) and accepts it only when it proves a
 * complete run. Anything else is not a readable result and the caller must fail closed.
 *
 *   - the first line is `TAP version 13`, and it appears once; any `Bail out!` line rejects the output;
 *   - result lines are indented four spaces per subtest level, numbered 1..n within their block, and every subtest
 *     block is closed by its own trailing plan `1..n` before its parent's result line;
 *   - exactly one top-level plan, equal to the number of top-level results, followed only by the summary trailer;
 *   - the trailer carries each of tests, pass, fail, cancelled, skipped and todo exactly once as a plain non-negative
 *     integer (a malformed or repeated counter rejects the output); `suites` must be 0 (describe blocks are not part of
 *     the supported format: their result lines are not counted as tests);
 *   - the counters agree with the result lines: tests = all results, pass = plain `ok`, skipped/todo = directives,
 *     fail + cancelled = plain `not ok`;
 *   - YAML diagnostic blocks (`---` .. `...` under a result) are skipped, so failure text cannot pose as results.
 * A truncated stream misses the plan, a block plan or the trailer and is rejected even when every visible test passed.
 */
export function parseTapSummary(tap:string):TestSummary {
  const invalid=(why:string)=>new SafeError('PREFLIGHT_TEST_OUTPUT_INVALID',t("errors.PREFLIGHT_TEST_OUTPUT_INVALID")+why);
  if(typeof tap!=='string')throw invalid('TAP yok');
  const all=tap.split(/\r?\n/);if(all.at(-1)==='')all.pop();
  if(all[0]!=='TAP version 13')throw invalid(t("preflight.1"));
  const counters:Record<string,number>={};
  const summary:TestSummary={tests:0,pass:0,fail:0,cancelled:0,skipped:0,todo:0,skippedNames:[],todoNames:[],failingNames:[]};
  // blocks[d]: results seen so far in the open block at depth d. Depth 0 is the whole run.
  const blocks:number[]=[0];
  let results=0,plain=0,topPlan:number|null=null,yamlEnd:string|null=null,lastResultIndent:number|null=null,closedDepth:number|null=null;
  for(let i=1;i<all.length;i++){
    const raw=all[i];
    if(yamlEnd!==null){if(raw===yamlEnd)yamlEnd=null;continue;}
    if(lastResultIndent!==null&&raw===' '.repeat(lastResultIndent+2)+'---'){yamlEnd=' '.repeat(lastResultIndent+2)+'...';lastResultIndent=null;continue;}
    lastResultIndent=null;
    if(/^\s*Bail out!/i.test(raw))throw invalid('Bail out');
    if(/^\s*TAP version/i.test(raw))throw invalid(t("preflight.2"));
    if(topPlan!==null){
      // The trailer: counters and other comments only. Nothing may follow the run's own plan.
      if(!raw.startsWith('#'))throw invalid(t("preflight.3"));
      const named=/^# (tests|suites|pass|fail|cancelled|skipped|todo)(?:\s|$)/.exec(raw);
      if(!named)continue;
      const counter=/^# (tests|suites|pass|fail|cancelled|skipped|todo) (0|[1-9]\d{0,8})$/.exec(raw);
      if(!counter)throw invalid(t("preflight.4"));
      if(counter[1] in counters)throw invalid(t("preflight.5")+counter[1]);
      counters[counter[1]]=Number(counter[2]);continue;
    }
    const plan=/^((?: {4})*)1\.\.(0|[1-9]\d{0,8})$/.exec(raw);
    if(plan){
      const depth=plan[1].length/4;
      if(closedDepth!==null)throw invalid(t("preflight.6"));
      if(depth!==blocks.length-1||Number(plan[2])!==blocks[depth])throw invalid(t("preflight.7"));
      if(depth===0)topPlan=Number(plan[2]);else{blocks.pop();closedDepth=depth;}
      continue;
    }
    const result=/^( *)(not ok|ok) ([1-9]\d{0,8}) - (.*)$/.exec(raw);
    if(!result){if(/^\s*(?:not )?ok\b/.test(raw))throw invalid(t("preflight.8"));continue;}
    if(result[1].length%4)throw invalid('girinti');
    const depth=result[1].length/4;
    // A closed subtest block is followed by its parent's result, never by more results at its own level.
    if(closedDepth!==null&&depth!==closedDepth-1)throw invalid(t("preflight.6"));
    closedDepth=null;
    if(depth===blocks.length)blocks.push(0);
    else if(depth!==blocks.length-1)throw invalid(t("preflight.9"));
    if(Number(result[3])!==blocks[depth]+1)throw invalid(t("preflight.10"));
    blocks[depth]++;results++;lastResultIndent=result[1].length;
    const directive=/^(.*?)(?<!\\) # (SKIP|TODO)\b.*$/i.exec(result[4]),name=unescapeTap((directive?directive[1]:result[4]).trim());
    const kind=directive?.[2].toUpperCase();
    if(kind==='TODO')summary.todoNames.push(name);
    else if(kind==='SKIP'){if(result[2]==='not ok')throw invalid(t("preflight.11"));summary.skippedNames.push(name);}
    else if(result[2]==='not ok')summary.failingNames.push(name);
    else plain++;
  }
  if(yamlEnd!==null)throw invalid(t("preflight.12"));
  if(topPlan===null)throw invalid('plan yok');
  for(const k of SUMMARY_COUNTERS){if(!(k in counters))throw invalid(t("preflight.13")+k);summary[k]=counters[k];}
  if((counters.suites??0)!==0)throw invalid('describe/suite desteklenmiyor');
  if(results!==summary.tests||plain!==summary.pass||!summaryConsistent(summary))throw invalid(t("preflight.14"));
  return summary;
}

// ---------------------------------------------------------------- source fingerprint

/** What a recorded test run is bound to: everything that decides whether the suite would pass today. */
export const FINGERPRINT_ROOTS=['src','scripts','test','tools','package.json','package-lock.json','tsconfig.json','tollkeeper.config.json','.state/provider-versions.json'] as const;
export function sourceFingerprint(project:string):{fingerprint:string;files:number} {
  const files:Record<string,string>={};
  const walk=(rel:string)=>{
    const full=path.join(project,...rel.split('/')),st=fs.lstatSync(full,{throwIfNoEntry:false});
    if(!st)return void(files[rel]='missing');
    if(st.isSymbolicLink())throw new SafeError('PREFLIGHT_SOURCE_LINK',t("errors.PREFLIGHT_SOURCE_LINK"));
    if(st.isFile())return void(files[rel]=sha(fs.readFileSync(full)));
    if(!st.isDirectory())throw new SafeError('PREFLIGHT_SOURCE_LINK',t("errors.PREFLIGHT_SOURCE_LINK.2"));
    for(const e of fs.readdirSync(full).sort())walk(rel+'/'+e);
  };
  for(const r of FINGERPRINT_ROOTS)walk(r);
  return {fingerprint:sha(JSON.stringify(files)),files:Object.keys(files).length};
}

// ---------------------------------------------------------------- the record

export interface CommandOutcome {exitCode:number|null;failure:string|null;durationMs:number;}
export interface EvidenceOutcome {id:string;valid:boolean;detail:Record<string,unknown>;}
export interface PreflightRecord {
  version:1;kind:'n5-preflight-record';createdAt:string;
  source:{fingerprint:string;files:number};node:string;
  typecheck:CommandOutcome;
  tests:CommandOutcome&{summary:TestSummary|null;outputSha256:string|null};
  evidence:EvidenceOutcome[];
}
const isObject=(v:unknown):v is Record<string,any>=>!!v&&typeof v==='object'&&!Array.isArray(v);
const count=(v:unknown)=>Number.isInteger(v)&&(v as number)>=0;
const names=(v:unknown)=>Array.isArray(v)&&v.every(n=>typeof n==='string');
/** Shape only. Whether the record is acceptable is the gate's question. */
export function validateRecord(value:unknown):PreflightRecord {
  const bad=()=>new SafeError('PREFLIGHT_RECORD_INVALID',t("errors.PREFLIGHT_RECORD_INVALID"));
  const r=value as PreflightRecord;
  if(!isObject(r)||r.version!==1||r.kind!=='n5-preflight-record'||typeof r.createdAt!=='string'||!Number.isFinite(Date.parse(r.createdAt))||
    !isObject(r.source)||!/^[0-9a-f]{64}$/.test(String(r.source.fingerprint))||!count(r.source.files)||typeof r.node!=='string'||
    !isObject(r.typecheck)||!isObject(r.tests)||!Array.isArray(r.evidence))throw bad();
  const s=r.tests.summary as unknown as Record<string,unknown>|null;
  if(s!==null&&(!isObject(s)||!['tests','pass','fail','cancelled','skipped','todo'].every(k=>count(s[k]))||!names(s.skippedNames)||!names(s.todoNames)||!names(s.failingNames)))throw bad();
  if(r.evidence.some(e=>!isObject(e)||typeof e.id!=='string'||typeof e.valid!=='boolean'))throw bad();
  // One verification per evidence id. Two entries for one id are ambiguous whatever they say and in whatever order.
  if(new Set(r.evidence.map(e=>e.id)).size!==r.evidence.length)throw new SafeError('PREFLIGHT_EVIDENCE_DUPLICATE',t("errors.PREFLIGHT_EVIDENCE_DUPLICATE"));
  return r;
}

export interface RecordRunner {
  /** Runs a fixed Host command (no shell) and returns its exit status and, when asked, its standard output. */
  run:(argv:string[],options:{keepStdout:boolean;timeoutMs:number})=>Promise<CommandOutcome&{stdout:string}>;
  /** Host verification of each required evidence item. */
  evidence:()=>Promise<EvidenceOutcome[]>;
  now?:()=>Date;
}
/**
 * The Host runs typecheck and the full offline suite itself and reads the TAP result; nobody reports these numbers to it.
 * The source fingerprint is taken before and after: a source that changed while the suite ran gives no record.
 */
export async function producePreflightRecord(project:string,node:string,runner:RecordRunner):Promise<PreflightRecord> {
  const before=sourceFingerprint(project),now=runner.now??(()=>new Date());
  const tsc=path.join(project,'node_modules','typescript','bin','tsc');
  const typecheck=await runner.run([node,tsc,'--noEmit','-p',path.join(project,'tsconfig.json')],{keepStdout:false,timeoutMs:600000});
  const tests=await runner.run([node,'--disable-warning=ExperimentalWarning','--test','--test-reporter=tap','test/*.test.ts'],{keepStdout:true,timeoutMs:1800000});
  let summary:TestSummary|null=null;try{summary=parseTapSummary(tests.stdout);}catch{}
  const evidence=await runner.evidence(),after=sourceFingerprint(project);
  if(after.fingerprint!==before.fingerprint)throw new SafeError('PREFLIGHT_SOURCE_CHANGED',t("errors.PREFLIGHT_SOURCE_CHANGED"));
  return {version:1,kind:'n5-preflight-record',createdAt:now().toISOString(),source:before,node:process.version,
    typecheck:{exitCode:typecheck.exitCode,failure:typecheck.failure,durationMs:typecheck.durationMs},
    tests:{exitCode:tests.exitCode,failure:tests.failure,durationMs:tests.durationMs,summary,outputSha256:tests.stdout?sha(tests.stdout):null},evidence};
}

/**
 * The Host's own record store: records as files, each anchored by hash in an audit chain. A record that is not anchored,
 * or whose bytes changed after anchoring, does not count.
 */
export class PreflightLedger {
  readonly root:string;readonly store:Store;
  constructor(root:string){this.root=path.resolve(root);fs.mkdirSync(path.join(this.root,'records'),{recursive:true});this.store=new Store(this.root);}
  close():void{this.store.close();}
  /** Writes a record the Host produced itself. Refused when the source changed while it was produced. */
  save(record:PreflightRecord):{file:string;sha256:string} {
    validateRecord(record);
    const text=JSON.stringify(record,null,2)+'\n',hash=sha(text),name=record.createdAt.replace(/[:.]/g,'-')+'-'+hash.slice(0,12)+'.json',file=path.join(this.root,'records',name);
    fs.writeFileSync(file,text,{flag:'wx'});
    this.store.audit(null,'preflight.record',{file:name,sha256:hash,fingerprint:record.source.fingerprint,createdAt:record.createdAt,
      typecheckExit:record.typecheck.exitCode,tests:record.tests.summary?{tests:record.tests.summary.tests,pass:record.tests.summary.pass,fail:record.tests.summary.fail,
        cancelled:record.tests.summary.cancelled,skipped:record.tests.summary.skipped,todo:record.tests.summary.todo}:null,evidence:record.evidence.map(e=>({id:e.id,valid:e.valid}))});
    return {file,sha256:hash};
  }
  /** The newest anchored record and whether its bytes still match the anchor. */
  latest():{record:PreflightRecord|null;anchored:boolean;sha256:string|null} {
    if(!this.store.verifyAudit().valid)return {record:null,anchored:false,sha256:null};
    const row=this.store.db.prepare("SELECT detail_json FROM actions WHERE kind='preflight.record' ORDER BY seq DESC LIMIT 1").get() as any;
    if(!row)return {record:null,anchored:false,sha256:null};
    const detail=JSON.parse(row.detail_json),file=path.join(this.root,'records',String(detail.file));
    if(path.dirname(file)!==path.join(this.root,'records')||!fs.existsSync(file))return {record:null,anchored:false,sha256:detail.sha256};
    const text=fs.readFileSync(file,'utf8');
    try{return {record:validateRecord(JSON.parse(text)),anchored:sha(text)===detail.sha256,sha256:detail.sha256};}catch{return {record:null,anchored:false,sha256:detail.sha256};}
  }
}

// ---------------------------------------------------------------- requirements

export type PreflightProfile='acceptance'|'production';
export interface PreflightRequirement {
  name:string;profile:PreflightProfile;
  /** acceptance only: a recorded run of typecheck and the full suite. */
  record:null|{maxAgeMs:number;allowedSkips:readonly string[];requiredEvidence:readonly string[]};
  provider:{provider:NativeProvider;surface:Surface;level:QualificationLevel};
  /** A passed model-free conformance run of this sandbox profile on the same executable, not older than maxAgeMs. */
  sandbox:null|{profile:string;maxAgeMs:number};
  additionalSandbox?:{profile:string;maxAgeMs:number};
  quota:null|{role:Role};
}
const DAY=24*3600000;
/** The skip the repository has carried since R0: the pinned 0.167.2 binary is no longer installed. */
export const HISTORICAL_SKIP='R0 production session completes a scripted six-call turn against the real pinned app-server without any model';
export const EVIDENCE_IDS=['r0-archive','n3-live','n4.1-live','n4.2-live'] as const;
/**
 * Registered requirements. A caller names one; it cannot pass its own, weaker definition (the gate compares the
 * requirement it receives with the registered one byte for byte).
 */
const deepFreeze=<T,>(v:T):T=>{if(v&&typeof v==='object'){for(const x of Object.values(v))deepFreeze(x);Object.freeze(v);}return v;};
export const PREFLIGHT_REQUIREMENTS:Readonly<Record<string,PreflightRequirement>>=deepFreeze({
  'n5-live-acceptance':{name:'n5-live-acceptance',profile:'acceptance',record:{maxAgeMs:DAY,allowedSkips:[HISTORICAL_SKIP],requiredEvidence:[...EVIDENCE_IDS]},
    provider:{provider:'codex',surface:'native-exec',level:'live'},sandbox:{profile:'native-ceo',maxAgeMs:7*DAY},quota:{role:'ceo-plan'}},
  'native-production-task':{name:'native-production-task',profile:'production',record:null,
    provider:{provider:'codex',surface:'native-exec',level:'live'},sandbox:{profile:'native-workspace',maxAgeMs:30*DAY},quota:{role:'worker'}},
  /** One native CEO session inside a user grant (N5.4). Like a Worker task: no test-suite record, its own sandbox profile and quota role. */
  'native-ceo-session':{name:'native-ceo-session',profile:'production',record:null,
    provider:{provider:'codex',surface:'native-exec',level:'live'},sandbox:{profile:'native-ceo',maxAgeMs:30*DAY},quota:{role:'ceo-plan'}},
  'native-run':{name:'native-run',profile:'production',record:null,
    provider:{provider:'codex',surface:'native-exec',level:'live'},sandbox:{profile:'native-ceo',maxAgeMs:30*DAY},
    additionalSandbox:{profile:'native-workspace',maxAgeMs:30*DAY},quota:{role:'ceo-plan'}},
  /** Supervised live smoke promotion for an offline-qualified Codex binary whose MXC conformance passed. */
  'native-codex-smoke':{name:'native-codex-smoke',profile:'production',record:null,
    provider:{provider:'codex',surface:'native-exec',level:'offline'},sandbox:{profile:'native-ceo',maxAgeMs:30*DAY},
    additionalSandbox:{profile:'native-workspace',maxAgeMs:30*DAY},quota:{role:'ceo-plan'}},
  /** Per-session CEO preflight during supervised Codex live smoke promotion. */
  'native-codex-smoke-ceo':{name:'native-codex-smoke-ceo',profile:'production',record:null,
    provider:{provider:'codex',surface:'native-exec',level:'offline'},sandbox:{profile:'native-ceo',maxAgeMs:30*DAY},quota:{role:'ceo-plan'}},
  /** Per-task Worker/Reviewer preflight during supervised Codex live smoke promotion. */
  'native-codex-smoke-task':{name:'native-codex-smoke-task',profile:'production',record:null,
    provider:{provider:'codex',surface:'native-exec',level:'offline'},sandbox:{profile:'native-workspace',maxAgeMs:30*DAY},quota:{role:'worker'}},
  'native-claude-readonly':{name:'native-claude-readonly',profile:'production',record:null,
    provider:{provider:'claude',surface:'native-readonly',level:'offline'},sandbox:null,quota:{role:'reviewer'}},
  'native-claude-worker':{name:'native-claude-worker',profile:'production',record:null,
    provider:{provider:'claude',surface:'native-worker-hosttool',level:'offline'},sandbox:{profile:'native-workspace',maxAgeMs:30*DAY},quota:{role:'worker'}},
  'native-claude-ceo':{name:'native-claude-ceo',profile:'production',record:null,
    provider:{provider:'claude',surface:'native-worker-hosttool',level:'offline'},sandbox:{profile:'native-ceo',maxAgeMs:30*DAY},quota:{role:'ceo-plan'}},
  'native-antigravity-gemini-readonly':{name:'native-antigravity-gemini-readonly',profile:'production',record:null,
    provider:{provider:'antigravity-gemini',surface:'native-readonly',level:'offline'},sandbox:null,quota:{role:'reviewer'}},
  'native-antigravity-gemini-worker':{name:'native-antigravity-gemini-worker',profile:'production',record:null,
    provider:{provider:'antigravity-gemini',surface:'native-worker-hosttool',level:'offline'},sandbox:{profile:'native-workspace',maxAgeMs:30*DAY},quota:{role:'worker'}},
  'native-antigravity-gemini-ceo':{name:'native-antigravity-gemini-ceo',profile:'production',record:null,
    provider:{provider:'antigravity-gemini',surface:'native-worker-hosttool',level:'offline'},sandbox:{profile:'native-ceo',maxAgeMs:30*DAY},quota:{role:'ceo-plan'}},
  'native-antigravity-claude-readonly':{name:'native-antigravity-claude-readonly',profile:'production',record:null,
    provider:{provider:'antigravity-claude',surface:'native-readonly',level:'offline'},sandbox:null,quota:{role:'reviewer'}},
  'native-antigravity-claude-worker':{name:'native-antigravity-claude-worker',profile:'production',record:null,
    provider:{provider:'antigravity-claude',surface:'native-worker-hosttool',level:'offline'},sandbox:{profile:'native-workspace',maxAgeMs:30*DAY},quota:{role:'worker'}},
  'native-antigravity-claude-ceo':{name:'native-antigravity-claude-ceo',profile:'production',record:null,
    provider:{provider:'antigravity-claude',surface:'native-worker-hosttool',level:'offline'},sandbox:{profile:'native-ceo',maxAgeMs:30*DAY},quota:{role:'ceo-plan'}},
});
export function requirement(name:string):PreflightRequirement {
  const r=PREFLIGHT_REQUIREMENTS[name];if(!r)throw new SafeError('PREFLIGHT_REQUIREMENT_UNKNOWN',t("errors.PREFLIGHT_REQUIREMENT_UNKNOWN"));return structuredClone(r);
}

export interface PreflightAuthorization {
  /** The user's authorization reference (recorded, never interpreted). */
  reference:string;
  exceptions:{check:string;name:string}[];
}
export interface ConformanceFact {passed:boolean;profile:string;cliSha256:string|null;createdAt:string;}
/** Facts the Host gathered for this decision. Nothing in here comes from a model. */
export interface PreflightInputs {
  now:number;
  sourceFingerprint:string|null;
  record:{record:PreflightRecord|null;anchored:boolean;sha256:string|null}|null;
  executable:{version:string|null;sha256:string|null};registry:VersionRegistry;
  /** Optional: SHA-256 of the Codex executable that owns the MXC sandbox conformance when the session provider is Claude. */
  sandboxCliSha256?:string|null;
  toolchain:boolean;
  conformance:ConformanceFact|null;
  additionalConformance?:ConformanceFact|null;
  quota:QuotaSnapshot[]|null;config:Config;
  /** Optional: override which provider's quota is checked (used by `native-run` when CEO routes dynamically to another provider). */
  quotaProvider?:NativeProvider;
  /** Optional: per-provider reserve override from config.quotaPolicy.reserves. */
  reserveOverride?:number;
  /** Number of sessions covered by this quota check. Default 1. */
  plannedSessions?:number;
  consumption?:NativeConsumptionSample[];
}
export interface PreflightCheck {id:string;passed:boolean;code:string|null;detail:Record<string,unknown>;}
export interface PreflightDecision {
  requirement:string;profile:PreflightProfile;at:string;passed:boolean;checks:PreflightCheck[];
  exceptionsApplied:{check:string;name:string;outcome:'fail'|'skip'}[];authorizationReference:string|null;failures:string[];
}

/** Pure: the same requirement, facts and authorization always give the same decision. */
export function evaluatePreflight(req:PreflightRequirement,inputs:PreflightInputs,authorization:PreflightAuthorization|null=null):PreflightDecision {
  const checks:PreflightCheck[]=[],applied:PreflightDecision['exceptionsApplied']=[];
  const add=(id:string,passed:boolean,code:string|null,detail:Record<string,unknown>={})=>checks.push({id,passed,code:passed?null:code,detail});
  const registered=PREFLIGHT_REQUIREMENTS[req?.name];
  add('requirement-registered',!!registered&&jsonSafe(registered)===jsonSafe(req),'PREFLIGHT_REQUIREMENT_UNKNOWN',{name:req?.name??null});
  // An authorization may except only named tests. Anything else is refused, and so is a malformed one.
  let exceptions:{check:string;name:string}[]=[];
  if(authorization!==null){
    const ok=isObject(authorization)&&typeof authorization.reference==='string'&&!!authorization.reference.trim()&&authorization.reference.length<=200&&
      Array.isArray(authorization.exceptions)&&authorization.exceptions.length<=20&&authorization.exceptions.every(e=>isObject(e)&&typeof e.check==='string'&&typeof e.name==='string'&&!!e.name);
    const unsupported=ok?authorization.exceptions.filter(e=>e.check!=='test').map(e=>e.check):[];
    add('authorization-valid',ok&&unsupported.length===0,ok?'PREFLIGHT_EXCEPTION_UNSUPPORTED':'PREFLIGHT_AUTHORIZATION_INVALID',{unsupported});
    if(ok)exceptions=authorization.exceptions.filter(e=>e.check==='test');
  }
  if(req.record){
    const holder=inputs.record,record=holder?.record??null;
    add('record-present',!!record,'PREFLIGHT_RECORD_MISSING');
    add('record-anchored',!!record&&holder!.anchored,'PREFLIGHT_RECORD_UNANCHORED',{sha256:holder?.sha256??null});
    // The gate does not trust that its caller validated the record: the shape, the discriminants and evidence-id
    // uniqueness are checked again here. A record that fails them is not read any further.
    let shape:string|null=null;
    if(record){try{validateRecord(record);}catch(e){shape=e instanceof SafeError?e.code:'PREFLIGHT_RECORD_INVALID';}
      add('record-valid',shape===null,shape);}
    if(record&&shape===null){
      const created=Date.parse(record.createdAt),age=inputs.now-created;
      add('record-current-source',!!inputs.sourceFingerprint&&record.source.fingerprint===inputs.sourceFingerprint,'PREFLIGHT_RECORD_STALE',
        {recorded:record.source.fingerprint,current:inputs.sourceFingerprint});
      add('record-fresh',Number.isFinite(created)&&age>=-60000&&age<=req.record.maxAgeMs,'PREFLIGHT_RECORD_EXPIRED',{ageMs:age,maxAgeMs:req.record.maxAgeMs});
      add('typecheck',record.typecheck.exitCode===0&&record.typecheck.failure===null,'PREFLIGHT_TYPECHECK_FAILED',{exitCode:record.typecheck.exitCode});
      const s=record.tests.summary;
      if(!s)add('tests',false,'PREFLIGHT_TEST_OUTPUT_INVALID',{exitCode:record.tests.exitCode});
      else{
        // Counters are authoritative. Every failure, cancellation, skip and todo the runner counted must also be named,
        // and the runner's exit status must agree with them (Node exits non-zero exactly when a test failed or was
        // cancelled). An inconsistent summary is unreadable, whatever its names say.
        const failed=s.fail+s.cancelled,consistent=summaryConsistent(s)&&(record.tests.exitCode!==0||failed===0);
        add('tests-consistent',consistent,'PREFLIGHT_TEST_OUTPUT_INVALID',{tests:s.tests,pass:s.pass,fail:s.fail,cancelled:s.cancelled,skipped:s.skipped,todo:s.todo,exitCode:record.tests.exitCode});
        // An exception (or an allowed skip) covers a name only when that name occurs exactly once in its list: a second
        // test with the same name is a different, unexcepted outcome.
        const once=(list:string[],name:string)=>list.indexOf(name)===list.lastIndexOf(name);
        const excepted=(list:string[],name:string)=>exceptions.some(e=>e.name===name)&&once(list,name);
        const allowedSkip=(name:string)=>req.record!.allowedSkips.includes(name)&&once(s.skippedNames,name);
        const unexpectedFailing=s.failingNames.filter(n=>!excepted(s.failingNames,n)),unexpectedSkips=s.skippedNames.filter(n=>!allowedSkip(n)&&!excepted(s.skippedNames,n));
        for(const n of s.failingNames)if(excepted(s.failingNames,n))applied.push({check:'test',name:n,outcome:'fail'});
        for(const n of s.skippedNames)if(!allowedSkip(n)&&excepted(s.skippedNames,n))applied.push({check:'test',name:n,outcome:'skip'});
        // A non-zero exit with no failing test line (a crash, a file that failed to load) is never excepted.
        const exitExplained=record.tests.exitCode===0||(s.failingNames.length>0&&unexpectedFailing.length===0);
        add('tests-run',s.tests>0&&record.tests.failure===null&&exitExplained,'PREFLIGHT_TESTS_NOT_RUN',{tests:s.tests,exitCode:record.tests.exitCode});
        add('tests-no-failures',unexpectedFailing.length===0&&s.failingNames.length===failed,'PREFLIGHT_TEST_FAILED',{fail:s.fail,cancelled:s.cancelled,unexpected:unexpectedFailing.slice(0,20)});
        add('tests-no-todo',s.todo===0&&s.todoNames.length===0,'PREFLIGHT_TEST_TODO',{todo:s.todo});
        add('tests-only-allowed-skips',unexpectedSkips.length===0&&s.skippedNames.length===s.skipped,'PREFLIGHT_TEST_SKIPPED',{skipped:s.skipped,unexpected:unexpectedSkips.slice(0,20)});
      }
      // Exactly one verification per required id (validateRecord already refused duplicates; counted again here).
      for(const id of req.record.requiredEvidence){const matches=record.evidence.filter(x=>x.id===id);
        add('evidence:'+id,matches.length===1&&matches[0].valid===true,matches.length===0?'PREFLIGHT_EVIDENCE_MISSING':matches.length>1?'PREFLIGHT_EVIDENCE_DUPLICATE':'PREFLIGHT_EVIDENCE_INVALID');}
    }
  }
  const cli=inputs.executable;
  const versionedProvider=toVersionedProvider(req.provider.provider);
  add('provider-qualified',!!cli.version&&!!cli.sha256&&isQualified(inputs.registry,versionedProvider,req.provider.surface,cli.version,cli.sha256,req.provider.level),
    'PREFLIGHT_PROVIDER_UNQUALIFIED',{version:cli.version,surface:req.provider.surface,level:req.provider.level});
  add('toolchain',inputs.toolchain===true,'PREFLIGHT_TOOLCHAIN_UNAVAILABLE');
  const sandboxSha=inputs.sandboxCliSha256??cli.sha256;
  const checkSandbox=(id:string,required:NonNullable<PreflightRequirement['sandbox']>,c:ConformanceFact|null)=>{
    const created=c?Date.parse(c.createdAt):NaN;
    add(id,!!c&&c.passed===true&&c.profile===required.profile&&!!sandboxSha&&c.cliSha256===sandboxSha&&Number.isFinite(created)&&inputs.now-created<=required.maxAgeMs&&inputs.now-created>=-60000,
      'PREFLIGHT_SANDBOX_UNVERIFIED',{profile:required.profile,observed:c?{profile:c.profile,passed:c.passed,sameExecutable:!!sandboxSha&&c.cliSha256===sandboxSha,createdAt:c.createdAt}:null});
  };
  if(req.sandbox)checkSandbox('sandbox-ready',req.sandbox,inputs.conformance);
  if(req.additionalSandbox)checkSandbox('workspace-sandbox-ready',req.additionalSandbox,inputs.additionalConformance??null);
  if(req.quota){
    const planned=inputs.plannedSessions??1;
    const provider=inputs.quotaProvider??req.provider.provider;
    const snapshot=inputs.quota?.find(q=>q.provider===provider);
    const effectiveReserve=isAntigravityProvider(provider)
      ?(inputs.reserveOverride??providerReserve(provider,inputs.config))
      :inputs.reserveOverride;
    const guard=Number.isInteger(planned)&&planned>=1&&planned<=50
      ?req.name==='n5-live-acceptance'?quotaEligible(snapshot,inputs.config,inputs.now,req.quota.role,{byWindow:{},factor:planned})
        :nativeQuota(snapshot,inputs.config,inputs.now,req.quota.role,inputs.consumption,planned,effectiveReserve)
      :{eligible:false,reason:'planned_sessions_invalid'};
    add('quota',guard.eligible,'PREFLIGHT_QUOTA_INELIGIBLE',{provider,reason:guard.reason,plannedSessions:planned,role:req.quota.role,
      ...(!guard.eligible&&req.name!=='n5-live-acceptance'?{message:quotaRefusal(guard,snapshot,provider)}:{})});
  }
  const failures=checks.filter(c=>!c.passed).map(c=>c.code!);
  return {requirement:req?.name??'',profile:req.profile,at:new Date(inputs.now).toISOString(),passed:failures.length===0,checks,exceptionsApplied:applied,
    authorizationReference:authorization&&typeof authorization.reference==='string'?authorization.reference.slice(0,200):null,failures:[...new Set(failures)]};
}

/** Proof that an audited decision passed. Only `gatedInvoke` makes one. */
export interface PreflightPass {readonly requirement:string;readonly decisionSha256:string;readonly at:string;}
const passes=new WeakSet<object>();
export function isPreflightPass(value:unknown):value is PreflightPass {return typeof value==='object'&&value!==null&&passes.has(value);}

export function preflightQuotaRefusal(decision?:PreflightDecision):string|null {
  const message=decision?.checks.find(c=>c.id==='quota'&&!c.passed)?.detail.message;
  return typeof message==='string'?message:null;
}

/** Formats failed preflight checks (with observed values) in plain Turkish for reports, CLI, and Dashboard. */
export function formatPreflightFailureTr(decision:PreflightDecision|null|undefined):string|null {
  if(!decision||decision.passed)return null;
  const failed=decision.checks.filter(c=>!c.passed);
  if(!failed.length)return t("preflight.15", { p0: decision.requirement, p1: decision.failures.join(', ')||'bilinmeyen neden' });
  const parts=failed.map(c=>{
    const d=c.detail??{};
    if(c.code==='PREFLIGHT_SANDBOX_UNVERIFIED'){
      const prof=typeof d.profile==='string'?d.profile:c.id;
      const obs=d.observed as {profile?:string;passed?:boolean;sameExecutable?:boolean;createdAt?:string}|null|undefined;
      if(!obs){
        return `${c.id} (${prof}): uygunluk verisi eksik (observed: null)`;
      }
      const why=!obs.passed?t("preflight.16")
        :!obs.sameExecutable?t("preflight.17")
        :obs.profile!==prof?t("preflight.18", { p0: obs.profile })
        :t("preflight.19", { p0: obs.createdAt??'?' });
      return `${c.id} (${prof}): ${why}`;
    }
    if(c.code==='PREFLIGHT_PROVIDER_UNQUALIFIED'||c.code==='PROVIDER_REQUALIFY_FAILED'||c.code==='NEEDS_USER_REQUALIFY'){
      if(typeof d.message==='string')return `${c.id}: ${d.message}`;
      return t("preflight.20", { p0: c.id, p1: String(d.version??t("cliUpdate.53")), p2: String(d.surface??''), p3: String(d.level??'') });
    }
    if(c.code==='PREFLIGHT_QUOTA_INELIGIBLE'){
      return typeof d.message==='string'&&d.message?`${c.id}: ${d.message}`:`${c.id}: kota yetersiz (${d.reason??'ineligible'})`;
    }
    if(c.code==='PREFLIGHT_TOOLCHAIN_UNAVAILABLE'){
      return t("preflight.21", { p0: c.id });
    }
    return `${c.id}: ${c.code??'FAILED'}`;
  });
  return t("preflight.15", { p0: decision.requirement, p1: parts.join('; ') });
}

/**
 * Decide, audit, and only then invoke. The decision (passed or not) is written to `audit` before `invoke` can run; a
 * failed decision throws PREFLIGHT_FAILED and `invoke` is never called. Inputs are collected by the Host at call time.
 */
export function failedPreflight(requirement:string,code:string,detail:Record<string,unknown>={}):PreflightDecision{
  return {requirement,profile:'production',at:new Date().toISOString(),passed:false,
    checks:[{id:requirement,passed:false,code,detail}],exceptionsApplied:[],authorizationReference:null,failures:[code]};
}

export async function gatedInvoke<T>(audit:Store,taskId:string|null,req:PreflightRequirement,collect:()=>Promise<PreflightInputs>,
  invoke:(pass:PreflightPass)=>Promise<T>,authorization:PreflightAuthorization|null=null):Promise<T> {
  let decision:PreflightDecision;
  try{decision=evaluatePreflight(req,await collect(),authorization);}
  catch(e){
    decision=failedPreflight(req.name,'PREFLIGHT_INPUTS_UNAVAILABLE',{error:e instanceof SafeError?e.code:'INTERNAL'});
  }
  const text=jsonSafe(decision);
  audit.atomic(()=>{
    audit.audit(taskId,'preflight.decision',{...decision,decisionSha256:sha(text)});
    for(const e of decision.exceptionsApplied)audit.audit(taskId,'preflight.exception_applied',{...e,requirement:decision.requirement,reference:decision.authorizationReference});
  });
  if(!decision.passed)throw Object.assign(new SafeError('PREFLIGHT_FAILED',t("errors.PREFLIGHT_FAILED.2")+decision.failures.join(', ')),{decision});
  const pass:PreflightPass=Object.freeze({requirement:decision.requirement,decisionSha256:sha(text),at:decision.at});passes.add(pass);
  return invoke(pass);
}

/** The newest model-free conformance report for a sandbox profile under `dir` (qualification-reports/...). */
export function latestConformance(dir:string,profile:string):ConformanceFact|null {
  if(!fs.existsSync(dir))return null;
  let best:ConformanceFact|null=null;
  for(const run of fs.readdirSync(dir).filter(n=>n.startsWith('run-')).sort()){
    const file=path.join(dir,run,'verification.json');if(!fs.existsSync(file))continue;
    try{const r=JSON.parse(fs.readFileSync(file,'utf8'));const name=r?.profile?.name;
      if(name!==profile||typeof r.createdAt!=='string')continue;
      const fact={passed:r.passed===true,profile:name,cliSha256:r.cli?.observedSha256??null,createdAt:r.createdAt};
      if(!best||Date.parse(fact.createdAt)>Date.parse(best.createdAt))best=fact;}catch{}
  }
  return best;
}
