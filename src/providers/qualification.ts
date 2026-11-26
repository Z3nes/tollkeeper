// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

/**
 * Model-free qualification of one installed provider CLI executable.
 *
 * A candidate is never qualified because of its version number. Each provider declares, per adapter surface, either the
 * checks that must pass or the reason the surface cannot be qualified without something that does not exist yet. Only a
 * surface whose every required check passed is written to the registry, at level "offline". No check starts a model
 * session, logs in, queries quota, reaches the network, installs anything or changes a provider installation.
 *
 * Provider-specific knowledge (which flags, which catalog, which sandbox probes) lives in the qualifier objects below;
 * the admission rule itself stays in versions.ts and is not provider-aware.
 */
import fs from 'node:fs';
import path from 'node:path';
import type {Config} from '../config.ts';
import {SafeError} from '../security.ts';
import {runProcess} from '../process.ts';
import {capabilities} from '../routing.ts';
import {validateCodexStartup} from '../adapters/native.ts';
import {verifyR0Offline} from '../r0-sandbox.ts';
import {AGY_PATH} from './registry.ts';
import {SURFACES,observeExecutable,recordQualification,recordRejection} from './versions.ts';
import {inventoryToolchain,toolRoot} from '../native/toolchain.ts';
import {verifyWorkspaceSandbox} from '../native/sandbox-conformance.ts';
import {rehearseNativeExec} from '../native/exec-rehearsal.ts';
import type {Surface,VersionedProvider} from './versions.ts';

export interface CheckResult {
  id:string;passed:boolean;
  /** Fixed host-generated code and counts only. Never CLI text, arguments, paths or environment values. */
  code:string|null;detail:Record<string,string|number|boolean|null>;
}
export type SurfaceRule={requires:string[]}|{unavailable:string};
export interface QualificationContext {
  project:string;config:Config;executable:string;version:string;sha256:string;scratch:string;
  signal?:AbortSignal;runner:typeof runProcess;
  /** Injectable for tests; defaults are the real model-free checks. */
  startup:typeof validateCodexStartup;sandbox:typeof verifyR0Offline;
  workspaceSandbox:typeof verifyWorkspaceSandbox;execRehearsal:typeof rehearseNativeExec;toolchain:()=>Promise<NativeToolchain|null>;
}
/** Real tool locations for the native-surface checks. null: a required tool is missing, and those checks fail by name. */
export interface NativeToolchain {node:string;git:string;gitRoot:string;npmCommand:string|null;tsc:string|null;tscRoot:string|null;}
export async function resolveNativeToolchain(project:string,scratch:string):Promise<NativeToolchain|null> {
  const [node,git,npm]=await inventoryToolchain(['node','git','npm'],{pathValue:process.env.PATH??'',pathExt:process.env.PATHEXT??'.COM;.EXE;.BAT;.CMD',scratch});
  if(node.kind!=='executable'||!node.realPath||git.kind!=='executable'||!git.realPath)return null;
  const tscRoot=path.join(project,'node_modules','typescript'),tsc=path.join(tscRoot,'bin','tsc'),hasTsc=fs.existsSync(tsc);
  return {node:node.realPath,git:git.realPath,gitRoot:toolRoot('git',git.realPath),npmCommand:npm.kind==='script-shim'?'npm':null,tsc:hasTsc?tsc:null,tscRoot:hasTsc?tscRoot:null};
}
export interface ProviderQualifier {
  provider:VersionedProvider;
  executable:(config:Config)=>string;
  surfaces:Record<Surface,SurfaceRule>;
  /** Checks whose failure does not block any currently qualifiable surface but must be visible. */
  advisory:string[];
  checks:(context:QualificationContext)=>Promise<CheckResult[]>;
}
export interface QualificationReport {
  kind:'provider-qualification';version:1;provider:VersionedProvider;cliVersion:string|null;sha256:string|null;
  startedAt:string;modelCalls:0;quotaPolls:0;networkRequests:0;level:'offline';
  checks:CheckResult[];
  surfaces:{surface:Surface;qualified:boolean;reason:string|null}[];
  outcome:'qualified'|'rejected'|'not-qualifiable'|'inconclusive';
  registryUpdated:boolean;reportFile:string|null;
}

const flagPresent=(help:string,flag:string)=>new RegExp('(^|[\\s,\\[])'+flag.replace(/[-]/g,'\\-')+'(?=[\\s,=<\\]]|$)','m').test(help);
const guard=async(id:string,body:()=>Promise<CheckResult>):Promise<CheckResult>=>{
  try{return await body();}
  catch(e){return {id,passed:false,code:e instanceof SafeError?e.code:'CHECK_ERROR',detail:e instanceof SafeError&&e.diagnostic?{stage:e.diagnostic.stage,category:e.diagnostic.category}:{}};}
};
/** Presence of every option the adapter passes, read from the CLI's own help. Help text itself is discarded. */
async function helpCheck(id:string,c:QualificationContext,args:string[],required:string[],isolated:boolean):Promise<CheckResult> {
  return guard(id,async()=>{
    const r=await c.runner({executable:c.executable,args,cwd:c.scratch,timeoutMs:15000,signal:c.signal,isolatedCodexHome:isolated,maxOutputBytes:1048576});
    const text=r.stdout+'\n'+r.stderr,missing=required.filter(f=>!flagPresent(text,f)).length;
    return {id,passed:r.exitCode===0&&missing===0,code:r.exitCode!==0?'HELP_FAILED':missing?'CAPABILITY_MISSING':null,detail:{required:required.length,missing}};
  });
}

const CODEX_EXEC_FLAGS=['--strict-config','--ignore-user-config','--ignore-rules','--ephemeral','--skip-git-repo-check','--json','--color','--model','--cd','--output-schema','--config','--enable','--disable'];
const CODEX_COMMANDS=['exec','sandbox','app-server','debug','login'];
export const codexQualifier:ProviderQualifier={
  provider:'codex',executable:config=>config.executables.codex,
  surfaces:{
    'toolless-exec':{requires:['identity','cli-surface','model-catalog','toolless-startup']},
    // Model-free qualification reaches level "offline" only. Production dispatch of this surface requires "live", which
    // nothing but an accepted supervised live run can record.
    'native-exec':{requires:['identity','cli-surface','model-catalog','workspace-sandbox','exec-rehearsal']},
    'native-readonly':{unavailable:'Codex uses the native-exec surface with its own read-only MXC profile'},
    'native-worker-hosttool':{unavailable:'Codex uses the native-exec surface with its own MXC sandbox'},
    'r0-dynamic-tools':{unavailable:'historical gate bound to its original pinned binary; it is not re-qualified'}},
  advisory:['sandbox-baseline'],
  async checks(c){
    const results:CheckResult[]=[{id:'identity',passed:true,code:null,detail:{}}];
    results.push(await guard('cli-surface',async()=>{
      const flags=await helpCheck('cli-surface',c,['--no-daemon','exec','--help'],CODEX_EXEC_FLAGS,true);
      const top=await c.runner({executable:c.executable,args:['--help'],cwd:c.scratch,timeoutMs:15000,signal:c.signal,isolatedCodexHome:true,maxOutputBytes:1048576});
      const missingCommands=CODEX_COMMANDS.filter(name=>!new RegExp('^\\s+'+name+'\\s','m').test(top.stdout)).length;
      const passed=flags.passed&&top.exitCode===0&&missingCommands===0;
      return {id:'cli-surface',passed,code:passed?null:flags.code??'CAPABILITY_MISSING',detail:{...flags.detail,commands:CODEX_COMMANDS.length,missingCommands}};
    }));
    // Every model and effort the router may select must exist in this binary's own bundled catalog.
    results.push(await guard('model-catalog',async()=>{
      const r=await c.runner({executable:c.executable,args:['--no-daemon','debug','models','--bundled'],cwd:c.scratch,timeoutMs:15000,signal:c.signal,isolatedCodexHome:true});
      let models:any[]=[];try{const parsed=JSON.parse(r.stdout);models=Array.isArray(parsed?.models)?parsed.models:[];}catch{}
      const efforts=new Map<string,string[]>(models.filter(m=>typeof m?.slug==='string').map(m=>[m.slug,(Array.isArray(m.supported_reasoning_levels)?m.supported_reasoning_levels:[]).map((l:any)=>typeof l==='string'?l:l?.effort)]));
      const routed=Object.entries(capabilities.codex.models);
      const missingModels=routed.filter(([slug])=>!efforts.has(slug)).length,missingEfforts=routed.filter(([slug,m])=>efforts.has(slug)&&m.efforts.some(e=>!efforts.get(slug)!.includes(e))).length;
      const passed=r.exitCode===0&&models.length>0&&missingModels===0&&missingEfforts===0;
      return {id:'model-catalog',passed,code:passed?null:r.exitCode!==0||!models.length?'CATALOG_UNREADABLE':'CATALOG_INCOMPATIBLE',
        detail:{bundledModels:models.length,routedModels:routed.length,missingModels,missingEfforts,unroutedModels:[...efforts.keys()].filter(s=>!Object.hasOwn(capabilities.codex.models,s)).length}};
    }));
    // Same flags and settings the tool-less adapter passes: strict config accepted, ChatGPT-only login, zero rendered tools.
    results.push(await guard('toolless-startup',async()=>{
      const config=structuredClone(c.config);config.executables.codex=c.executable;
      const startup=await c.startup(config,c.scratch,c.signal,c.runner,c.version);
      return {id:'toolless-startup',passed:startup.supported===true&&startup.toolsExposed===0,code:null,detail:{toolsExposed:startup.toolsExposed,inferenceRequests:startup.inferenceRequests}};
    }));
    // The R0 read-only-workspace MXC profile with its twelve file/network witnesses and token observation, on this binary.
    results.push(await guard('sandbox-baseline',async()=>{
      const {report}=await c.sandbox({pin:{version:c.version,sha256:c.sha256},evidence:'qualification-reports/sandbox',executable:c.executable});
      return {id:'sandbox-baseline',passed:report.passed===true&&report.observedBackend==='mxc',code:report.passed?null:(report.blockers[0]??'SANDBOX_UNVERIFIED').split(':')[0],
        detail:{probes:report.probes.length,probesPassed:report.probes.filter(p=>p.passed).length,backend:report.observedBackend,blockers:report.blockers.length,historyUnchanged:report.history.unchanged,evidence:report.run}};
    }));
    // The native surface: real toolchains inside the writable-workspace sandbox, then the real exec protocol end to end.
    const tools=await c.toolchain().catch(()=>null);
    results.push(await guard('workspace-sandbox',async():Promise<CheckResult>=>{
      if(!tools)return {id:'workspace-sandbox',passed:false,code:'TOOLCHAIN_UNAVAILABLE',detail:{}};
      const {report}=await c.workspaceSandbox({executable:c.executable,version:c.version,sha256:c.sha256,tools});
      return {id:'workspace-sandbox',passed:report.passed===true,code:report.passed?null:(report.blockers[0]??'SANDBOX_UNVERIFIED').split(':')[0],
        detail:{witnesses:report.witnesses.length,witnessesPassed:report.witnesses.filter(w=>w.passed).length,probes:report.probes.length,probesPassed:report.probes.filter(p=>p.passed).length,backend:report.observedBackend,evidence:report.run}};
    }));
    results.push(await guard('exec-rehearsal',async():Promise<CheckResult>=>{
      if(!tools)return {id:'exec-rehearsal',passed:false,code:'TOOLCHAIN_UNAVAILABLE',detail:{}};
      const {report}=await c.execRehearsal({executable:c.executable,version:c.version,sha256:c.sha256,tools});
      return {id:'exec-rehearsal',passed:report.passed===true,code:report.passed?null:(report.blockers[0]??'REHEARSAL_UNVERIFIED').split(':')[0],
        detail:{scenarios:report.scenarios.length,scenariosPassed:report.scenarios.filter(s=>s.passed).length,evidence:report.run}};
    }));
    return results;
  }
};
const CLAUDE_FLAGS=['--print','--restricted','--safe-mode','--no-chrome','--no-session-persistence','--disable-slash-commands',
  '--tools','--allowedTools','--disallowedTools','--strict-mcp-config','--mcp-config','--setting-sources','--settings',
  '--permission-mode','--permission-prompts','--model','--effort','--output-format','--verbose','--json-schema','--add-dir','--append-system-prompt'];
export const claudeQualifier:ProviderQualifier={
  provider:'claude',executable:config=>config.executables.claude,
  surfaces:{
    'toolless-exec':{unavailable:'no model-free tool-isolation check exists for this provider and its adapter has no accepted live run'},
    'native-exec':{unavailable:'no operating-system command sandbox on native Windows; Claude runs via native-readonly and native-worker-hosttool'},
    'native-readonly':{requires:['identity','cli-surface']},
    'native-worker-hosttool':{requires:['identity','cli-surface']},
    'r0-dynamic-tools':{unavailable:'not a surface of this provider'}},
  advisory:[],
  async checks(c){return [{id:'identity',passed:true,code:null,detail:{}},await helpCheck('cli-surface',c,['--help'],CLAUDE_FLAGS,false)];}
};
const AGY_FLAGS=['--print','--model','--effort','--settings','--output-format','--json-schema','--disable-slash-commands','--print-timeout','--add-dir'];
export const antigravityQualifier:ProviderQualifier={
  provider:'antigravity',executable:config=>config.executables.antigravity||AGY_PATH,
  surfaces:{
    'toolless-exec':{unavailable:'Antigravity uses the native-readonly and native-worker-hosttool surfaces'},
    'native-exec':{unavailable:'no operating-system command sandbox on native Windows; Antigravity runs via native-readonly and native-worker-hosttool'},
    'native-readonly':{requires:['identity','cli-surface']},
    'native-worker-hosttool':{requires:['identity','cli-surface']},
    'r0-dynamic-tools':{unavailable:'not a surface of this provider'}},
  advisory:[],
  async checks(c){return [{id:'identity',passed:true,code:null,detail:{}},
    await helpCheck('cli-surface',c,['--help'],AGY_FLAGS,false)];}
};
export const QUALIFIERS:Record<VersionedProvider,ProviderQualifier>={codex:codexQualifier,claude:claudeQualifier,antigravity:antigravityQualifier};

export interface QualifyOptions {
  project:string;config:Config;qualifier:ProviderQualifier;
  /** Defaults to the provider's configured installation. */
  executable?:string;
  /** false: evaluate and report only; the registry and the report directory are not written. */
  expected?:{version:string|null;sha256:string|null};
  record?:boolean;now?:Date;signal?:AbortSignal;
  runner?:typeof runProcess;startup?:typeof validateCodexStartup;sandbox?:typeof verifyR0Offline;
  workspaceSandbox?:typeof verifyWorkspaceSandbox;execRehearsal?:typeof rehearseNativeExec;toolchain?:()=>Promise<NativeToolchain|null>;
}
/** Runs one provider's checks on one executable and, when asked, records the outcome. Deterministic given its inputs. */
export async function qualifyProvider(options:QualifyOptions):Promise<QualificationReport> {
  const {project,config,qualifier}=options,runner=options.runner??runProcess,now=options.now??new Date(),executable=options.executable??qualifier.executable(config);
  fs.mkdirSync(path.join(project,'.cache'),{recursive:true});
  const scratch=fs.mkdtempSync(path.join(project,'.cache','qualify-'));
  const report:QualificationReport={kind:'provider-qualification',version:1,provider:qualifier.provider,cliVersion:null,sha256:null,startedAt:now.toISOString(),
    modelCalls:0,quotaPolls:0,networkRequests:0,level:'offline',checks:[],surfaces:[],outcome:'inconclusive',registryUpdated:false,reportFile:null};
  try{
    const observed=await observeExecutable(executable,scratch,{signal:options.signal,runner});
    report.cliVersion=observed.version;report.sha256=observed.sha256;
    if(!observed.version||!observed.sha256){
      report.checks.push({id:'identity',passed:false,code:'EXECUTABLE_UNAVAILABLE',detail:{}});
      report.surfaces=SURFACES.map(surface=>({surface,qualified:false,reason:'executable identity could not be established'}));
      return report;
    }
    if(options.expected&&(options.expected.version!==observed.version||options.expected.sha256!==observed.sha256)){
      report.checks=[{id:'identity',passed:false,code:'EXECUTABLE_CHANGED',detail:{}}];
      return report;
    }
    report.checks=await qualifier.checks({project,config,executable,version:observed.version,sha256:observed.sha256,scratch,signal:options.signal,runner,
      startup:options.startup??validateCodexStartup,sandbox:options.sandbox??verifyR0Offline,workspaceSandbox:options.workspaceSandbox??verifyWorkspaceSandbox,execRehearsal:options.execRehearsal??rehearseNativeExec,
      toolchain:options.toolchain??(()=>resolveNativeToolchain(project,scratch))});
    const passed=new Set(report.checks.filter(c=>c.passed).map(c=>c.id));
    report.surfaces=SURFACES.map(surface=>{
      const rule=qualifier.surfaces[surface];
      if('unavailable' in rule)return {surface,qualified:false,reason:rule.unavailable};
      const failed=rule.requires.filter(id=>!passed.has(id));
      return {surface,qualified:!failed.length,reason:failed.length?'failed checks: '+failed.join(', '):null};
    });
    const qualifiable=SURFACES.filter(s=>'requires' in qualifier.surfaces[s]),qualified=report.surfaces.filter(s=>s.qualified).map(s=>s.surface);
    // The identity could have changed while the checks ran (a self-updating installation). Then nothing is recorded.
    const after=await observeExecutable(executable,scratch,{signal:options.signal,runner});
    if(after.version!==observed.version||after.sha256!==observed.sha256){report.checks.push({id:'identity-stable',passed:false,code:'EXECUTABLE_CHANGED_DURING_QUALIFICATION',detail:{}});report.outcome='inconclusive';}
    else report.outcome=!qualifiable.length?'not-qualifiable':qualified.length?'qualified':'rejected';
    if(options.record!==false&&report.outcome!=='inconclusive'){
      const relative='qualification-reports/'+qualifier.provider+'/'+observed.version+'-'+observed.sha256.slice(0,12)+'-'+now.toISOString().replace(/[:.]/g,'')+'.json';
      report.reportFile=relative;
      if(report.outcome==='qualified'){recordQualification(project,qualifier.provider,{version:observed.version,sha256:observed.sha256,surfaces:qualified,level:'offline',qualifiedAt:now.toISOString(),evidence:relative});report.registryUpdated=true;}
      if(report.outcome==='rejected'){
        const failed=report.checks.filter(c=>!c.passed&&!qualifier.advisory.includes(c.id)).map(c=>c.id+(c.code?':'+c.code:''));
        recordRejection(project,qualifier.provider,{version:observed.version,sha256:observed.sha256,rejectedAt:now.toISOString(),reason:('failed checks: '+failed.join(', ')).slice(0,300)});report.registryUpdated=true;
      }
      const file=path.join(project,relative);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
    }
    return report;
  }finally{fs.rmSync(scratch,{recursive:true,force:true});}
}
