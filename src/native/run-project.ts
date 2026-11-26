// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {PROJECT,defaults} from '../config.ts';
import type {CatalogEffort,ModelCatalogEntry} from '../config.ts';
import {SafeError,inside} from '../security.ts';
import type {NativeProvider,QuotaSnapshot} from '../types.ts';
import {isAntigravityProvider} from '../types.ts';
import {isSnapshotReusable} from '../quota.ts';
import {writeImageStandIns} from './image-stand-in.ts';
import {assertAgentVisible,isAgentExcluded} from './agent-exclude.ts';
import {modelProvider,supportedEfforts,supportsEffort} from '../routing.ts';
import {nativeQuota,quotaRefusal} from './consumption.ts';
import type {NativeConsumptionSample} from './consumption.ts';
import type {SimulateCeoUnavailableMode} from './finisher.ts';
import {parseDurationMs,parseSimulateQuota} from './quota-policy.ts';
import {validateHHMM} from './overnight-scheduler.ts';
import {validateNativeGrant} from './grant.ts';
import type {NativeGrant} from './grant.ts';
import {VERSIONED_PROVIDERS} from '../providers/versions.ts';
import type {VersionedProvider} from '../providers/versions.ts';
import {splitModelEffortForDisplay} from './model-catalog.ts';
import type {RoleModelSelection} from './model-catalog.ts';
import {buildManifest,removeTree} from './manifest.ts';
import type {ManifestPolicy} from './manifest.ts';
import type {QuotaSimulation} from './quota-policy.ts';
import {UE5_BUILD_TIMEOUT_MS,UE5_PROTECTED_PATHS,ue5BuildCommand,ue5CopyPolicy,ue5GeneratedPath,ue5VerificationArgv} from './ue5.ts';
import type {ProjectProfile,Ue5Project} from './ue5.ts';

export const RUN_MODEL='gpt-6.1-sol',RUN_EFFORT='low';
const MAX_FILES=20_000,MAX_BYTES=1_000_000_000;
const GENERATED=new Set(['dist','build','.astro','.next','.vercel','.netlify','coverage','runs']);
const DEPENDENCY_CACHES=new Set(['.astro','.vite','.vite-temp']);
const SECRET_NAME=/^(?:\.env|id_rsa|credentials)|\.(?:pem|key)$|^(?:\.npmrc|\.yarnrc(?:\.yml)?)$/i;
const DEFAULT_NPM_TEST=/^\s*echo\s+(?:"Error: no test specified"|'Error: no test specified'|Error: no test specified)\s*&&\s*exit\s+1\s*$/i;
// cmd.exe does not parse the escaped quotes used to pass argv to ordinary Windows executables.
// Receive the user command via Node argv and give cmd.exe the verbatim, outer-quoted command it expects.
const WINDOWS_COMMAND_RUNNER=[
  'const {spawnSync} = require("node:child_process");',
  'const command = process.argv[1];',
  'const result = spawnSync(process.env.COMSPEC, ["/d", "/s", "/c", \'"\' + command + \'"\'],',
  '{stdio: "inherit", windowsVerbatimArguments: true});',
  'process.exitCode = result.status ?? 1;',
].join(' ');

export const ROLE_PROVIDER_CHOICES=['codex','claude','antigravity-claude','antigravity-gemini','auto'] as const;
export type RoleProviderChoice=NativeProvider|'auto';
export interface RoleProviderSelection {ceo:RoleProviderChoice;worker:RoleProviderChoice;reviewer:RoleProviderChoice;}
export interface ProviderFallback {role:'ceo'|'worker'|'reviewer';requested:RoleProviderChoice;actual:NativeProvider;code:string;reason:string;}

export interface RunOptions {
  project:string;goal:string;verify?:string;protect:string[];live:boolean;
  profile?:ProjectProfile;
  ue5HostBuild?:boolean;
  fixBaseline?:boolean;baselineOnly?:boolean;
  ceo?:RoleProviderChoice;worker?:RoleProviderChoice;reviewer?:RoleProviderChoice;
  roleModels?:RoleModelSelection;
  simulateQuota?:Record<string,number>;
  simulateAfterMs?:number;
  simulateFrom?:string;
  simulateForMs?:number;
  simulateUntil?:string;
  simulateCeoUnavailable?:SimulateCeoUnavailableMode;
  reservesOverride?:Record<string,number>;
  resumeRunDir?:string;
  resumeReference?:string;
  /** Internal: supervised live smoke promotion for an offline-qualified Codex binary. */
  codexSmokePromotion?:boolean;
}
export type QueueCommandArgs=
  |{kind:'queue';action:'add';project:string;goal:string;verify?:string;protect:string[];ceo?:RoleProviderChoice;worker?:RoleProviderChoice;reviewer?:RoleProviderChoice;roleModels?:RoleModelSelection;fixBaseline?:boolean;priority:number;live:boolean}
  |{kind:'queue';action:'list'}
  |{kind:'queue';action:'remove';id:string}
  |{kind:'queue';action:'repair';id:string}
  |{kind:'queue';action:'clear'};

export type OvernightCommandArgs=
  |{kind:'overnight';action:'run';until?:string;maxItems?:number;maxHours?:number;allowReorder:boolean;simulateQuota?:Record<string,number>;simulateAfterMs?:number;simulateForMs?:number}
  |{kind:'overnight';action:'report';target:string}
  |{kind:'overnight';action:'install';at?:string;until?:string;maxItems?:number;maxHours?:number;atLogon?:boolean;repair?:boolean}
  |{kind:'overnight';action:'uninstall'}
  |{kind:'overnight';action:'status'};

export type DepsCommandArgs=
  |{kind:'deps';action:'clear';project?:string};

export type ModelsCommandArgs=
  |{kind:'models';action:'list'}
  |{kind:'models';action:'enable';provider:string;model:string}
  |{kind:'models';action:'disable';provider:string;model:string}
  |{kind:'models';action:'add';provider:string;model:string;efforts?:string[]};

export type UpdatesCommandArgs=
  |{kind:'updates';action:'check'}
  |{kind:'updates';action:'status'}
  |{kind:'updates';action:'apply';provider:VersionedProvider}
  |{kind:'updates';action:'verify';provider:VersionedProvider}
  |{kind:'updates';action:'smoke';provider:VersionedProvider}
  |{kind:'updates';action:'repair';provider:VersionedProvider};

export type Ue5CommandArgs=
  |{kind:'ue5';action:'diagnose';project:string};

export type NativeRunArgs=
  |{kind:'help'}
  |{kind:'init';force:boolean}
  |{kind:'doctor'}
  |{kind:'quota'}
  |{kind:'demo';live:boolean}
  |{kind:'apply';runId:string;yes:boolean}
  |({kind:'run'}&RunOptions)
  |QueueCommandArgs
  |OvernightCommandArgs
  |DepsCommandArgs
  |ModelsCommandArgs
  |UpdatesCommandArgs
  |Ue5CommandArgs;
const usage=(message:string)=>new SafeError('USAGE',message+' Use `npm start -- --help` for usage.');

export const DEFAULT_ROLE_PROVIDERS:RoleProviderSelection={ceo:'auto',worker:'auto',reviewer:'auto'};

export function effectiveRoleSelection(options?:Pick<RunOptions,'ceo'|'worker'|'reviewer'|'roleModels'>):RoleProviderSelection {
  const choice=(role:keyof RoleProviderSelection):RoleProviderChoice=>{
    const provider=options?.[role]??DEFAULT_ROLE_PROVIDERS[role];
    const model=options?.roleModels?.[role]?.model;
    return provider==='auto'&&model?modelProvider(model)??provider:provider;
  };
  return {ceo:choice('ceo'),worker:choice('worker'),reviewer:choice('reviewer')};
}

function stripGlobalLangArgs(rawArgs:string[]):string[] {
  const out:string[]=[];
  for(let i=0;i<rawArgs.length;i++){
    if(rawArgs[i]==='--lang'){i++;continue;}
    if(rawArgs[i].startsWith('--lang='))continue;
    out.push(rawArgs[i]);
  }
  return out;
}

export function parseNativeRunArgs(rawArgs:string[]):NativeRunArgs {
  const args=stripGlobalLangArgs(rawArgs);
  if(!args.length||args.length===1&&['help','--help','-h'].includes(args[0])||
    args.length===2&&['init','doctor','run','queue','overnight','deps','models','updates','ue5'].includes(args[0])&&['--help','-h'].includes(args[1]))return {kind:'help'};
  if(args[0]==='init'){
    if(args.length===1)return {kind:'init',force:false};
    if(args.length===2&&args[1]==='--force')return {kind:'init',force:true};
    throw usage('init accepts only optional --force.');
  }
  if(args[0]==='doctor'){
    if(args.length===1)return {kind:'doctor'};
    throw usage('doctor takes no extra arguments.');
  }
  if(args[0]==='deps'){
    if(args[1]!=='clear')throw usage(t("runProject.1"));
    if(args.length===2)return {kind:'deps',action:'clear'};
    if(args.length===4&&args[2]==='--project'&&args[3]?.trim()&&!args[3].startsWith('-')){
      return {kind:'deps',action:'clear',project:args[3].trim()};
    }
    throw usage(t("runProject.2"));
  }
  if(args[0]==='ue5'){
    if(args[1]!=='diagnose')throw usage(t("runProject.3"));
    if(args.length!==4||args[2]!=='--project'||!args[3]?.trim()||args[3].startsWith('-'))
      throw usage(t("runProject.4"));
    return {kind:'ue5',action:'diagnose',project:args[3].trim()};
  }
  if(args[0]==='quota'){
    if(args.length!==1)throw usage(t("runProject.5"));
    return {kind:'quota'};
  }
  if(args[0]==='models'){
    const sub=args[1];
    if(!sub||sub==='list'){
      if(args.length>2)throw usage(t("runProject.6"));
      return {kind:'models',action:'list'};
    }
    if(sub==='enable'||sub==='disable'){
      if(args.length!==4||!args[2]?.trim()||!args[3]?.trim()||args[2].startsWith('-')||args[3].startsWith('-'))
        throw usage(t("runProject.7", { p0: sub }));
      return {kind:'models',action:sub,provider:args[2].trim(),model:args[3].trim()};
    }
    if(sub==='add'){
      const provider=args[2]?.trim(),model=args[3]?.trim();
      if(!provider||!model||provider.startsWith('-')||model.startsWith('-'))
        throw usage(t("runProject.8"));
      let efforts:string[]|undefined;
      for(let i=4;i<args.length;i++){
        if(args[i]==='--efforts'&&efforts===undefined){
          const raw=args[++i];
          if(!raw?.trim()||raw.startsWith('-'))throw usage(t("runProject.9"));
          efforts=raw.split(',').map(s=>s.trim()).filter(Boolean);
          if(!efforts.length)throw usage(t("runProject.10"));
        }else{
          throw usage(t("runProject.11")+args[i]);
        }
      }
      return {kind:'models',action:'add',provider,model,...(efforts?{efforts}:{})};
    }
    throw usage(t("runProject.12"));
  }
  if(args[0]==='updates'){
    const sub=args[1];
    if(sub==='check'||sub==='status'){
      if(args.length!==2)throw usage(t("runProject.13", { p0: sub }));
      return {kind:'updates',action:sub};
    }
    if(sub==='apply'||sub==='verify'||sub==='smoke'||sub==='repair'){
      const p=args[2]?.trim();
      if(args.length!==3||!p||!(VERSIONED_PROVIDERS as readonly string[]).includes(p))
        throw usage(t("runProject.14", { p0: sub }));
      return {kind:'updates',action:sub,provider:p as VersionedProvider};
    }
    throw usage(t("runProject.15"));
  }
  if(args[0]==='demo'&&(args.length===1||args.length===2&&args[1]==='--live'))return {kind:'demo',live:args.length===2};
  if(args[0]==='apply'&&args[1]&&!args[1].startsWith('-')&&(args.length===2||args.length===3&&args[2]==='--yes'))
    return {kind:'apply',runId:args[1],yes:args.length===3};

  if(args[0]==='queue'){
    const sub=args[1];
    if(sub==='list'){
      if(args.length!==2)throw usage(t("runProject.16"));
      return {kind:'queue',action:'list'};
    }
    if(sub==='clear'){
      if(args.length!==2)throw usage(t("runProject.17"));
      return {kind:'queue',action:'clear'};
    }
    if(sub==='remove'||sub==='repair'){
      if(args.length!==3||!args[2]?.trim()||args[2].startsWith('-'))throw usage(t("runProject.18", { p0: sub }));
      return {kind:'queue',action:sub,id:args[2].trim()};
    }
    if(sub==='add'){
      const valueFlags=['--project','--goal','--verify','--protect','--ceo','--worker','--reviewer','--ceo-model','--ceo-effort','--worker-model','--worker-effort','--reviewer-model','--reviewer-effort','--priority'];
      const boolFlags=['--live','--fix-baseline'];
      const values=new Map<string,string>(),protect:string[]=[];
      let fixBaseline=false;
      for(let index=2;index<args.length;index++){
        const flag=args[index];
        if(flag==='--live')continue; // overnight queue items always run live
        if(flag==='--fix-baseline'&&!fixBaseline){fixBaseline=true;continue;}
        if(!valueFlags.includes(flag)||(flag!=='--protect'&&values.has(flag)))
          throw usage(t("runProject.19")+flag);
        const value=args[++index];
        if(!value?.trim()||[...valueFlags,...boolFlags].includes(value))throw usage(flag+t("runProject.20"));
        if(flag==='--protect')protect.push(value);
        else values.set(flag,value);
      }
      const project=values.get('--project'),goal=values.get('--goal');
      if(!project||!goal)throw usage(t("runProject.21"));
      const {ceo:ceoRaw,worker:workerRaw,reviewer:reviewerRaw}=extractInlineRoleModels(values);
      if(ceoRaw!==undefined&&!(ROLE_PROVIDER_CHOICES as readonly string[]).includes(ceoRaw))throw usage(t("runProject.22"));
      if(workerRaw!==undefined&&!(ROLE_PROVIDER_CHOICES as readonly string[]).includes(workerRaw))throw usage(t("runProject.23"));
      if(reviewerRaw!==undefined&&!(ROLE_PROVIDER_CHOICES as readonly string[]).includes(reviewerRaw))throw usage(t("runProject.24"));
      const roleModels=extractRoleModels(values);
      const prioRaw=values.get('--priority');
      let priority=0;
      if(prioRaw!==undefined){
        if(!/^-?\d+$/.test(prioRaw.trim()))throw usage(t("runProject.25"));
        priority=Number(prioRaw.trim());
        if(!Number.isInteger(priority)||priority<-1000||priority>1000)throw usage(t("runProject.26"));
      }
      return {
        kind:'queue',action:'add',project,goal,verify:values.get('--verify'),protect,priority,live:true,
        ...(fixBaseline?{fixBaseline}:{}),
        ...(ceoRaw?{ceo:ceoRaw as RoleProviderChoice}:{}),
        ...(workerRaw?{worker:workerRaw as RoleProviderChoice}:{}),
        ...(reviewerRaw?{reviewer:reviewerRaw as RoleProviderChoice}:{}),
        ...(roleModels?{roleModels}:{}),
      };
    }
    throw usage(t("runProject.27"));
  }

  if(args[0]==='overnight'){
    const sub=args[1];
    if(sub==='report'){
      if(args.length>3)throw usage(t("runProject.28"));
      const target=args[2]??'latest';
      if(target!=='latest'&&!/^\d{4}-\d{2}-\d{2}$/.test(target))throw usage(t("runProject.29"));
      return {kind:'overnight',action:'report',target};
    }
    if(sub==='uninstall'){
      if(args.length!==2)throw usage(t("runProject.30"));
      return {kind:'overnight',action:'uninstall'};
    }
    if(sub==='status'){
      if(args.length!==2)throw usage(t("runProject.31"));
      return {kind:'overnight',action:'status'};
    }
    if(sub==='install'){
      const valueFlags=['--at','--until','--max-items','--max-hours'];
      const boolFlags=['--at-logon','--repair'];
      const values=new Map<string,string>();
      let atLogon=false,repair=false;
      for(let index=2;index<args.length;index++){
        const flag=args[index];
        if(flag==='--at-logon'&&!atLogon){atLogon=true;continue;}
        if(flag==='--repair'&&!repair){repair=true;continue;}
        if(!valueFlags.includes(flag)||values.has(flag))throw usage(t("runProject.32")+flag);
        const value=args[++index];
        if(!value?.trim()||[...valueFlags,...boolFlags].includes(value))throw usage(flag+t("runProject.20"));
        values.set(flag,value);
      }
      const atRaw=values.get('--at');
      if(!atRaw&&!repair)throw usage(t("runProject.33"));
      const at=atRaw?validateHHMM(atRaw,'--at'):undefined;
      const untilRaw=values.get('--until');
      const until=untilRaw?validateHHMM(untilRaw,'--until'):undefined;
      const maxItemsRaw=values.get('--max-items');
      let maxItems:number|undefined;
      if(maxItemsRaw!==undefined){
        if(!/^\d+$/.test(maxItemsRaw.trim()))throw usage(t("runProject.34"));
        maxItems=Number(maxItemsRaw.trim());
        if(!Number.isInteger(maxItems)||maxItems<1||maxItems>1000)throw usage(t("runProject.35"));
      }
      const maxHoursRaw=values.get('--max-hours');
      let maxHours:number|undefined;
      if(maxHoursRaw!==undefined){
        maxHours=Number(maxHoursRaw.trim());
        if(!Number.isFinite(maxHours)||maxHours<=0||maxHours>168)throw usage(t("runProject.36"));
      }
      return {
        kind:'overnight',action:'install',
        ...(at?{at}:{}),
        ...(until?{until}:{}),
        ...(maxItems!==undefined?{maxItems}:{}),
        ...(maxHours!==undefined?{maxHours}:{}),
        ...(atLogon?{atLogon:true}:{}),
        ...(repair?{repair:true}:{}),
      };
    }
    const valueFlags=['--until','--max-items','--max-hours','--simulate-quota','--simulate-quota-after','--simulate-for'];
    const boolFlags=['--allow-reorder','--no-allow-reorder'];
    const values=new Map<string,string>();
    let allowReorder=true,sawReorderFlag=false;
    for(let index=1;index<args.length;index++){
      const flag=args[index];
      if(flag==='--allow-reorder'&&!sawReorderFlag){allowReorder=true;sawReorderFlag=true;continue;}
      if(flag==='--no-allow-reorder'&&!sawReorderFlag){allowReorder=false;sawReorderFlag=true;continue;}
      if(!valueFlags.includes(flag)||values.has(flag))throw usage(t("runProject.37")+flag);
      const value=args[++index];
      if(!value?.trim()||[...valueFlags,...boolFlags].includes(value))throw usage(flag+t("runProject.20"));
      values.set(flag,value);
    }
    const untilRaw=values.get('--until');
    const until=untilRaw?validateHHMM(untilRaw,'--until'):undefined;
    const maxItemsRaw=values.get('--max-items');
    let maxItems:number|undefined;
    if(maxItemsRaw!==undefined){
      if(!/^\d+$/.test(maxItemsRaw.trim()))throw usage(t("runProject.34"));
      maxItems=Number(maxItemsRaw.trim());
      if(!Number.isInteger(maxItems)||maxItems<1||maxItems>1000)throw usage(t("runProject.35"));
    }
    const maxHoursRaw=values.get('--max-hours');
    let maxHours:number|undefined;
    if(maxHoursRaw!==undefined){
      maxHours=Number(maxHoursRaw.trim());
      if(!Number.isFinite(maxHours)||maxHours<=0||maxHours>168)throw usage(t("runProject.36"));
    }
    const simRaw=values.get('--simulate-quota');
    const simAfterRaw=values.get('--simulate-quota-after');
    const simForRaw=values.get('--simulate-for');
    if(simAfterRaw!==undefined&&simRaw===undefined)throw usage(t("runProject.38"));
    if(simForRaw!==undefined&&simRaw===undefined)throw usage(t("runProject.39"));
    const simulateQuota=simRaw!==undefined?parseSimulateQuota(simRaw):undefined;
    const simulateAfterMs=simAfterRaw!==undefined?parseDurationMs(simAfterRaw):undefined;
    const simulateForMs=simForRaw!==undefined?parseDurationMs(simForRaw):undefined;
    return {
      kind:'overnight',action:'run',allowReorder,
      ...(until?{until}:{}),
      ...(maxItems!==undefined?{maxItems}:{}),
      ...(maxHours!==undefined?{maxHours}:{}),
      ...(simulateQuota?{simulateQuota}:{}),
      ...(simulateAfterMs!==undefined?{simulateAfterMs}:{}),
      ...(simulateForMs!==undefined?{simulateForMs}:{}),
    };
  }

  if(args[0]!=='run')throw usage(t("runProject.40"));

  const valueFlags=['--project','--goal','--profile','--verify','--protect','--ceo','--worker','--reviewer','--ceo-model','--ceo-effort','--worker-model','--worker-effort','--reviewer-model','--reviewer-effort','--simulate-quota','--simulate-quota-after','--simulate-for','--simulate-ceo-unavailable'];
  const boolFlags=['--live','--fix-baseline','--baseline-only','--ue5-host-build'];
  const values=new Map<string,string>(),protect:string[]=[];
  let live=false,fixBaseline=false,baselineOnly=false,ue5HostBuild=false;
  for(let index=1;index<args.length;index++){
    const flag=args[index];
    if(flag==='--live'&&!live){live=true;continue;}
    if(flag==='--fix-baseline'&&!fixBaseline){fixBaseline=true;continue;}
    if(flag==='--baseline-only'&&!baselineOnly){baselineOnly=true;continue;}
    if(flag==='--ue5-host-build'&&!ue5HostBuild){ue5HostBuild=true;continue;}
    if(!valueFlags.includes(flag)||(flag!=='--protect'&&values.has(flag)))
      throw usage(t("runProject.41"));
    const value=args[++index];
    if(!value?.trim()||[...valueFlags,...boolFlags].includes(value))throw usage(flag+t("runProject.20"));
    if(flag==='--protect')protect.push(value);
    else values.set(flag,value);
  }
  const {ceo:ceoRaw,worker:workerRaw,reviewer:reviewerRaw}=extractInlineRoleModels(values);
  const simRaw=values.get('--simulate-quota');
  const simAfterRaw=values.get('--simulate-quota-after');
  const simForRaw=values.get('--simulate-for');
  const simCeoRaw=values.get('--simulate-ceo-unavailable');
  if(ceoRaw!==undefined&&!(ROLE_PROVIDER_CHOICES as readonly string[]).includes(ceoRaw))throw usage(t("runProject.22"));
  if(workerRaw!==undefined&&!(ROLE_PROVIDER_CHOICES as readonly string[]).includes(workerRaw))throw usage(t("runProject.23"));
  if(reviewerRaw!==undefined&&!(ROLE_PROVIDER_CHOICES as readonly string[]).includes(reviewerRaw))throw usage(t("runProject.24"));
  const roleModels=extractRoleModels(values);
  if(simCeoRaw!==undefined&&simCeoRaw!=='after-plan')throw usage(t("runProject.42"));
  if(simAfterRaw!==undefined&&simRaw===undefined)throw usage(t("runProject.38"));
  if(simForRaw!==undefined&&simRaw===undefined)throw usage(t("runProject.39"));
  const simulateQuota=simRaw!==undefined?parseSimulateQuota(simRaw):undefined;
  const simulateAfterMs=simAfterRaw!==undefined?parseDurationMs(simAfterRaw):undefined;
  const simulateForMs=simForRaw!==undefined?parseDurationMs(simForRaw):undefined;
  const simulateCeoUnavailable=simCeoRaw as SimulateCeoUnavailableMode|undefined;
  const project=values.get('--project'),goal=values.get('--goal'),profile=values.get('--profile');
  if(profile!==undefined&&profile!=='npm'&&profile!=='ue5')throw usage(t("runProject.43"));
  if(baselineOnly&&(live||fixBaseline||simulateQuota||simulateAfterMs!==undefined||simulateForMs!==undefined||simulateCeoUnavailable!==undefined))throw usage(t("runProject.44"));
  if(!project||!goal&&!baselineOnly)throw usage(t("runProject.45"));
  return {kind:'run',project,goal:goal??'Verify the copied project baseline.',verify:values.get('--verify'),protect,live,
    ...(profile?{profile}:{}),
    ...(ue5HostBuild?{ue5HostBuild}:{}),
    ...(fixBaseline?{fixBaseline}:{}),...(baselineOnly?{baselineOnly}:{}),
    ...(ceoRaw?{ceo:ceoRaw as RoleProviderChoice}:{}),
    ...(workerRaw?{worker:workerRaw as RoleProviderChoice}:{}),
    ...(reviewerRaw?{reviewer:reviewerRaw as RoleProviderChoice}:{}),
    ...(roleModels?{roleModels}:{}),
    ...(simulateQuota?{simulateQuota}:{}),
    ...(simulateAfterMs!==undefined?{simulateAfterMs}:{}),
    ...(simulateForMs!==undefined?{simulateForMs}:{}),
    ...(simulateCeoUnavailable?{simulateCeoUnavailable}:{})};
}

function extractInlineRoleModels(values:Map<string,string>):Partial<RoleProviderSelection> {
  const providers:Partial<RoleProviderSelection>={};
  for(const role of ['ceo','worker','reviewer'] as const){
    const raw=values.get(`--${role}`);
    if(!raw)continue;
    const slash=raw.indexOf('/');
    const provider=slash<0?raw:raw.slice(0,slash);
    if((ROLE_PROVIDER_CHOICES as readonly string[]).includes(provider)){
      providers[role]=provider as RoleProviderChoice;
      if(slash>=0){
        if(provider==='auto'||!raw.slice(slash+1)||values.has(`--${role}-model`))throw usage(t("runProject.46", { p0: role }));
        values.set(`--${role}-model`,raw.slice(slash+1));
      }
    }else if(slash>=0||values.has(`--${role}-model`)||!modelProvider(raw)){
      throw usage(t("runProject.47", { p0: role, p1: provider }));
    }else{
      values.set(`--${role}-model`,raw);
    }
  }
  return providers;
}

function extractRoleModels(values:Map<string,string>):RoleModelSelection|undefined {
  const validEfforts=new Set(['auto','low','medium','high','xhigh','max','ultra','n/a']);
  const out:RoleModelSelection={};
  for(const role of ['ceo','worker','reviewer'] as const){
    const m=values.get(`--${role}-model`)?.trim();
    const e=values.get(`--${role}-effort`)?.trim();
    if(e!==undefined&&!validEfforts.has(e))throw usage(t("runProject.48", { p0: role, p1: e }));
    if((m&&m!=='auto')||(e&&e!=='auto')){
      out[role]={...(m&&m!=='auto'?{model:m}:{}),...(e&&e!=='auto'?{effort:e as CatalogEffort}:{})};
    }
  }
  return Object.keys(out).length?out:undefined;
}

export interface ClaudeRoleBlock {role:'ceo'|'worker'|'reviewer';code:string;message:string;}

/**
 * Evaluates whether Claude can be used for the requested roles given its observed quota snapshot and qualification.
 * - For forced `claude` roles (`--ceo claude`, `--worker claude`, `--reviewer claude`): if Claude quota is unreadable,
 *   stale, needs refresh after reset, or below reserve (or the binary is unqualified), returns `blocked` with a clear
 *   Claude-specific message so the run stops before spending any session.
 * - For `auto` roles (`--worker auto`, `--reviewer auto`): falls back to Codex and records the reason in `fallbacks`.
 */
export function resolveClaudeFallback(
  requested:RoleProviderSelection,
  claudeQuota:QuotaSnapshot|undefined,
  config:typeof defaults,
  options:{now?:number;consumption?:NativeConsumptionSample[];claudeReadonlyQualified?:boolean;claudeWorkerQualified?:boolean}={},
):{resolved:RoleProviderSelection;fallbacks:ProviderFallback[];blocked:ClaudeRoleBlock|null} {
  const now=options.now??Date.now();
  const resolved:RoleProviderSelection={...requested};
  const fallbacks:ProviderFallback[]=[];
  let blocked:ClaudeRoleBlock|null=null;
  const quotaReadable=isSnapshotReusable(claudeQuota,config.quotaMaxAgeMs,now);

  const checkRole=(role:'ceo'|'worker'|'reviewer')=>{
    const want=requested[role];
    if(want==='codex')return;
    const needsWorkerSurface=role==='ceo'||role==='worker';
    const surface=needsWorkerSurface?'native-worker-hosttool':'native-readonly';
    const qualified=needsWorkerSurface?(options.claudeWorkerQualified??true):(options.claudeReadonlyQualified??true);
    const guardRole=role==='ceo'?'ceo-plan':role==='reviewer'?'reviewer':'worker';
    const guard=nativeQuota(claudeQuota,config,now,guardRole,options.consumption);
    const refusalMessage=quotaRefusal(guard,claudeQuota,'claude')??t("runProject.49");

    if(want==='claude'){
      if(!qualified){
        blocked??={role,code:'PREFLIGHT_PROVIDER_UNQUALIFIED',
          message:t("runProject.50", { p0: surface, p1: role })};
        return;
      }
      if(!guard.eligible){
        blocked??={role,code:'PREFLIGHT_QUOTA_INELIGIBLE',message:refusalMessage};
      }
      return;
    }

    // `auto` role: fall back cleanly to Codex with a clear reason.
    if(!quotaReadable){
      resolved[role]='codex';
      fallbacks.push({role,requested:want,actual:'codex',code:'CLAUDE_QUOTA_UNREADABLE',
        reason:t("runProject.51", { p0: refusalMessage, p1: role })});
      return;
    }
    if(!qualified){
      resolved[role]='codex';
      fallbacks.push({role,requested:want,actual:'codex',code:'CLAUDE_UNQUALIFIED',
        reason:t("runProject.52", { p0: surface, p1: role })});
      return;
    }
    if(!guard.eligible){
      resolved[role]='codex';
      fallbacks.push({role,requested:want,actual:'codex',code:'CLAUDE_QUOTA_INELIGIBLE',
        reason:t("runProject.51", { p0: refusalMessage, p1: role })});
    }
  };
  checkRole('ceo');
  checkRole('worker');
  checkRole('reviewer');
  return {resolved,fallbacks,blocked};
}

export function resolveRunProject(input:string,runRoot:string):string {
  let source:string;
  try{source=fs.realpathSync.native(path.resolve(input));if(!fs.statSync(source).isDirectory())throw new Error();}
  catch{throw new SafeError('PROJECT_INVALID',t("errors.PROJECT_INVALID"));}
  const same=(other:string)=>path.relative(source,other)==='';
  if(same(path.parse(source).root))throw new SafeError('PROJECT_ROOT_DENIED',t("errors.PROJECT_ROOT_DENIED"));
  if(same(fs.realpathSync.native(PROJECT)))throw new SafeError('PROJECT_SELF_DENIED',t("errors.PROJECT_SELF_DENIED"));
  if(same(fs.realpathSync.native(os.homedir())))throw new SafeError('PROJECT_HOME_DENIED',t("errors.PROJECT_HOME_DENIED"));
  if(inside(source,runRoot)||inside(runRoot,source))throw new SafeError('PROJECT_OVERLAP',t("errors.PROJECT_OVERLAP"));
  return source;
}

export interface CopyStats {
  files:number;bytes:number;protectedFiles:number;
  skipped:{total:number;directories:number;secretNames:string[];linksOrSpecial:number;topLevelNames:string[];profilePaths?:string[]};
}
export function copyRunProject(source:string,target:string,profile:ProjectProfile='npm',privacy?:{patterns:readonly string[];privateInputs:string}){
  const stats:CopyStats={files:0,bytes:0,protectedFiles:0,skipped:{total:0,directories:0,secretNames:[],linksOrSpecial:0,topLevelNames:[]}};
  const include=profile==='ue5'?ue5CopyPolicy(source):undefined;
  if(include)stats.skipped.profilePaths=[];
  const omitted=new Set<string>();
  const skip=(reason:'directories'|'secretNames'|'linksOrSpecial',relative:string,top:string)=>{
    if(reason==='secretNames')stats.skipped.secretNames.push(relative);
    else stats.skipped[reason]++;
    stats.skipped.total++;omitted.add(top);
  };
  const lowerExcludedDirectory=(name:string)=>['.git','node_modules'].includes(name.toLowerCase())||GENERATED.has(name.toLowerCase());
  let privateFiles=0,privateBytes=0;
  if(privacy)fs.mkdirSync(privacy.privateInputs);
  const walk=(relative:string,depth:number,privateBranch=false)=>{
    if(depth>64)throw new SafeError('PROJECT_COPY_DEPTH',t("errors.PROJECT_COPY_DEPTH"));
    const from=path.join(source,relative),to=path.join(target,relative);
    if(!privateBranch)fs.mkdirSync(to);
    for(const entry of fs.readdirSync(from,{withFileTypes:true})){
      const name=entry.name,rel=relative?relative+'/'+name:name,top=rel.split('/')[0];
      if(privacy&&isAgentExcluded(rel,privacy.patterns)){
        const input=path.join(from,name),meta=fs.lstatSync(input);
        if(SECRET_NAME.test(name)||lowerExcludedDirectory(name))continue;
        if(meta.isDirectory()){walk(rel,depth+1,true);continue;}
        if(!meta.isFile())continue;
        if(++privateFiles>MAX_FILES||(privateBytes+=meta.size)>MAX_BYTES)throw new SafeError('PROJECT_COPY_LIMIT',t("errors.PROJECT_COPY_LIMIT"));
        const destination=path.join(privacy.privateInputs,rel);
        fs.mkdirSync(path.dirname(destination),{recursive:true});
        fs.copyFileSync(input,destination,fs.constants.COPYFILE_EXCL);
        continue;
      }
      if(SECRET_NAME.test(name)){skip('secretNames',rel,top);continue;}
      const lower=name.toLowerCase();
      if(include&&!include(rel,entry.isDirectory())){
        stats.skipped.total++;omitted.add(top);
        if(entry.isDirectory())stats.skipped.directories++;
        if(stats.skipped.profilePaths!.length<200)stats.skipped.profilePaths!.push(rel);
        continue;
      }
      if(!include&&(lower==='.git'||lower==='node_modules'||entry.isDirectory()&&GENERATED.has(lower))){skip('directories',rel,top);continue;}
      const file=path.join(from,name),stat=fs.lstatSync(file);
      if(stat.isDirectory()){walk(rel,depth+1);continue;}
      if(!stat.isFile()){skip('linksOrSpecial',rel,top);continue;}
      if(stats.files+1>MAX_FILES||stats.bytes+stat.size>MAX_BYTES)
        throw new SafeError('PROJECT_COPY_LIMIT',t("errors.PROJECT_COPY_LIMIT.2"));
      const dest=path.join(to,name);
      fs.copyFileSync(file,dest,fs.constants.COPYFILE_EXCL);
      if(fs.statSync(dest).size!==stat.size)throw new SafeError('PROJECT_COPY_CHANGED',t("errors.PROJECT_COPY_CHANGED"));
      stats.files++;stats.bytes+=stat.size;
    }
  };
  walk('',0);
  assertAgentVisible(target,privacy?.patterns??[]);
  stats.skipped.topLevelNames=[...omitted].sort();
  stats.skipped.secretNames.sort();
  stats.skipped.profilePaths?.sort();
  const manifest=buildRunManifest(target,profile);
  stats.protectedFiles=manifest.protectedFiles!.length;
  return {stats,files:manifest.files.map(file=>file.path),manifest};
}

export async function copyRunProjectWithStandIns(source:string,target:string,profile:ProjectProfile,
  privacy?:Parameters<typeof copyRunProject>[3]){
  const copy=copyRunProject(source,target,profile,privacy);
  const standIns=privacy?await writeImageStandIns(privacy.privateInputs,target):[];
  if(!standIns.length)return {...copy,standIns};
  assertAgentVisible(target,privacy!.patterns,standIns);
  const manifest=buildRunManifest(target,profile);
  const stats={...copy.stats,files:manifest.files.length,bytes:manifest.totalBytes,protectedFiles:manifest.protectedFiles!.length};
  return {stats,files:manifest.files.map(file=>file.path),manifest,standIns};
}

export const runManifestPolicy:ManifestPolicy=(relative,stat)=>{
  const parts=relative.toLowerCase().split('/'),name=parts.at(-1)!;
  const modules=parts.indexOf('node_modules');
  if(modules>=0){
    if(modules+1<parts.length&&DEPENDENCY_CACHES.has(parts[modules+1]))return 'ignore';
    return 'dependency';
  }
  if(SECRET_NAME.test(name))return 'secret';
  if(stat.isDirectory()&&GENERATED.has(name))return 'ignore';
  return 'source';
};
export const buildRunManifest=(root:string,profile:ProjectProfile='npm')=>buildManifest(root,{maxFiles:MAX_FILES,maxBytes:MAX_BYTES,maxDepth:64},
  profile==='ue5'?(relative,stat)=>{
    if(stat.isDirectory()&&ue5GeneratedPath(root,relative))return 'ignore';
    return SECRET_NAME.test(relative.split('/').at(-1)!)?'secret':'source';
  }:runManifestPolicy);

/** Drop generated input before Host verification so a session cannot seed a build cache. */
export function cleanRunOutputs(root:string,profile:ProjectProfile='npm'):void {
  const walk=(dir:string,relative='')=>{
    for(const entry of fs.readdirSync(dir,{withFileTypes:true})){
      const name=entry.name.toLowerCase(),full=path.join(dir,entry.name),rel=relative?relative+'/'+entry.name:entry.name;
      if(profile==='ue5'){
        if(entry.isDirectory()&&ue5GeneratedPath(root,rel))removeTree(full);
        else if(entry.isDirectory()&&rel.toLowerCase().split('/')[0]==='plugins'&&rel.split('/').length<3)walk(full,rel);
        continue;
      }
      if(GENERATED.has(name)&&entry.isDirectory()){removeTree(full);continue;}
      if(!entry.isDirectory()||name==='.git')continue;
      if(name!=='node_modules'){walk(full);continue;}
      for(const cache of fs.readdirSync(full,{withFileTypes:true})){
        if(!DEPENDENCY_CACHES.has(cache.name.toLowerCase()))continue;
        const target=path.join(full,cache.name);
        if(cache.isDirectory())removeTree(target);else fs.unlinkSync(target);
      }
    }
  };
  walk(root);
}

const INSTALLS=[
  {lock:'package-lock.json',manager:'npm',args:['ci','--prefer-offline']},
  {lock:'pnpm-lock.yaml',manager:'pnpm',args:['install','--frozen-lockfile','--prefer-offline']},
  {lock:'yarn.lock',manager:'yarn',args:['install','--frozen-lockfile','--prefer-offline']},
] as const;
export type DependencyPlan=typeof INSTALLS[number];
export function selectDependencies(files:string[]):DependencyPlan {
  const plan=INSTALLS.find(install=>files.includes(install.lock));
  if(!plan)throw new SafeError('PROJECT_LOCK_REQUIRED',t("errors.PROJECT_LOCK_REQUIRED"));
  return plan;
}

export type RunVerification={commands:string[];rule:'explicit'|'package-scripts';buildTimeoutMs?:number}|{commands:string[];rule:'ue5';ue5:Ue5Project};
export function selectRunVerification(source:string,files:string[],explicit?:string,ue5?:Ue5Project):RunVerification {
  if(ue5){
    if(explicit!==undefined)throw usage(t("runProject.53"));
    return {commands:[ue5BuildCommand(ue5,source)],rule:'ue5',ue5};
  }
  if(explicit!==undefined)return {commands:[explicit],rule:'explicit'};
  let pkg:{scripts?:{test?:unknown;build?:unknown}}|null=null;
  const manifest=files.find(file=>file.toLowerCase()==='package.json');
  if(manifest){
    try{pkg=JSON.parse(fs.readFileSync(path.join(source,manifest),'utf8').replace(/^\uFEFF/,''));}
    catch{throw new SafeError('VERIFY_REQUIRED',t("errors.VERIFY_REQUIRED"));}
  }
  const commands:string[]=[],{test,build}=pkg?.scripts??{};
  if(typeof test==='string'&&test.trim()&&!DEFAULT_NPM_TEST.test(test))commands.push('npm test');
  if(typeof build==='string'&&build.trim())commands.push('npm run build');
  if(!commands.length)throw new SafeError('VERIFY_REQUIRED',t("errors.VERIFY_REQUIRED.2"));
  return {commands,rule:'package-scripts'};
}

export interface RunGrantModelOptions {
  catalog?:ModelCatalogEntry[];
  claudeCatalog?:ModelCatalogEntry[];
  antigravityClaudeCatalog?:ModelCatalogEntry[];
  antigravityGeminiCatalog?:ModelCatalogEntry[];
  ceoModel?:string;
  claudeCeoModel?:string;
  antigravityClaudeCeoModel?:string;
  antigravityGeminiCeoModel?:string;
  ceoEffort?:CatalogEffort;
  roleProviders?:RoleProviderSelection;
  roleModels?:RoleModelSelection;
  /** Models currently on probation are only available through an explicit role selection. */
  probationModels?:ReadonlySet<string>;
  knownGoodModels?:Partial<Record<NativeProvider,{model:string;effort:CatalogEffort}>>;
  quotaMinRemainingPercent?:number;
}
export function createRunGrant(source:string,goal:string,protect:string[],verification:RunVerification,
  modelOptions?:RunGrantModelOptions):NativeGrant {
  const normalizeAgyCatalog=(provider:'antigravity-claude'|'antigravity-gemini',entries:ModelCatalogEntry[]):ModelCatalogEntry[]=>{
    const grouped=new Map<string,CatalogEffort[]>();
    for(const e of entries){
      const split=splitModelEffortForDisplay(provider,e.model,e.efforts[0]);
      const list=grouped.get(split.family)??[];
      for(const eff of (e.efforts.length&&e.efforts[0]!=='n/a'?e.efforts:[split.effort])){
        if(!list.includes(eff))list.push(eff);
      }
      grouped.set(split.family,list);
    }
    return [...grouped.entries()].map(([model,efforts])=>({model,efforts}));
  };
  const codexCatalog=modelOptions?.catalog??defaults.modelCatalog.codex;
  const claudeCatalog=modelOptions?.claudeCatalog??defaults.modelCatalog.claude??[];
  const agyClaudeCatalog=normalizeAgyCatalog('antigravity-claude',modelOptions?.antigravityClaudeCatalog??defaults.modelCatalog['antigravity-claude']??[]);
  const agyGeminiCatalog=normalizeAgyCatalog('antigravity-gemini',modelOptions?.antigravityGeminiCatalog??defaults.modelCatalog['antigravity-gemini']??[]);
  const ceoEffort=modelOptions?.ceoEffort??defaults.ceoEffort;
  const rp=modelOptions?.roleProviders;
  const rm=modelOptions?.roleModels;
  const codexCeoModel=modelOptions?.ceoModel??defaults.models.codex;
  const claudeCeoModel=modelOptions?.claudeCeoModel??defaults.models.claude;
  const agyClaudeCeoRaw=modelOptions?.antigravityClaudeCeoModel??defaults.models['antigravity-claude'];
  const agyGeminiCeoRaw=modelOptions?.antigravityGeminiCeoModel??defaults.models['antigravity-gemini'];
  const agyClaudeCeoSplit=splitModelEffortForDisplay('antigravity-claude',agyClaudeCeoRaw,ceoEffort);
  const agyGeminiCeoSplit=splitModelEffortForDisplay('antigravity-gemini',agyGeminiCeoRaw,ceoEffort);
  const agyClaudeCeoEntry=agyClaudeCatalog.find(e=>e.model===agyClaudeCeoSplit.family);
  const agyGeminiCeoEntry=agyGeminiCatalog.find(e=>e.model===agyGeminiCeoSplit.family);
  const agyClaudeCeoModel=agyClaudeCeoSplit.family;
  const agyGeminiCeoModel=agyGeminiCeoSplit.family;
  const agyClaudeCeoEffort:CatalogEffort=agyClaudeCeoEntry?.efforts.includes(agyClaudeCeoSplit.effort)?agyClaudeCeoSplit.effort:agyClaudeCeoEntry?.efforts.includes(ceoEffort)?ceoEffort:agyClaudeCeoEntry?.efforts[0]??agyClaudeCeoSplit.effort;
  const agyGeminiCeoEffort:CatalogEffort=agyGeminiCeoEntry?.efforts.includes(agyGeminiCeoSplit.effort)?agyGeminiCeoSplit.effort:agyGeminiCeoEntry?.efforts.includes(ceoEffort)?ceoEffort:agyGeminiCeoEntry?.efforts[0]??agyGeminiCeoSplit.effort;
  const claudeCeoEffort:CatalogEffort=ceoEffort!=='n/a'&&supportsEffort('claude',claudeCeoModel,ceoEffort)?ceoEffort:'high';
  const applyRoleOverride=(entries:ModelCatalogEntry[],override?:RoleModelSelection['worker']):ModelCatalogEntry[]=>{
    if(!override)return entries;
    const rawForcedModel=override.model&&override.model!=='auto'?override.model:undefined;
    const rawForcedEffort=override.effort&&override.effort!=='auto'?override.effort:undefined;
    const forcedProvider=rawForcedModel?modelProvider(rawForcedModel):null;
    const splitForced=rawForcedModel&&forcedProvider&&isAntigravityProvider(forcedProvider)
      ?splitModelEffortForDisplay(forcedProvider,rawForcedModel,rawForcedEffort)
      :null;
    const forcedModel=splitForced?splitForced.family:rawForcedModel;
    const forcedEffort=rawForcedEffort??(splitForced&&splitForced.effort!=='n/a'&&splitForced.family!==rawForcedModel?splitForced.effort:undefined);
    let filtered=forcedModel?entries.filter(e=>e.model===forcedModel):entries;
    if(forcedModel&&!filtered.length){
      const provider=modelProvider(forcedModel);
      const efforts=provider?supportedEfforts(provider,forcedModel):[];
      filtered=[{model:forcedModel,efforts:forcedEffort?[forcedEffort]:efforts.length?[...efforts]:['n/a']}];
    }
    if(forcedEffort){
      const withEffort=filtered
        .filter(e=>e.efforts.includes(forcedEffort))
        .map(e=>({model:e.model,efforts:[forcedEffort]}));
      if(withEffort.length)filtered=withEffort;
    }
    return filtered;
  };
  let ceoModels=rp?.ceo==='auto'
    ?[
      {role:'ceo' as const,model:codexCeoModel,efforts:[ceoEffort]},
      {role:'ceo' as const,model:claudeCeoModel,efforts:[claudeCeoEffort]},
      {role:'ceo' as const,model:agyClaudeCeoModel,efforts:[agyClaudeCeoEffort]},
      {role:'ceo' as const,model:agyGeminiCeoModel,efforts:[agyGeminiCeoEffort]},
    ]
    :rp?.ceo==='claude'
      ?[{role:'ceo' as const,model:claudeCeoModel,efforts:[claudeCeoEffort]}]
      :rp?.ceo==='antigravity-claude'
        ?[{role:'ceo' as const,model:agyClaudeCeoModel,efforts:[agyClaudeCeoEffort]}]
        :rp?.ceo==='antigravity-gemini'
          ?[{role:'ceo' as const,model:agyGeminiCeoModel,efforts:[agyGeminiCeoEffort]}]
          :[{role:'ceo' as const,model:codexCeoModel,efforts:[ceoEffort]}];
  if(rm?.ceo&&(rm.ceo.model&&rm.ceo.model!=='auto'||rm.ceo.effort&&rm.ceo.effort!=='auto')){
    const rawForcedModel=rm.ceo.model&&rm.ceo.model!=='auto'?rm.ceo.model:undefined;
    const rawForcedEffort=rm.ceo.effort&&rm.ceo.effort!=='auto'?rm.ceo.effort:undefined;
    if(rawForcedModel){
      const allEntries=[...codexCatalog,...claudeCatalog,...agyClaudeCatalog,...agyGeminiCatalog];
      const provider=modelProvider(rawForcedModel);
      const split=provider&&isAntigravityProvider(provider)?splitModelEffortForDisplay(provider,rawForcedModel,rawForcedEffort):null;
      const forcedModel=split?split.family:rawForcedModel;
      const forcedEffort=rawForcedEffort??(split&&split.effort!=='n/a'&&split.family!==rawForcedModel?split.effort:undefined);
      const match=allEntries.find(e=>e.model===forcedModel);
      const efforts:readonly CatalogEffort[]=match?.efforts??(provider?supportedEfforts(provider,forcedModel):[]);
      const eff:CatalogEffort=forcedEffort??(efforts.includes(ceoEffort)?ceoEffort:efforts[0]??'n/a');
      ceoModels=[{role:'ceo' as const,model:forcedModel,efforts:[eff]}];
    }else if(rawForcedEffort){
      ceoModels=ceoModels.map(m=>({...m,efforts:[rawForcedEffort]}));
    }
  }
  const forChoice=(choice:RoleProviderChoice|undefined):ModelCatalogEntry[]=>{
    if(!choice||choice==='codex')return codexCatalog;
    if(choice==='claude')return claudeCatalog;
    if(choice==='antigravity-claude')return agyClaudeCatalog;
    if(choice==='antigravity-gemini')return agyGeminiCatalog;
    return [...codexCatalog,...claudeCatalog,...agyClaudeCatalog,...agyGeminiCatalog];
  };
  const probation=modelOptions?.probationModels;
  const proven=(entries:ModelCatalogEntry[])=>entries.filter(e=>!probation?.has(e.model));
  if(!rm?.ceo?.model||rm.ceo.model==='auto'){
    const allowed=proven(forChoice(rp?.ceo));
    ceoModels=ceoModels.filter(m=>allowed.some(e=>e.model===m.model));
  }
  const workerEntries=applyRoleOverride(proven(forChoice(rp?.worker)),rm?.worker);
  const reviewerEntries=applyRoleOverride(proven(forChoice(rp?.reviewer)),rm?.reviewer);
  void isAntigravityProvider;
  const ue5=verification.rule==='ue5'?verification.ue5:undefined;
  const commands=ue5?[{id:'ue5-build',argv:ue5VerificationArgv(ue5),expectExit:0,timeoutMs:UE5_BUILD_TIMEOUT_MS}]:verification.commands.map(command=>{
    const id=verification.rule==='explicit'?'verify':command==='npm test'?'test':'build';
    const argv=command==='node --test'?['{node}','--test']:
      command==='npm test'?['{npm}','test']:
      command==='npm run build'?['{npm}','run','build']:
      ['{node}','--input-type=commonjs','-e',WINDOWS_COMMAND_RUNNER,'--',command];
    return {id,argv,expectExit:0,timeoutMs:command==='npm run build'&&verification.rule!=='ue5'?(verification.buildTimeoutMs??600_000):120_000};
  });
  const models=[
    ...ceoModels,
    ...workerEntries.map(entry=>({role:'worker' as const,model:entry.model,efforts:[...entry.efforts]})),
    ...reviewerEntries.map(entry=>({role:'reviewer' as const,model:entry.model,efforts:[...entry.efforts]})),
  ];
  const fallbackModels:NativeGrant['models']=[];
  for(const entry of models){
    if(rm?.[entry.role]?.model!==entry.model)continue;
    const provider=modelProvider(entry.model);
    if(!provider)continue;
    const candidates=proven(forChoice(provider)).filter(e=>e.model!==entry.model);
    const knownGood=modelOptions?.knownGoodModels?.[provider];
    const fallback=candidates.find(e=>e.model===knownGood?.model)??candidates[0];
    if(!fallback)continue;
    const preferred=knownGood?.model===fallback.model?knownGood.effort:entry.efforts[0];
    const effort=fallback.efforts.includes(preferred)?preferred:fallback.efforts[0];
    fallbackModels.push({role:entry.role,model:fallback.model,efforts:[effort]});
  }
  const paths=ue5?['Source/**']:['**'];
  const protectedPaths=ue5?UE5_PROTECTED_PATHS:['package-lock.json','pnpm-lock.yaml','yarn.lock'];
  const sessionTimeoutMs=ue5?UE5_BUILD_TIMEOUT_MS+900000:900000;
  return validateNativeGrant({version:1,kind:'native-grant',goal,repository:{source},
    scope:{paths,deletePaths:paths,protectedPaths:[...new Set(['.git/**','.env*',...protectedPaths,...protect])],
      maxFiles:2000,maxTotalBytes:50_000_000},
    commands,requiredCommands:commands.map(c=>c.id),
    models,...(fallbackModels.length?{fallbackModels}:{}),
    limits:{maxTasks:3,maxTaskSessions:12,maxCeoSessions:4,maxRepairsPerTask:1,maxFollowUpsPerTask:1,maxConcurrentSessions:1,
      sessionTimeoutMs,ceoTimeoutMs:sessionTimeoutMs},
    review:{required:true},quota:{minRemainingPercent:modelOptions?.quotaMinRemainingPercent??15},
    capabilities:{persistentWorkerSessions:true,ceoResearch:false,commandNetwork:false,paidApi:false,gitCommit:false,gitPush:false,
      publish:false,deploy:false,applyToRepository:false}});
}
