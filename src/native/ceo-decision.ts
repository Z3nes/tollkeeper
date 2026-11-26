// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

/**
 * N5.2: the CEO's structured decision contract, and the Host's validation of every actionable decision against the
 * user's grant and the grant's durable ledger.
 *
 * A decision is untrusted model output. It is parsed strictly (size, JSON, duplicate keys, exact shape), then checked
 * against the immutable grant and what the ledger says has already been committed. A decision can only ask for work
 * inside the grant; it can never widen scope, add models or efforts, raise budgets, enable a capability, or reuse a
 * task key. Every violation is reported (the Host records all of them); one violation rejects the whole decision.
 *
 * The CEO's engineering judgment is free inside those bounds: decomposition, dependencies, Worker and Reviewer
 * model and effort, verification commands, whether to review, how many bounded repairs, follow-up tasks after a
 * rejection, completion, and escalation to the user for anything outside the grant.
 */
import {createHash} from 'node:crypto';
import {SafeError,jsonSafe,redact} from '../security.ts';
import {supportsEffort,isEffort,modelProvider} from '../routing.ts';
import {isAntigravityProvider} from '../types.ts';
import {deriveAntigravityFamilyAndEffort} from './model-catalog.ts';
import type {CatalogEffort} from '../config.ts';
import {hasDuplicateKey} from './review.ts';
import {BIDI_CONTROL,assertPattern,grantedEfforts,pathTextProblem,patternCovered,patternsOverlap} from './grant.ts';
import type {NativeGrant} from './grant.ts';

export const DECISION_KINDS=['plan','follow_up','complete','escalate'] as const;
export type DecisionKind=typeof DECISION_KINDS[number];
export const ESCALATION_NEEDS=['scope','budget','model','capability','clarification','other'] as const;
export const DECISION_LIMITS={rawBytes:128*1024,tasksPerDecision:8,objective:12000,rationale:2000,summary:4000,question:2000,patterns:40,verification:10} as const;
export interface TaskProposal {
  key:string;objective:string;dependsOn:string[];
  scope:{paths:string[];deletePaths:string[];maxFiles:number;maxTotalBytes:number};
  worker:{model:string;effort:CatalogEffort};
  /** null: no AI Reviewer; acceptance then rests on the Host's verification alone. */
  review:{model:string;effort:CatalogEffort;objective:string|null}|null;
  /** Grant command ids. */
  verification:string[];
  limits:{maxRepairs:number;maxReviews:number};
  /** A Worker that may be repaired keeps its CLI session (written to the user's Codex directory). Must equal maxRepairs > 0. */
  persistentWorker:boolean;
  /** Command network for the Worker. There is no runtime for it; true is always refused. */
  commandNetwork:boolean;
  rationale:string;
}
export interface CeoDecision {
  kind:DecisionKind;summary:string;
  tasks:TaskProposal[];
  followUp:{of:string;task:TaskProposal}|null;
  escalation:{needs:(typeof ESCALATION_NEEDS)[number][];question:string}|null;
}

const proposalSchema={type:'object',additionalProperties:false,
  required:['key','objective','dependsOn','scope','worker','review','verification','limits','persistentWorker','commandNetwork','rationale'],
  properties:{key:{type:'string'},objective:{type:'string'},dependsOn:{type:'array',items:{type:'string'}},
    scope:{type:'object',additionalProperties:false,required:['paths','deletePaths','maxFiles','maxTotalBytes'],
      properties:{paths:{type:'array',items:{type:'string'}},deletePaths:{type:'array',items:{type:'string'}},maxFiles:{type:'integer'},maxTotalBytes:{type:'integer'}}},
    worker:{type:'object',additionalProperties:false,required:['model','effort'],properties:{model:{type:'string'},effort:{type:'string'}}},
    review:{anyOf:[{type:'object',additionalProperties:false,required:['model','effort','objective'],properties:{model:{type:'string'},effort:{type:'string'},objective:{type:['string','null']}}},{type:'null'}]},
    verification:{type:'array',items:{type:'string'}},
    limits:{type:'object',additionalProperties:false,required:['maxRepairs','maxReviews'],properties:{maxRepairs:{type:'integer'},maxReviews:{type:'integer'}}},
    persistentWorker:{type:'boolean'},commandNetwork:{type:'boolean'},rationale:{type:'string'}}} as const;
/**
 * JSON Schema for `--output-schema`. The provider's constraint is a convenience; parseCeoDecision applies the shape
 * again and every rule a schema cannot express.
 */
export const CEO_DECISION_SCHEMA={type:'object',additionalProperties:false,required:['kind','summary','tasks','followUp','escalation'],
  properties:{kind:{type:'string',enum:[...DECISION_KINDS]},summary:{type:'string'},tasks:{type:'array',items:proposalSchema},
    followUp:{anyOf:[{type:'object',additionalProperties:false,required:['of','task'],properties:{of:{type:'string'},task:proposalSchema}},{type:'null'}]},
    escalation:{anyOf:[{type:'object',additionalProperties:false,required:['needs','question'],properties:{needs:{type:'array',items:{type:'string',enum:[...ESCALATION_NEEDS]}},question:{type:'string'}}},{type:'null'}]}}} as const;

export type DecisionParseCode='DECISION_MISSING'|'DECISION_TOO_LARGE'|'DECISION_NOT_JSON'|'DECISION_DUPLICATE_KEY'|'DECISION_SHAPE'|'DECISION_KIND_INVALID'|'DECISION_INCONSISTENT'|'DECISION_TEXT_INVALID'|'DECISION_IDENTIFIER_INVALID';
export type DecisionParse={ok:true;decision:CeoDecision;rawSha256:string}|{ok:false;code:DecisionParseCode;violations:Violation[];rawSha256:string|null};
const sha=(t:string)=>createHash('sha256').update(t).digest('hex');
const exact=(v:unknown,keys:readonly string[]):v is Record<string,any>=>!!v&&typeof v==='object'&&!Array.isArray(v)&&Object.getPrototypeOf(v)===Object.prototype&&
  Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v as object,k));
const strings=(v:unknown,max:number,len=400)=>Array.isArray(v)&&v.length<=max&&v.every(x=>typeof x==='string'&&x.length<=len);
const integer=(v:unknown)=>typeof v==='number'&&Number.isSafeInteger(v);
/** Model text the Host keeps: control characters other than LF removed, secret-like content refused, bounded. */
const usable=(v:unknown,max:number,required=true)=>typeof v==='string'&&v.length<=max&&(!required||v.trim().length>0)&&!/[\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029]/.test(v)&&!BIDI_CONTROL.test(v)&&redact(v)===v;
/**
 * Identifiers a decision names (task keys, dependencies, follow-up targets, command ids, bare model ids, efforts) are
 * ASCII words: nothing invisible, nothing reordered, nothing that case or normalization could make equal to another
 * identifier, and nothing secret-like (it would be stored redacted and no longer match its own binding).
 *
 * Contract: `worker.model` and `review.model` ALWAYS take bare model identifiers (e.g. "gpt-6.1-sol", "sonnet",
 * "opus"), separate from provider names. Provider-qualified forms such as "claude/sonnet" or "codex/gpt-6.1-sol" are
 * rejected by DECISION_IDENTIFIER because "/" is not permitted; the CEO prompt lists bare model identifiers separately
 * from provider names. The validator then applies its narrower rules (TASK_KEY, grant command ids, granted models/efforts).
 */
export const DECISION_IDENTIFIER=/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const identifier=(v:string)=>DECISION_IDENTIFIER.test(v)&&redact(v)===v;
/** Paths and patterns: the grant's Unicode path policy (NFC, no bidi/invisible/control, case-stable) and nothing secret-like. Grammar is the validator's. */
const pathText=(v:string)=>pathTextProblem(v)===null&&redact(v)===v;
export const TASK_KEY=/^[a-z][a-z0-9_-]{0,40}$/;

const SAFE_VALUE_MAX=80;
/**
 * Formats an offending value for parse/validation violation diagnostics without leaking secrets or raw control/bidi
 * characters into durable ledger records or subsequent prompts. Never emits "[REDACTED]" so secret-bearing inputs leave
 * zero trace beyond their raw hash.
 */
function safeOffendingValue(v:unknown):string {
  if(typeof v!=='string'){
    const raw=JSON.stringify(v)??String(v);
    if(redact(raw)!==raw)return '<omitted: secret-like value>';
    return raw.length>SAFE_VALUE_MAX?raw.slice(0,SAFE_VALUE_MAX)+'…':raw;
  }
  if(redact(v)!==v)return '<omitted: secret-like value>';
  const clipped=v.length>SAFE_VALUE_MAX?v.slice(0,SAFE_VALUE_MAX)+'…':v;
  return JSON.stringify(clipped).replace(/[\x00-\x1f\x7f-\x9f\u061c\u200b-\u200f\u2028-\u202e\u2060\u2066-\u2069\ufeff]/g,c=>'\\u'+c.codePointAt(0)!.toString(16).padStart(4,'0'));
}

const allowedModelsFor=(grant:NativeGrant|undefined,role:'worker'|'reviewer'):string|null=>{
  if(!grant)return null;
  const list=[...new Set(grant.models.filter(m=>m.role===role).map(m=>m.model))];
  return list.length?list.join(', '):null;
};
const allowedEffortsFor=(grant:NativeGrant|undefined,role:'worker'|'reviewer'):string=>{
  if(!grant)return 'low, medium, high (or n/a if granted)';
  const list=[...new Set(grant.models.filter(m=>m.role===role).flatMap(m=>m.efforts))];
  return list.length?list.join(', '):'low, medium, high';
};
const allowedCommandsFor=(grant:NativeGrant|undefined):string|null=>{
  if(!grant)return null;
  const list=grant.commands.map(c=>c.id);
  return list.length?list.join(', '):null;
};

type ProposalReadResult={ok:true;proposal:TaskProposal}|{ok:false;code:DecisionParseCode;violations:Violation[]};

function readProposal(p:unknown,prefix:string,grant?:NativeGrant):ProposalReadResult {
  const shapeErr=(field:string,detail:string):ProposalReadResult=>({ok:false,code:'DECISION_SHAPE',violations:[{code:'DECISION_SHAPE',task:null,detail:`${field}: ${detail}`}]});
  if(!exact(p,['key','objective','dependsOn','scope','worker','review','verification','limits','persistentWorker','commandNetwork','rationale']))
    return shapeErr(prefix,'must be an object with exact keys key, objective, dependsOn, scope, worker, review, verification, limits, persistentWorker, commandNetwork, rationale');
  if(typeof p.key!=='string')return shapeErr(`${prefix}.key`,'must be a string');
  if(!strings(p.dependsOn,DECISION_LIMITS.tasksPerDecision*4,64))return shapeErr(`${prefix}.dependsOn`,'must be an array of task key strings');
  if(!exact(p.scope,['paths','deletePaths','maxFiles','maxTotalBytes']))return shapeErr(`${prefix}.scope`,'must have exact keys paths, deletePaths, maxFiles, maxTotalBytes');
  if(!strings(p.scope.paths,DECISION_LIMITS.patterns))return shapeErr(`${prefix}.scope.paths`,'must be an array of path pattern strings');
  if(!strings(p.scope.deletePaths,DECISION_LIMITS.patterns))return shapeErr(`${prefix}.scope.deletePaths`,'must be an array of path pattern strings');
  if(!integer(p.scope.maxFiles)||!integer(p.scope.maxTotalBytes))return shapeErr(`${prefix}.scope`,'maxFiles and maxTotalBytes must be safe integers');
  if(!exact(p.worker,['model','effort'])||typeof p.worker.model!=='string'||typeof p.worker.effort!=='string')
    return shapeErr(`${prefix}.worker`,'must have exact string keys model, effort');
  if(p.review!==null&&(!exact(p.review,['model','effort','objective'])||typeof p.review.model!=='string'||typeof p.review.effort!=='string'||(p.review.objective!==null&&typeof p.review.objective!=='string')))
    return shapeErr(`${prefix}.review`,'must be null or an object with exact keys model (string), effort (string), objective (string|null)');
  if(!strings(p.verification,DECISION_LIMITS.verification,64))return shapeErr(`${prefix}.verification`,'must be an array of command id strings');
  if(!exact(p.limits,['maxRepairs','maxReviews'])||!integer(p.limits.maxRepairs)||!integer(p.limits.maxReviews))
    return shapeErr(`${prefix}.limits`,'must have exact safe integer keys maxRepairs, maxReviews');
  if(typeof p.persistentWorker!=='boolean')return shapeErr(`${prefix}.persistentWorker`,'must be a boolean');
  if(typeof p.commandNetwork!=='boolean')return shapeErr(`${prefix}.commandNetwork`,'must be a boolean');
  if(typeof p.rationale!=='string')return shapeErr(`${prefix}.rationale`,'must be a string');

  const taskRef=identifier(p.key)?p.key:null;
  const effortId=(e:string)=>e==='n/a'||identifier(e);
  const idViolations:Violation[]=[];
  const badId=(field:string,val:string,allowed:string)=>idViolations.push({code:'DECISION_IDENTIFIER_INVALID',task:taskRef,detail:`${field}: invalid value ${safeOffendingValue(val)}; allowed: ${allowed}`});

  if(!identifier(p.key))badId(`${prefix}.key`,p.key,`pattern /${TASK_KEY.source}/ (ASCII lower-case letters, digits, "-" or "_", starting with a letter)`);
  p.dependsOn.forEach((d:string,i:number)=>{
    if(!identifier(d))badId(`${prefix}.dependsOn[${i}]`,d,`pattern /${DECISION_IDENTIFIER.source}/ (existing or proposed task key)`);
  });
  const allowedCmds=allowedCommandsFor(grant);
  p.verification.forEach((cid:string,i:number)=>{
    if(!identifier(cid))badId(`${prefix}.verification[${i}]`,cid,allowedCmds?`command ids [${allowedCmds}] (pattern /${DECISION_IDENTIFIER.source}/; use command id, not shell command)`:`pattern /${DECISION_IDENTIFIER.source}/ (grant command id)`);
  });
  const allowedWorker=allowedModelsFor(grant,'worker');
  if(!identifier(p.worker.model))badId(`${prefix}.worker.model`,p.worker.model,allowedWorker?`bare model ids [${allowedWorker}] (pattern /${DECISION_IDENTIFIER.source}/; do not prefix with provider/)`:`bare model id matching /${DECISION_IDENTIFIER.source}/ (do not prefix with provider/)`);
  if(!effortId(p.worker.effort))badId(`${prefix}.worker.effort`,p.worker.effort,`${allowedEffortsFor(grant,'worker')} (pattern /${DECISION_IDENTIFIER.source}/)`);
  if(p.review){
    const allowedReviewer=allowedModelsFor(grant,'reviewer');
    if(!identifier(p.review.model))badId(`${prefix}.review.model`,p.review.model,allowedReviewer?`bare model ids [${allowedReviewer}] (pattern /${DECISION_IDENTIFIER.source}/; do not prefix with provider/)`:`bare model id matching /${DECISION_IDENTIFIER.source}/ (do not prefix with provider/)`);
    if(!effortId(p.review.effort))badId(`${prefix}.review.effort`,p.review.effort,`${allowedEffortsFor(grant,'reviewer')} (pattern /${DECISION_IDENTIFIER.source}/)`);
  }
  p.scope.paths.forEach((s:string,i:number)=>{
    if(!pathText(s)){const prob=pathTextProblem(s)??'secret-like value';badId(`${prefix}.scope.paths[${i}]`,s,`valid NFC path text without bidi/control/invisible characters (${prob})`);}
  });
  p.scope.deletePaths.forEach((s:string,i:number)=>{
    if(!pathText(s)){const prob=pathTextProblem(s)??'secret-like value';badId(`${prefix}.scope.deletePaths[${i}]`,s,`valid NFC path text without bidi/control/invisible characters (${prob})`);}
  });
  if(idViolations.length)return {ok:false,code:'DECISION_IDENTIFIER_INVALID',violations:idViolations};

  const textViolations:Violation[]=[];
  const badText=(field:string,max:number,required:boolean)=>textViolations.push({code:'DECISION_TEXT_INVALID',task:taskRef,
    detail:`${field}: invalid text (${required?'must be non-empty, ':''}max ${max} chars, no control/bidi characters or secret-like tokens)`});
  if(!usable(p.objective,DECISION_LIMITS.objective))badText(`${prefix}.objective`,DECISION_LIMITS.objective,true);
  if(!usable(p.rationale,DECISION_LIMITS.rationale,false))badText(`${prefix}.rationale`,DECISION_LIMITS.rationale,false);
  if(p.review?.objective!=null&&!usable(p.review.objective,DECISION_LIMITS.objective))badText(`${prefix}.review.objective`,DECISION_LIMITS.objective,true);
  if(textViolations.length)return {ok:false,code:'DECISION_TEXT_INVALID',violations:textViolations};

  return {ok:true,proposal:structuredClone(p) as TaskProposal};
}

/** Strict reading of a CEO's final message. Anything that is not exactly one well-formed decision is no decision. */
export function parseCeoDecision(raw:string|null|undefined,grant?:NativeGrant):DecisionParse {
  if(typeof raw!=='string'||!raw.trim())
    return {ok:false,code:'DECISION_MISSING',violations:[{code:'DECISION_MISSING',task:null,detail:'root: empty or missing final JSON decision; reply with exactly one JSON object'}],rawSha256:null};
  const rawSha256=sha(raw);
  const fail=(code:DecisionParseCode,detail:string,violations?:Violation[]):DecisionParse=>({ok:false,code,violations:violations??[{code,task:null,detail}],rawSha256});
  if(Buffer.byteLength(raw)>DECISION_LIMITS.rawBytes)return fail('DECISION_TOO_LARGE',`root: decision exceeds maximum size of ${DECISION_LIMITS.rawBytes} bytes`);
  let v:unknown;try{v=JSON.parse(raw);}catch{return fail('DECISION_NOT_JSON','root: final message is not valid JSON; reply with exactly one JSON object and nothing else');}
  if(hasDuplicateKey(raw))return fail('DECISION_DUPLICATE_KEY','root: JSON contains duplicate object keys; every key must appear at most once');
  if(!exact(v,['kind','summary','tasks','followUp','escalation'])||typeof v.summary!=='string'||!Array.isArray(v.tasks)||v.tasks.length>DECISION_LIMITS.tasksPerDecision)
    return fail('DECISION_SHAPE',`root: must be an object with exact keys kind, summary (string), tasks (array of at most ${DECISION_LIMITS.tasksPerDecision}), followUp, escalation`);
  if(typeof v.kind!=='string'||!(DECISION_KINDS as readonly string[]).includes(v.kind))
    return fail('DECISION_KIND_INVALID',`kind: invalid value ${safeOffendingValue(v.kind)}; allowed: ${DECISION_KINDS.join(', ')}`);
  if(!usable(v.summary,DECISION_LIMITS.summary))
    return fail('DECISION_TEXT_INVALID',`summary: invalid text (must be non-empty, max ${DECISION_LIMITS.summary} chars, no control/bidi characters or secret-like tokens)`);
  const tasks:TaskProposal[]=[];
  for(let i=0;i<v.tasks.length;i++){
    const p=readProposal(v.tasks[i],`tasks[${i}]`,grant);
    if(!p.ok)return fail(p.code,'',p.violations);
    tasks.push(p.proposal);
  }
  let followUp:CeoDecision['followUp']=null;
  if(v.followUp!==null){
    if(!exact(v.followUp,['of','task'])||typeof v.followUp.of!=='string')
      return fail('DECISION_SHAPE','followUp: must be null or an object with exact keys of (string), task (object)');
    const p=readProposal(v.followUp.task,'followUp.task',grant);
    if(!p.ok)return fail(p.code,'',p.violations);
    if(!identifier(v.followUp.of))
      return fail('DECISION_IDENTIFIER_INVALID',`followUp.of: invalid value ${safeOffendingValue(v.followUp.of)}; allowed: pattern /${DECISION_IDENTIFIER.source}/ (existing finished task key)`);
    followUp={of:v.followUp.of,task:p.proposal};
  }
  let escalation:CeoDecision['escalation']=null;
  if(v.escalation!==null){
    if(!exact(v.escalation,['needs','question'])||!Array.isArray(v.escalation.needs)||!v.escalation.needs.length||v.escalation.needs.length>ESCALATION_NEEDS.length||
      v.escalation.needs.some((n:unknown)=>typeof n!=='string'||!(ESCALATION_NEEDS as readonly string[]).includes(n))||new Set(v.escalation.needs).size!==v.escalation.needs.length)
      return fail('DECISION_SHAPE',`escalation: must have exact keys needs (non-empty unique subset of [${ESCALATION_NEEDS.join(', ')}]) and question (string)`);
    if(!usable(v.escalation.question,DECISION_LIMITS.question))
      return fail('DECISION_TEXT_INVALID',`escalation.question: invalid text (must be non-empty, max ${DECISION_LIMITS.question} chars, no control/bidi characters or secret-like tokens)`);
    escalation={needs:[...v.escalation.needs],question:v.escalation.question};
  }
  const kind=v.kind as DecisionKind;
  // Each kind carries exactly its own payload; a decision that says two things says nothing.
  const consistent=kind==='plan'?tasks.length>0&&!followUp&&!escalation:kind==='follow_up'?!tasks.length&&!!followUp&&!escalation:
    kind==='escalate'?!tasks.length&&!followUp&&!!escalation:!tasks.length&&!followUp&&!escalation;
  if(!consistent)return fail('DECISION_INCONSISTENT',`kind=${kind}: inconsistent payload (plan requires non-empty tasks only; follow_up requires followUp only; escalate requires escalation only; complete requires empty tasks and null followUp/escalation)`);
  const decision:CeoDecision={kind,summary:v.summary,tasks,followUp,escalation};
  // The Host stores decisions and tasks through jsonSafe. A decision that redaction would change cannot be stored as it
  // was validated (a task bound to it would never verify), so it is no decision. The field rules above already refuse
  // every such value; this is the whole-object backstop.
  if(jsonSafe(decision)!==JSON.stringify(decision))return fail('DECISION_TEXT_INVALID','root: decision contains secret-like content that cannot be persisted verbatim');
  return {ok:true,rawSha256,decision};
}

/** What the grant ledger has already committed, as the Host reads it. */
export interface LedgerView {
  tasks:{key:string;status:'queued'|'running'|'waiting_quota'|'accepted'|'rejected'|'interrupted'|'blocked';paths:string[];deletePaths:string[];dependsOn:string[];
    followUpOf:string|null;sessionCap:number;sessionsSpent:number|null}[];
  /** Task sessions committed: reserved caps of unfinished tasks plus sessions actually spent by finished ones. */
  taskSessionsCommitted:number;
  ceoSessionsUsed:number;
}
export interface ValidatedTask extends TaskProposal {sessionCap:number;followUpOf:string|null;}
export interface Violation {code:string;task:string|null;detail:string;}
export type DecisionValidation={ok:true;kind:DecisionKind;tasks:ValidatedTask[]}|{ok:false;kind:DecisionKind;violations:Violation[]};
export const proposalSessionCap=(p:Pick<TaskProposal,'limits'>)=>1+p.limits.maxRepairs+p.limits.maxReviews;
const FINISHED=new Set(['accepted','rejected','interrupted','blocked']);

/**
 * Queued tasks that can never start: a dependency's lineage (the task and its follow-ups) has no accepted task and
 * nothing left to run, directly or through another stranded task. Completion closes them as blocked.
 */
export function strandedTasks(ledger:LedgerView):Set<string> {
  const lineage=(key:string)=>{const out=new Set([key]);let grew=true;
    while(grew){grew=false;for(const t of ledger.tasks)if(t.followUpOf&&out.has(t.followUpOf)&&!out.has(t.key)){out.add(t.key);grew=true;}}
    return ledger.tasks.filter(t=>out.has(t.key));};
  const stranded=new Set<string>();let changed=true;
  while(changed){changed=false;
    for(const t of ledger.tasks){
      if(t.status!=='queued'||stranded.has(t.key))continue;
      const failed=t.dependsOn.some(d=>{const l=lineage(d);return !l.some(x=>x.status==='accepted')&&!l.some(x=>(x.status==='queued'||x.status==='running'||x.status==='waiting_quota')&&!stranded.has(x.key));});
      if(failed){stranded.add(t.key);changed=true;}
    }}
  return stranded;
}

/**
 * The Host's check of a parsed decision against the grant and the ledger. Pure; collects every violation.
 * A decision's own fields never enter the authority: budgets, models, scope and capabilities come from the grant.
 */
export function validateCeoDecision(decision:CeoDecision,grant:NativeGrant,ledger:LedgerView):DecisionValidation {
  const violations:Violation[]=[],v=(code:string,task:string|null,detail:string)=>violations.push({code,task,detail});
  const existing=new Map(ledger.tasks.map(t=>[t.key,t]));
  const proposals:{p:TaskProposal;followUpOf:string|null}[]=decision.kind==='plan'?decision.tasks.map(p=>({p,followUpOf:null})):
    decision.kind==='follow_up'&&decision.followUp?[{p:decision.followUp.task,followUpOf:decision.followUp.of}]:[];
  const keys=new Set<string>();
  for(const {p,followUpOf} of proposals){
    const k=p.key;
    if(!TASK_KEY.test(k))v('DECISION_TASK_KEY_INVALID',k,`key=${safeOffendingValue(k)}; allowed pattern /${TASK_KEY.source}/`);
    if(keys.has(k)||existing.has(k))v('DECISION_TASK_DUPLICATE',k,'a task key names exactly one task, ever');keys.add(k);
    // Scope: a subset of the grant, never touching a protected path.
    for(const [list,allowed,label] of [[p.scope.paths,grant.scope.paths,'path'],[p.scope.deletePaths,grant.scope.deletePaths,'delete']] as const)
      for(const pattern of list){
        try{assertPattern(pattern);}catch{v('DECISION_PATTERN_INVALID',k,label);continue;}
        if(!allowed.some(g=>patternCovered(pattern,g)))v('DECISION_SCOPE_DENIED',k,label+' outside the grant');
        if(grant.scope.protectedPaths.some(x=>patternsOverlap(pattern,x)))v('DECISION_PROTECTED_PATH',k,label+' touches a protected path');
      }
    if(!p.scope.paths.length)v('DECISION_SCOPE_DENIED',k,'empty scope');
    if(p.scope.maxFiles<1||p.scope.maxFiles>grant.scope.maxFiles||p.scope.maxTotalBytes<1||p.scope.maxTotalBytes>grant.scope.maxTotalBytes)v('DECISION_LIMIT_EXCEEDED',k,'file or byte limit');
    // Models and efforts: exactly as granted for the role (supports family+effort and resolves legacy suffixed Antigravity IDs).
    const normalizeGrantedModel=(role:'worker'|'reviewer',target:{model:string;effort:CatalogEffort}):boolean=>{
      const provider=modelProvider(target.model);
      if(!provider)return false;
      if(grantedEfforts(grant,role,target.model).includes(target.effort)){
        return target.effort==='n/a'||(isEffort(target.effort)&&supportsEffort(provider,target.model,target.effort));
      }
      if(isAntigravityProvider(provider)){
        const derived=deriveAntigravityFamilyAndEffort(target.model,null);
        if(derived.effort!=='n/a'&&grantedEfforts(grant,role,derived.family).includes(derived.effort)&&supportsEffort(provider,derived.family,derived.effort)){
          target.model=derived.family;
          target.effort=derived.effort;
          return true;
        }
      }
      return false;
    };
    if(!normalizeGrantedModel('worker',p.worker))
      v('DECISION_MODEL_DENIED',k,`worker: model=${safeOffendingValue(p.worker.model)} effort=${safeOffendingValue(p.worker.effort)}; allowed models: [${allowedModelsFor(grant,'worker')??''}]`);
    if(p.review&&!normalizeGrantedModel('reviewer',p.review))
      v('DECISION_MODEL_DENIED',k,`reviewer: model=${safeOffendingValue(p.review.model)} effort=${safeOffendingValue(p.review.effort)}; allowed models: [${allowedModelsFor(grant,'reviewer')??''}]`);
    if(grant.review.required&&!p.review)v('DECISION_REVIEW_REQUIRED',k,'the grant requires an independent review');
    // Verification: grant commands only, and every required one.
    const ids=new Set(grant.commands.map(c=>c.id));
    if(!p.verification.length||new Set(p.verification).size!==p.verification.length||p.verification.some(id=>!ids.has(id)))
      v('DECISION_COMMAND_DENIED',k,`verification=${safeOffendingValue(p.verification)}; allowed command ids: [${grant.commands.map(c=>c.id).join(', ')}]`);
    for(const id of grant.requiredCommands)if(!p.verification.includes(id))v('DECISION_VERIFICATION_REQUIRED',k,id);
    if(grant.commands.some(c=>c.argv[0]==='{npm}')&&p.verification.join(',')!==grant.requiredCommands.join(','))
      v('DECISION_VERIFICATION_REQUIRED',k,grant.requiredCommands.join(','));
    // Repairs and reviews: bounded by the grant; the shape rules of the reviewed pipeline.
    const l=p.limits;
    if(l.maxRepairs<0||l.maxRepairs>grant.limits.maxRepairsPerTask)v('DECISION_REPAIR_LIMIT',k,'maxRepairs');
    if(p.review?l.maxReviews<1||l.maxReviews>l.maxRepairs+1:l.maxReviews!==0)v('DECISION_REVIEW_LIMIT',k,'maxReviews');
    if(p.persistentWorker!==(l.maxRepairs>0))v('DECISION_INCONSISTENT',k,'persistentWorker must equal maxRepairs > 0');
    if((p.persistentWorker||l.maxRepairs>0)&&!grant.capabilities.persistentWorkerSessions)v('DECISION_PERSISTENT_DENIED',k,'persistent Worker sessions are not in the grant');
    if(p.commandNetwork)v('CAPABILITY_NOT_IMPLEMENTED',k,'command network');
    // Follow-ups: only for a finished, unaccepted task, within its scope, bounded per task.
    if(followUpOf!==null){
      const target=existing.get(followUpOf);
      if(!target)v('DECISION_FOLLOW_UP_DENIED',k,'unknown task');
      else{
        if(!FINISHED.has(target.status)||target.status==='accepted')v('DECISION_FOLLOW_UP_DENIED',k,'target is not a finished, unaccepted task');
        let root=target,depth=0;while(root.followUpOf&&existing.get(root.followUpOf)&&depth<10){root=existing.get(root.followUpOf)!;depth++;}
        const chain=ledger.tasks.filter(t=>{let x:typeof t|undefined=t;while(x){if(x.key===root.key)return true;x=x.followUpOf?existing.get(x.followUpOf):undefined;}return false;}).length-1;
        if(chain>=grant.limits.maxFollowUpsPerTask)v('DECISION_FOLLOW_UP_LIMIT',k,'follow-ups for this task are exhausted');
        if(!p.scope.paths.every(x=>root.paths.some(r=>patternCovered(x,r)))||!p.scope.deletePaths.every(x=>root.deletePaths.some(r=>patternCovered(x,r))))
          v('DECISION_SCOPE_DENIED',k,'a follow-up cannot widen the original task scope');
      }
    }
  }
  // Dependencies: known keys, no cycles; ownership: no two tasks may write overlapping paths (deliveries are independent patches).
  const graph=new Map<string,string[]>([...ledger.tasks.map(t=>[t.key,t.dependsOn] as [string,string[]]),...proposals.map(({p})=>[p.key,p.dependsOn] as [string,string[]])]);
  for(const {p} of proposals){
    if(new Set(p.dependsOn).size!==p.dependsOn.length||p.dependsOn.some(d=>d===p.key||!graph.has(d)))v('DECISION_DEPENDENCY_INVALID',p.key,'unknown or repeated dependency');
    const seen=new Set<string>(),stack=[...p.dependsOn];
    while(stack.length){const d=stack.pop()!;if(d===p.key){v('DECISION_DEPENDENCY_INVALID',p.key,'cycle');break;}if(seen.has(d))continue;seen.add(d);stack.push(...(graph.get(d)??[]));}
  }
  const owners=[...ledger.tasks.map(t=>({key:t.key,followUpOf:t.followUpOf,patterns:[...t.paths,...t.deletePaths]})),
    ...proposals.map(({p,followUpOf})=>({key:p.key,followUpOf,patterns:[...p.scope.paths,...p.scope.deletePaths],fresh:true}))];
  const lineage=(key:string|null)=>{const out=new Set<string>();let x=key;while(x&&!out.has(x)){out.add(x);x=existing.get(x)?.followUpOf??owners.find(o=>o.key===x)?.followUpOf??null;}return out;};
  for(const {p,followUpOf} of proposals){
    const mine=[...p.scope.paths,...p.scope.deletePaths],related=lineage(followUpOf);
    for(const o of owners)if(o.key!==p.key&&!related.has(o.key)&&o.patterns.some(a=>mine.some(b=>patternsOverlap(a,b))))
      v('DECISION_SCOPE_OVERLAP',p.key,'overlaps the scope of task '+o.key);
  }
  // Budgets: tasks, task sessions (every planned session reserved up front, never refunded while unfinished).
  const planned=proposals.reduce((n,{p})=>n+proposalSessionCap(p),0);
  if(ledger.tasks.length+proposals.length>grant.limits.maxTasks)v('DECISION_BUDGET_EXCEEDED',null,'task count');
  if(ledger.taskSessionsCommitted+planned>grant.limits.maxTaskSessions)v('DECISION_BUDGET_EXCEEDED',null,'task sessions');
  if(decision.kind==='complete'){
    const stranded=strandedTasks(ledger),open=ledger.tasks.filter(t=>!FINISHED.has(t.status)&&!stranded.has(t.key)).map(t=>t.key);
    if(!ledger.tasks.length||open.length)v('DECISION_COMPLETE_DENIED',null,open.length?'unfinished tasks: '+open.join(', '):'nothing was done');
  }
  if(violations.length)return {ok:false,kind:decision.kind,violations};
  return {ok:true,kind:decision.kind,tasks:proposals.map(({p,followUpOf})=>({...structuredClone(p),sessionCap:proposalSessionCap(p),followUpOf}))};
}
