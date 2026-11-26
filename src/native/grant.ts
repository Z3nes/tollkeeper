// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
/**
 * N5.2: the user's grant for native execution. It is written once by the user (Host ingress), stored immutably, and every
 * actionable CEO decision is validated against it. Nothing a model returns can create, widen or replace a grant.
 *
 * Capabilities that have no enforceable runtime are refused at admission (fail closed, CAPABILITY_NOT_IMPLEMENTED), not
 * stored as permissions to be honoured later: command network, CEO web research, paid API, Git commit and push,
 * publishing, deployment, applying deliveries to the original repository, and more than one concurrent session.
 */
import path from 'node:path';
import {SafeError,assertNoSecrets} from '../security.ts';
import {BIDI_CONTROL,assertPattern,assertProtectedPattern,foldCase,textProblem} from './path-policy.ts';
import {assertEffort,modelProvider} from '../routing.ts';
import {globMatch} from '../repository/inspection.ts';
import type {CatalogEffort} from '../config.ts';

export const GRANT_ROLES=['ceo','worker','reviewer'] as const;
export type GrantRole=typeof GRANT_ROLES[number];
/** Capabilities a grant may name. Only persistentWorkerSessions has a runtime today. */
export const GRANT_CAPABILITIES=['persistentWorkerSessions','ceoResearch','commandNetwork','paidApi','gitCommit','gitPush','publish','deploy','applyToRepository'] as const;
export type GrantCapability=typeof GRANT_CAPABILITIES[number];
export const UNSUPPORTED_CAPABILITIES:readonly GrantCapability[]=['ceoResearch','commandNetwork','paidApi','gitCommit','gitPush','publish','deploy','applyToRepository'];
export interface GrantCommand {id:string;argv:string[];expectExit:number;timeoutMs:number;}
export interface NativeGrant {
  version:1;kind:'native-grant';goal:string;
  /** The original repository. Absolute. Only ever read by the Host; never mounted into a session. */
  repository:{source:string};
  scope:{paths:string[];deletePaths:string[];protectedPaths:string[];maxFiles:number;maxTotalBytes:number};
  /** Host verification commands a decision may require, by id. */
  commands:GrantCommand[];
  /** Commands every task must be verified with. */
  requiredCommands:string[];
  /** Granted models and efforts per role (Codex and/or Claude). */
  models:{role:GrantRole;model:string;efforts:CatalogEffort[]}[];
  /** Additional model and effort pairs the Host may use after a probation failure. */
  fallbackModels?:NativeGrant['models'];
  limits:{maxTasks:number;maxTaskSessions:number;maxCeoSessions:number;maxRepairsPerTask:number;maxFollowUpsPerTask:number;
    maxConcurrentSessions:number;sessionTimeoutMs:number;ceoTimeoutMs:number};
  review:{required:boolean};
  /** Remaining quota every window must keep. Can only tighten the configured reserve. */
  quota:{minRemainingPercent:number};
  capabilities:Record<GrantCapability,boolean>;
}
const exact=(v:unknown,keys:readonly string[]):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v)&&
  Object.keys(v).length===keys.length&&keys.every(k=>Object.hasOwn(v as object,k));
const int=(v:unknown,min:number,max:number)=>Number.isInteger(v)&&(v as number)>=min&&(v as number)<=max;
const text=(v:unknown,max:number):v is string=>typeof v==='string'&&v.trim().length>0&&v.length<=max;
const invalid=(why:string)=>new SafeError('GRANT_INVALID',t("errors.GRANT_INVALID.2")+why);
export const COMMAND_ID=/^[a-z][a-z0-9_-]{0,40}$/;
/** Model ids are ASCII words (the decision parser applies the same grammar to the models a CEO names). */
export const MODEL_ID=/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// ---------------------------------------------------------------- Path policy (shared with decisions and Host change classification)
export {BIDI_CONTROL,assertPattern,foldCase,pathTextProblem,textProblem} from './path-policy.ts';
const wildcard=(p:string)=>/[*?]/.test(p);
/** The literal part of a pattern before its first wildcard, lower-cased (paths compare case-insensitively on Windows). */
export const literalPrefix=(p:string)=>{const i=p.search(/[*?]/);return foldCase(i<0?p:p.slice(0,i));};
/**
 * Whether every path `inner` can match is matched by `outer`. Decided conservatively: an exact pattern, a literal path
 * the outer pattern matches, or a pattern whose literal prefix lies under a `prefix/**` outer pattern (or under `**`).
 * Anything that cannot be shown to be a subset is treated as not covered.
 */
export function patternCovered(inner:string,outer:string):boolean {
  if(foldCase(inner)===foldCase(outer))return true;
  if(!wildcard(inner))return globMatch(outer,inner);
  if(outer==='**')return true;
  if(outer.endsWith('/**')&&!wildcard(outer.slice(0,-3)))return literalPrefix(inner).startsWith(foldCase(outer.slice(0,-2)));
  return false;
}
/** Whether two patterns could match a common path. Conservative: anything not shown disjoint overlaps. */
export function patternsOverlap(a:string,b:string):boolean {
  if(!wildcard(a)&&!wildcard(b))return foldCase(a)===foldCase(b);
  if(!wildcard(a))return globMatch(b,a);
  if(!wildcard(b))return globMatch(a,b);
  const pa=literalPrefix(a),pb=literalPrefix(b);
  return pa.startsWith(pb)||pb.startsWith(pa);
}

export function validateNativeGrant(value:unknown):NativeGrant {
  const g=value as NativeGrant;
  const keys=['version','kind','goal','repository','scope','commands','requiredCommands','models','limits','review','quota','capabilities'];
  if(g&&Object.hasOwn(g,'fallbackModels'))keys.push('fallbackModels');
  if(!exact(g,keys)||g.version!==1||g.kind!=='native-grant')throw invalid('alanlar');
  if(!text(g.goal,12000)||BIDI_CONTROL.test(g.goal))throw invalid(t("grant.1"));
  if(!exact(g.repository,['source'])||typeof g.repository.source!=='string'||!path.win32.isAbsolute(g.repository.source)||!/^[A-Za-z]:[\\/]/.test(g.repository.source)||/["\x00-\x1f]/.test(g.repository.source)||
    textProblem(g.repository.source)!==null)throw invalid('depo');
  const s=g.scope;
  if(!exact(s,['paths','deletePaths','protectedPaths','maxFiles','maxTotalBytes'])||!Array.isArray(s.paths)||!s.paths.length||!Array.isArray(s.deletePaths)||!Array.isArray(s.protectedPaths)||
    s.paths.length+s.deletePaths.length+s.protectedPaths.length>200||!int(s.maxFiles,1,10000)||!int(s.maxTotalBytes,1,256*1024*1024))throw invalid('kapsam');
  for(const p of [...s.paths,...s.deletePaths])assertPattern(p);
  for(const p of s.protectedPaths)assertProtectedPattern(p);
  if(!Array.isArray(g.commands)||!g.commands.length||g.commands.length>20)throw invalid('komutlar');
  const ids=new Set<string>();
  for(const c of g.commands){
    if(!exact(c,['id','argv','expectExit','timeoutMs'])||typeof c.id!=='string'||!COMMAND_ID.test(c.id)||ids.has(c.id)||!Array.isArray(c.argv)||!c.argv.length||c.argv.length>40||
      !['{node}','{git}','{cmd}','{npm}'].includes(c.argv[0])||c.argv.some(a=>typeof a!=='string'||a.length>400||/[\x00-\x1f]/.test(a)||textProblem(a)!==null)||!int(c.expectExit,0,255)||!int(c.timeoutMs,1000,3600000))throw invalid('komut');
    ids.add(c.id);
  }
  if(!Array.isArray(g.requiredCommands)||!g.requiredCommands.length||g.requiredCommands.some(id=>!ids.has(id))||new Set(g.requiredCommands).size!==g.requiredCommands.length)throw invalid('zorunlu komutlar');
  if(!Array.isArray(g.models)||!g.models.length||g.models.length>64)throw invalid('modeller');
  if(Object.hasOwn(g,'fallbackModels')&&(!Array.isArray(g.fallbackModels)||g.fallbackModels.length>8))throw invalid('yedek modeller');
  for(const m of [...g.models,...g.fallbackModels??[]]){
    if(!exact(m,['role','model','efforts'])||!(GRANT_ROLES as readonly string[]).includes(m.role)||typeof m.model!=='string'||!MODEL_ID.test(m.model)||!Array.isArray(m.efforts)||!m.efforts.length||new Set(m.efforts).size!==m.efforts.length)throw invalid('model');
    const provider=modelProvider(m.model);
    if(!provider)throw new SafeError('MODEL_UNSUPPORTED',t("errors.MODEL_UNSUPPORTED"));
    for(const e of m.efforts){if(e!=='n/a')assertEffort(provider,m.model,e);}
  }
  for(const role of ['ceo','worker'] as const)if(!g.models.some(m=>m.role===role))throw invalid(role+' modeli yok');
  if(g.review?.required&&!g.models.some(m=>m.role==='reviewer'))throw invalid('inceleme zorunlu ama Reviewer modeli yok');
  const l=g.limits;
  if(!exact(l,['maxTasks','maxTaskSessions','maxCeoSessions','maxRepairsPerTask','maxFollowUpsPerTask','maxConcurrentSessions','sessionTimeoutMs','ceoTimeoutMs'])||
    !int(l.maxTasks,1,32)||!int(l.maxTaskSessions,1,100)||!int(l.maxCeoSessions,1,20)||!int(l.maxRepairsPerTask,0,3)||!int(l.maxFollowUpsPerTask,0,2)||
    !int(l.maxConcurrentSessions,1,16)||!int(l.sessionTimeoutMs,5000,4*3600000)||!int(l.ceoTimeoutMs,5000,2*3600000))throw invalid(t("grant.2"));
  if(!exact(g.review,['required'])||typeof g.review.required!=='boolean')throw invalid('inceleme');
  if(!exact(g.quota,['minRemainingPercent'])||!int(g.quota.minRemainingPercent,0,90))throw invalid('kota');
  if(!exact(g.capabilities,GRANT_CAPABILITIES)||GRANT_CAPABILITIES.some(k=>typeof g.capabilities[k]!=='boolean'))throw invalid('yetenekler');
  assertNoSecrets(JSON.stringify(g));
  // Fail closed: a permission with no enforceable runtime is not accepted now to be honoured later.
  const unsupported=UNSUPPORTED_CAPABILITIES.filter(k=>g.capabilities[k]);
  if(unsupported.length)throw new SafeError('CAPABILITY_NOT_IMPLEMENTED',t("errors.CAPABILITY_NOT_IMPLEMENTED.5")+unsupported.join(', '));
  if(l.maxConcurrentSessions!==1)throw new SafeError('CAPABILITY_NOT_IMPLEMENTED',t("errors.CAPABILITY_NOT_IMPLEMENTED.6"));
  return structuredClone(g);
}
/** The efforts a grant allows for a role and model, or an empty list. */
export const grantedEfforts=(g:NativeGrant,role:GrantRole,model:string)=>g.models.filter(m=>m.role===role&&m.model===model).flatMap(m=>m.efforts);
export const grantedRuntimeEfforts=(g:NativeGrant,role:GrantRole,model:string)=>[
  ...grantedEfforts(g,role,model),
  ...g.fallbackModels?.filter(m=>m.role===role&&m.model===model).flatMap(m=>m.efforts)??[],
];
/** The configured reserve, raised to the grant's when the grant is stricter; never lowered. */
export const grantReserve=(g:NativeGrant,configured:number)=>Math.max(configured,g.quota.minRemainingPercent);
