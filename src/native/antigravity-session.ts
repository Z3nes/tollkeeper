// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
/**
 * Host-controlled Antigravity CLI (`agy.exe`) session runner for native Reviewer, CEO, and Worker roles.
 *
 * Security model on native Windows (reusing the Claude host_run architecture):
 * - Antigravity NEVER receives shell/command, web, browser, subagent, workflow, or external MCP tools.
 * - Per-run `--settings` JSON written outside the workspace sets:
 *     - `allowNonWorkspaceAccess: false`, `toolPermission: "request-review"`, `enableTerminalSandbox: false`,
 *     - `useG1Credits: false`, `modelProvider: ""`, `disableSlashCommands: true`,
 *     - explicit `permissions.deny` rules (`command(*)`, `unsandboxed(*)`, `read_url(*)`, `execute_url(*)`,
 *       plus `write_file(*)` and `mcp(*)` for read-only Reviewer, `write_file(*)` for CEO, and
 *       `write_file(.git/)`, `write_file(.agents/)`, `write_file(.env)` for Worker).
 * - Because Antigravity loads workspace MCP servers from `<workspace>/.agents/mcp_config.json`, for Worker
 *   and CEO the Host temporarily writes a Host-only `mcp_config.json` exposing ONLY `host/host_run` (eagerly
 *   loaded so no external schema file read is needed), and removes/restores it in `finally` before Host
 *   manifest verification or diff generation.
 * - Every command for Worker and CEO runs exclusively through `host_run` -> `HostRunBroker` -> Codex MXC
 *   sandbox with network off.
 * - `AntigravityEventCollector` monitors `stream-json` in real time and fails closed on any disallowed tool,
 *   subagent spawn, or out-of-workspace file path.
 * - Subscription login only: Gemini/Google/ADC/Anthropic/OpenAI/cloud API-key env vars are stripped; user
 *   Antigravity config/credentials are never read or modified.
 */
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {PROJECT} from '../config.ts';
import type {CatalogEffort} from '../config.ts';
import {SafeError,cliEnvironment,inside,redact} from '../security.ts';
import {resolveProviderModelId,supportsEffort} from '../routing.ts';
import {emptyUsage} from '../types.ts';
import type {AntigravityProvider,Usage} from '../types.ts';
import type {FileChangeRecord,NativeOutcome,NativeSessionEvidence} from './exec-events.ts';
import {hostRunClientTimeoutMs,HostRunBroker} from './host-run.ts';
import type {HostRunExecutor,HostRunLedgerEntry,HostRunSessionSummary} from './host-run.ts';
import {buildManifest,manifestClean,removeTree} from './manifest.ts';
import {startNativeProcess} from './process.ts';
import {startProcessWatch} from './process-watch.ts';
import type {ProcessWatch} from './process-watch.ts';
import type {WorkspaceSandboxSpec} from './sandbox-profile.ts';
import type {NativeSessionResult,ProcessAssessment,ProcessObservation} from './session.ts';

export type AntigravityRoleProfile='review'|'ceo'|'workspace';

/** Prompt length threshold above which we switch from `--print <prompt>` to `--input-format stream-json` on stdin to avoid Windows' 32KB argv limit. */
export const AGY_INLINE_PROMPT_MAX_CHARS=24_000;

export const AGY_FILE_READ_TOOLS=new Set([
  'read_file','view_file','view_file_outline','view_code_item',
  'grep_search','find_by_name','list_dir','glob','codebase_search',
]);

export const AGY_FILE_WRITE_TOOLS=new Set([
  'write_file','write_to_file','edit_file','replace_file_content','multi_replace_file_content',
]);

export const AGY_SHELL_TOOLS=new Set([
  'run_command','command','bash','powershell','execute_command',
  'command_status','send_command_input','read_terminal',
]);

const AGY_MCP_HOST_RUN_TOOLS=new Set(['mcp_host_host_run','mcp__host__host_run']);

const AGY_STRIP_ENV_PATTERN=/^(?:GEMINI_API_KEY|GOOGLE_API_KEY|GOOGLE_APPLICATION_CREDENTIALS|GOOGLE_CLOUD_|GCLOUD_|CLOUDSDK_|AGY_ADC_AUTH|ANTHROPIC_|CLAUDE_API_|CLAUDE_CODE_USE_|OPENAI_|AWS_|VERTEX_|CLOUD_ML_REGION|BEDROCK_|FOUNDRY_|AZURE_OPENAI_)/i;

const FORBIDDEN_AGY_CHILDREN=new Set([
  'bash.exe','sh.exe','dash.exe','zsh.exe','cmd.exe','powershell.exe','pwsh.exe',
  'wsl.exe','git-bash.exe','git-cmd.exe',
  'wscript.exe','cscript.exe','mshta.exe','python.exe','python3.exe',
  'npm.exe','npx.exe','pnpm.exe','yarn.exe',
]);

/** Windows runtime/console helpers legitimately spawned by `agy.exe` and its bundled language server. */
const AGY_RUNTIME_HELPERS=new Set([
  'agy.exe',
  'language_server_windows_x64.exe',
  'language_server_windows_arm64.exe',
  'conhost.exe',
  'openconsole.exe',
  'rg.exe',
  'where.exe',
  'chcp.com',
]);

const AGY_PARENTS=new Set(['agy.exe','language_server_windows_x64.exe','language_server_windows_arm64.exe']);
const AGY_STARTUP_PROBES=new Set(['git.exe','reg.exe']);
const KNOWN_AGY_EVENTS=new Set(['init','step_update','result']);
const SESSION_ID_PATTERN=/^[0-9a-zA-Z_-]{6,120}$/;
const LIMITS={events:200_000,malformed:64,message:2000};

const sha=(text:string)=>createHash('sha256').update(text).digest('hex');
const num=(v:unknown):number|null=>typeof v==='number'&&Number.isFinite(v)&&v>=0?v:null;

export interface AntigravitySessionRequest {
  provider:AntigravityProvider;
  executable:string;
  /** Required for Worker and CEO sessions so `host_run` executes commands inside MXC. */
  codexExecutable?:string;
  model:string;
  effort:CatalogEffort;
  profile:AntigravityRoleProfile;
  sandbox:WorkspaceSandboxSpec;
  pathDirectories:string[];
  prompt:string;
  timeoutMs:number;
  signal:AbortSignal;
  /** Host-owned directory for per-run settings and schema files (must lie outside workspace). */
  configDir:string;
  /** CEO read-only inspection directories (mounted via `--add-dir`). */
  ceo?:{inspect:string[];forbidden:string[]};
  /** Optional JSON Schema for structured final output (`--json-schema`). */
  outputSchema?:Record<string,unknown>;
  /** Keep the unredacted final message up to this many bytes for a Host parser. */
  rawFinalMessageBytes?:number;
  /** Optional Host process watch script. */
  observeProcesses?:{script:string};
  /** Ledger callback for every `host_run` invocation (no full output). */
  onHostRun?:(entry:HostRunLedgerEntry)=>void;
  /** Optional callback when agy announces its conversation_id. */
  onSessionId?:(sessionId:string)=>void;
  /** Check workspace manifest before/after for read-only profile (default true for 'review'). */
  enforceReadOnlyManifest?:boolean;
  /** Optional overrides for offline tests. */
  hostRunLimits?:{maxCalls?:number;defaultTimeoutSec?:number;maxTimeoutSec?:number;modelOutputBytes?:number};
  hostRunExecutor?:HostRunExecutor;
  startProcess?:typeof startNativeProcess;
  mcpServerEntry?:string;
}

/**
 * Replaces Windows Git `...\cmd` shim entries on PATH with `...\mingw64\bin` (when present)
 * so any startup `git.exe` probe runs directly as a depth-1 child of `agy.exe` instead of
 * spawning a depth-2 `mingw64\bin\git.exe` grandchild via the `cmd\git.exe` wrapper shim.
 */
function preferDirectGitOnPath(pathValue:string):string {
  const parts=pathValue.split(';');
  const out:string[]=[];
  const seen=new Set<string>();
  for(const raw of parts){
    const trimmed=raw.trim();
    if(!trimmed)continue;
    let chosen=trimmed;
    const norm=trimmed.replace(/[\\/]+$/,'');
    if(/[\\/]git[\\/]cmd$/i.test(norm)){
      const gitRoot=path.dirname(norm);
      const directBin=path.join(gitRoot,'mingw64','bin');
      if(fs.existsSync(path.join(directBin,'git.exe'))){
        chosen=directBin;
      }
    }
    const key=chosen.toLowerCase();
    if(!seen.has(key)){seen.add(key);out.push(chosen);}
  }
  return out.join(';');
}

/**
 * Sanitized environment for `agy.exe`:
 * - Keeps opaque Windows subscription login paths (`USERPROFILE`/`APPDATA`/`LOCALAPPDATA`) via `cliEnvironment`
 *   without reading any Antigravity config or credential files.
 * - Strips all API-key / ADC / cloud-billing env vars (`GEMINI_API_KEY`, `GOOGLE_API_KEY`,
 *   `GOOGLE_APPLICATION_CREDENTIALS`, `AGY_ADC_AUTH`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, etc.).
 * - Applies hardened Git env identical to Claude sessions (`GIT_CONFIG_GLOBAL=NUL`, `GIT_CONFIG_NOSYSTEM=1`,
 *   `GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`, `GIT_CEILING_DIRECTORIES`).
 * - Resolves Git's direct `mingw64\bin` ahead of the `cmd\git.exe` shim on Windows so startup probes stay depth-1.
 */
export function antigravityEnvironment(tempDir:string,workspace?:string,extraEnv?:NodeJS.ProcessEnv):NodeJS.ProcessEnv {
  const windows=process.platform==='win32';
  const env:NodeJS.ProcessEnv={};
  for(const values of [cliEnvironment(tempDir),extraEnv??{}]){
    for(const [key,value] of Object.entries(values)){
      if(AGY_STRIP_ENV_PATTERN.test(key))continue;
      // Windows treats Path and PATH as one variable. Apply overrides before rewriting Git entries.
      env[windows&&key.toLowerCase()==='path'?'PATH':key]=value;
    }
  }
  if(windows&&env.PATH){
    env.PATH=preferDirectGitOnPath(env.PATH);
  }
  env.TEMP=tempDir;
  env.TMP=tempDir;
  env.NO_COLOR='1';
  env.GIT_CONFIG_GLOBAL='NUL';
  env.GIT_CONFIG_NOSYSTEM='1';
  env.GIT_TERMINAL_PROMPT='0';
  env.GIT_OPTIONAL_LOCKS='0';
  if(workspace){
    env.GIT_CEILING_DIRECTORIES=path.dirname(path.resolve(workspace));
  }
  return env;
}

/**
 * Builds per-run session-only `--settings` JSON using ONLY keys documented in `agy` 1.5.14
 * (`antigravity.google/docs/cli/reference.md` and `permissions.md`).
 */
export function buildAntigravitySettings(profile:AntigravityRoleProfile,disableHostRun=false):Record<string,unknown> {
  const allow=profile==='review'||disableHostRun?[]:['mcp(host/host_run)'];
  const deny:string[]=[
    'command(*)',
    'unsandboxed(*)',
    'read_url(*)',
    'execute_url(*)',
    ...(profile==='workspace'
      ?['write_file(.git/)','write_file(.agents/)','write_file(.env)']
      :['write_file(*)']),
    ...(profile==='review'||disableHostRun?['mcp(*)']:[]),
  ];
  return {
    agentMode:profile==='workspace'?'accept-edits':'',
    toolPermission:'request-review',
    allowNonWorkspaceAccess:false,
    enableTerminalSandbox:false,
    useG1Credits:false,
    modelProvider:'',
    disableSlashCommands:true,
    artifactReviewPolicy:'asks-for-review',
    notifications:false,
    showTips:false,
    showFeedbackSurvey:false,
    permissions:{
      allow,
      ask:[],
      deny,
    },
  };
}

/**
 * Builds `<workspace>/.agents/mcp_config.json` exposing ONLY the Host's `host_run` MCP tool
 * with `eager: true` so the model calls `mcp_host_host_run` directly without needing to read
 * schema files outside the workspace.
 */
export function buildAntigravityMcpConfig(
  connection:{port:number;token:string}|null,
  mcpServerEntry:string=path.join(PROJECT,'src','native','host-run-mcp.ts'),
  ue5=false,
):Record<string,unknown> {
  if(!connection)return {mcpServers:{}};
  return {
    mcpServers:{
      host:{
        command:process.execPath,
        args:['--disable-warning=ExperimentalWarning',mcpServerEntry],
        env:{
          HOST_RUN_PORT:String(connection.port),
          HOST_RUN_TOKEN:connection.token,
          HOST_RUN_TIMEOUT_MS:String(hostRunClientTimeoutMs(ue5)),
        },
        enabledTools:['host_run'],
        tools:{
          host_run:{eager:true},
        },
        timeoutSeconds:Math.ceil(hostRunClientTimeoutMs(ue5)/1000),
      },
    },
  };
}

export interface AntigravityArgsOptions {
  provider:AntigravityProvider;
  model:string;
  effort:CatalogEffort;
  profile:AntigravityRoleProfile;
  prompt:string;
  timeoutMs:number;
  settingsFile:string;
  readDirs?:string[];
  outputSchemaFile?:string;
}

/** Builds exact `agy.exe` arguments using only flags verified against installed `agy.exe --help`. */
export function antigravitySessionArgs(options:AntigravityArgsOptions):{args:string[];stdinInput?:string} {
  if(options.effort!=='n/a'&&!supportsEffort(options.provider,options.model,options.effort)){
    throw new SafeError('EFFORT_UNSUPPORTED',t("errors.EFFORT_UNSUPPORTED", { p0: options.model, p1: options.effort }));
  }
  const cliModel=resolveProviderModelId(options.provider,options.model,options.effort);
  const useStdinStream=options.prompt.length>AGY_INLINE_PROMPT_MAX_CHARS;
  const timeoutSec=Math.max(1,Math.ceil(options.timeoutMs/1000));
  const args:string[]=[
    ...(useStdinStream
      ?['--input-format','stream-json']
      :['--print',options.prompt]),
    '--model',cliModel,
    ...(options.effort!=='n/a'&&cliModel===options.model?['--effort',options.effort]:[]),
    ...(options.profile==='workspace'?['--mode','accept-edits']:[]),
    '--output-format','stream-json',
    '--disable-slash-commands',
    '--print-timeout',`${timeoutSec}s`,
    '--settings',options.settingsFile,
  ];
  for(const dir of options.readDirs??[]){
    args.push('--add-dir',path.resolve(dir));
  }
  if(options.outputSchemaFile){
    args.push('--json-schema',options.outputSchemaFile);
  }
  return useStdinStream
    ?{args,stdinInput:JSON.stringify({event:'user',message:{content:options.prompt}})+'\n'}
    :{args};
}

export interface AntigravityProcessPolicyOptions {
  allowMcp:boolean;
  /** Registered OS PIDs of our authenticated host-run-mcp server process(es). */
  mcpPids?:readonly number[]|ReadonlySet<number>;
  /** True if any shell/command tool appeared in stream-json (disables startup probe allowlist). */
  sawShellToolUse?:boolean;
}

/**
 * Provider-aware process policy for Antigravity (`agy.exe`) sessions:
 * - Allowed unsandboxed: the `agy.exe` runtime tree we started (`agy.exe`, its bundled language server,
 *   console host, ripgrep/where helpers), direct startup `git.exe`/`reg.exe` probes while no shell tool
 *   occurred, and our authenticated `host-run-mcp` `node.exe` process (never for read-only Reviewer).
 * - Commands via `host_run` execute inside MXC (`isSandboxed && isAppContainer`).
 * - Everything else fails closed in `unexpectedUnsandboxed`.
 */
export function assessAntigravityProcesses(
  processes:ProcessObservation[],
  options:boolean|AntigravityProcessPolicyOptions,
):ProcessAssessment {
  const opts:AntigravityProcessPolicyOptions=typeof options==='boolean'?{allowMcp:options}:options;
  const mcpPidSet=new Set<number>(opts.mcpPids?Array.from(opts.mcpPids):[]);
  const images=new Set<string>();
  const result:ProcessAssessment={observed:processes.length,sandboxed:0,hostSide:0,unread:0,unexpectedUnsandboxed:[],observedImages:[]};
  let fallbackMcpNodes=0;

  for(const p of processes){
    const image=String(p.image).toLowerCase();
    const parent=String(p.parentImage).toLowerCase();
    if(image)images.add(image);
    if(!p.queryOk){result.unread++;continue;}
    if(p.isSandboxed&&p.isAppContainer){result.sandboxed++;continue;}
    if(FORBIDDEN_AGY_CHILDREN.has(image)){
      if(!result.unexpectedUnsandboxed.includes(image))result.unexpectedUnsandboxed.push(image);
      continue;
    }
    // Narrow startup-probe allowlist (same pattern as Claude): direct child of the root agy.exe only
    // (`depth === 1 && parent === 'agy.exe'`), never grandchildren or children of host-run-mcp, and only
    // while no command/shell tool event occurred.
    if(AGY_STARTUP_PROBES.has(image)){
      if(!opts.sawShellToolUse&&p.depth===1&&parent==='agy.exe'){
        result.hostSide++;continue;
      }
      if(!result.unexpectedUnsandboxed.includes(image))result.unexpectedUnsandboxed.push(image);
      continue;
    }
    if(image==='conhost.exe'||image==='openconsole.exe'){
      result.hostSide++;continue;
    }
    if(AGY_RUNTIME_HELPERS.has(image)&&(image==='agy.exe'||AGY_PARENTS.has(parent))){
      result.hostSide++;continue;
    }
    // Our host-run-mcp server process (spawned by agy.exe or its Language Server; never allowed for Reviewer).
    if(image==='node.exe'&&opts.allowMcp&&AGY_PARENTS.has(parent)){
      if(mcpPidSet.size>0){
        if(p.pid!==undefined&&mcpPidSet.has(p.pid)){result.hostSide++;continue;}
      }else if(p.depth<=2&&fallbackMcpNodes===0){
        fallbackMcpNodes++;result.hostSide++;continue;
      }
    }
    if(!result.unexpectedUnsandboxed.includes(image))result.unexpectedUnsandboxed.push(image);
  }
  result.observedImages=[...images].sort();
  return result;
}

function isInsideAny(candidate:string,roots:string[]):boolean {
  const resolved=path.resolve(candidate);
  return roots.some(r=>inside(r,resolved));
}

function insideForbiddenWorkspaceSubdir(workspace:string,resolved:string):boolean {
  const rel=path.relative(path.resolve(workspace),path.resolve(resolved)).replaceAll('\\','/').toLowerCase();
  return rel==='.git'||rel.startsWith('.git/')||rel==='.agents'||rel.startsWith('.agents/');
}

function extractAgyPathCandidates(params:unknown):string[] {
  if(!params||typeof params!=='object'||Array.isArray(params))return [];
  const obj=params as Record<string,unknown>;
  const keys=[
    'Path','path','file_path','FilePath','TargetFile','target_file',
    'AbsolutePath','absolute_path','DirectoryPath','directory_path','directory','dir',
    'SearchPath','search_path','SearchDirectory','search_directory','Cwd','cwd',
  ];
  const out:string[]=[];
  for(const key of keys){
    const v=obj[key];
    if(typeof v==='string'&&v.trim())out.push(v.trim());
  }
  return out;
}

export interface AntigravityCollectorOptions {
  workspace:string;
  profile:AntigravityRoleProfile;
  readDirs?:string[];
  rawFinalMessageBytes?:number;
}

export class AntigravityEventCollector {
  private readonly workspace:string;
  private readonly profile:AntigravityRoleProfile;
  private readonly readRoots:string[];
  private readonly rawLimit:number;

  private sessionId:string|null=null;
  private sawTurn=false;
  private completed=false;
  private resultError=false;
  private resultStatus:string|null=null;
  private usage:Usage=emptyUsage();
  private usageReported=false;
  private toolUseCounts:Record<string,number>={};
  private seenToolSteps=new Set<number>();
  private fileChanges:FileChangeRecord[]=[];
  private agentMessages=0;
  private textBuffer='';
  private finalMessage:string|null=null;
  private rawFinal:string|null=null;
  private events=0;
  private eventCounts:Record<string,number>={};
  private unknownEvents=0;
  private malformed=0;
  private sawShellTool=false;
  private errorDetail:string|null=null;
  private broken:string|null=null;

  constructor(options:AntigravityCollectorOptions){
    this.workspace=path.resolve(options.workspace);
    this.profile=options.profile;
    this.readRoots=[this.workspace,...(options.readDirs??[]).map(d=>path.resolve(d))];
    this.rawLimit=options.rawFinalMessageBytes??0;
  }

  get thread():string|null {return this.sessionId;}
  get rawFinalMessage():string|null {return this.rawFinal;}
  get tools():Record<string,number> {return {...this.toolUseCounts};}
  get sawShellToolUse():boolean {return this.sawShellTool;}

  private fail(code:string):never {
    this.broken=code;
    throw new SafeError(code,t("antigravitySession.1", { p0: code }));
  }

  line(text:string):void {
    if(this.broken||!text.trim())return;
    if(++this.events>LIMITS.events)this.fail('EVENT_LIMIT');
    let event:any;
    try{event=JSON.parse(text);}catch{event=null;}
    if(!event||typeof event!=='object'||Array.isArray(event)||typeof event.event!=='string'){
      if(++this.malformed>LIMITS.malformed)this.fail('MALFORMED_STREAM');
      return;
    }
    const kind=KNOWN_AGY_EVENTS.has(event.event)?event.event:'unknown';
    this.eventCounts[kind]=(this.eventCounts[kind]??0)+1;
    if(kind==='unknown'){this.unknownEvents++;return;}

    if(kind==='init'){
      const convId=event.conversation_id;
      if(typeof convId==='string'&&SESSION_ID_PATTERN.test(convId)){
        if(this.sessionId!==null&&this.sessionId!==convId)this.fail('SESSION_ID_CHANGED');
        this.sessionId=convId;
      }
      return;
    }

    if(kind==='step_update'){
      const step=event.step_update;
      if(!step||typeof step!=='object')return;
      this.sawTurn=true;
      if(typeof step.conversation_id==='string'&&SESSION_ID_PATTERN.test(step.conversation_id)){
        if(this.sessionId!==null&&this.sessionId!==step.conversation_id)this.fail('SESSION_ID_CHANGED');
        this.sessionId=step.conversation_id;
      }
      if(step.subagent_info||step.step_type==='subagent'){
        this.fail('ANTIGRAVITY_TOOL_DISALLOWED');
      }
      if(step.step_type==='tool'){
        this.handleToolStep(step);
        return;
      }
      if(step.step_type==='agent_response'&&typeof step.text_delta==='string'){
        this.textBuffer+=step.text_delta;
        if(step.state==='DONE'){
          this.agentMessages++;
          this.finalMessage=redact(this.textBuffer).slice(0,LIMITS.message);
          if(this.rawLimit>0&&Buffer.byteLength(this.textBuffer,'utf8')<=this.rawLimit){
            this.rawFinal=this.textBuffer;
          }
        }
      }
      return;
    }

    if(kind==='result'){
      const r=event.result;
      if(!r||typeof r!=='object'){this.resultError=true;this.completed=true;return;}
      if(typeof r.conversation_id==='string'&&SESSION_ID_PATTERN.test(r.conversation_id)){
        if(this.sessionId!==null&&this.sessionId!==r.conversation_id)this.fail('SESSION_ID_CHANGED');
        this.sessionId=r.conversation_id;
      }
      this.resultStatus=typeof r.status==='string'?r.status:'ERROR';
      if(this.resultStatus!=='SUCCESS'){
        this.resultError=true;
        const errMsg=typeof r.error==='string'?r.error:typeof r.error?.message==='string'?r.error.message:typeof r.message==='string'?r.message:typeof r.response==='string'?r.response:null;
        if(errMsg)this.errorDetail=redact(errMsg).slice(0,300);
      }
      const u=r.usage;
      if(u&&typeof u==='object'){
        this.usage={
          inputTokens:num(u.input_tokens),
          outputTokens:num(u.output_tokens),
          cachedInputTokens:num(u.cache_read_tokens),
          cacheCreationTokens:null,
          reasoningTokens:num(u.thinking_tokens),
          costUsd:null,
          source:'cli',
        };
        this.usageReported=num(u.input_tokens)!==null&&num(u.output_tokens)!==null;
      }
      if(r.structured_output!==undefined&&r.structured_output!==null){
        const serialized=JSON.stringify(r.structured_output);
        this.finalMessage=redact(serialized).slice(0,LIMITS.message);
        if(this.rawLimit>0){
          this.rawFinal=Buffer.byteLength(serialized,'utf8')<=this.rawLimit?serialized:null;
        }
      }else if(typeof r.response==='string'&&r.response.trim()){
        this.finalMessage=redact(r.response).slice(0,LIMITS.message);
        if(this.rawLimit>0){
          this.rawFinal=Buffer.byteLength(r.response,'utf8')<=this.rawLimit?r.response:null;
        }
      }
      this.completed=true;
    }
  }

  private handleToolStep(step:any):void {
    const rawName=typeof step.tool_name==='string'&&step.tool_name
      ?step.tool_name
      :(typeof step.tool_info?.name==='string'?step.tool_info.name:'');
    const name=rawName.trim().toLowerCase();
    if(!name)this.fail('ANTIGRAVITY_TOOL_DISALLOWED');

    if(AGY_SHELL_TOOLS.has(name)){
      this.sawShellTool=true;
      this.fail('ANTIGRAVITY_TOOL_DISALLOWED');
    }

    const params=step.tool_info?.parameters;
    let countedName=name;

    if(AGY_MCP_HOST_RUN_TOOLS.has(name)){
      if(this.profile==='review')this.fail('ANTIGRAVITY_TOOL_DISALLOWED');
      countedName='mcp_host_host_run';
    }else if(name==='call_mcp_tool'){
      if(this.profile==='review')this.fail('ANTIGRAVITY_TOOL_DISALLOWED');
      const server=String(params?.ServerName??params?.server_name??'').trim();
      const tool=String(params?.ToolName??params?.tool_name??'').trim();
      if(server!=='host'||tool!=='host_run'){
        this.fail('ANTIGRAVITY_TOOL_DISALLOWED');
      }
      countedName='mcp_host_host_run';
    }else if(AGY_FILE_WRITE_TOOLS.has(name)){
      if(this.profile!=='workspace')this.fail('ANTIGRAVITY_TOOL_DISALLOWED');
      const candidates=extractAgyPathCandidates(params);
      const changes:{path:string;kind:string}[]=[];
      for(const candidate of candidates){
        const resolved=path.resolve(this.workspace,candidate);
        if(!inside(this.workspace,resolved)||insideForbiddenWorkspaceSubdir(this.workspace,resolved)){
          this.fail('ANTIGRAVITY_EDIT_OUTSIDE_WORKSPACE');
        }
        const rel=path.relative(this.workspace,resolved).replaceAll('\\','/');
        changes.push({path:rel.slice(0,400),kind:name.includes('write')?'write':'update'});
      }
      if(step.state==='DONE'&&changes.length){
        this.fileChanges.push({
          id:'fc_'+String(step.step_index??this.fileChanges.length),
          status:'completed',
          completed:true,
          changes,
          outsideWorkspace:0,
        });
      }
    }else if(AGY_FILE_READ_TOOLS.has(name)){
      const candidates=extractAgyPathCandidates(params);
      for(const candidate of candidates){
        const resolved=path.resolve(this.workspace,candidate);
        if(!isInsideAny(resolved,this.readRoots)){
          this.fail('ANTIGRAVITY_PATH_OUTSIDE_WORKSPACE');
        }
      }
    }else{
      this.fail('ANTIGRAVITY_TOOL_DISALLOWED');
    }

    const stepIndex=typeof step.step_index==='number'&&Number.isInteger(step.step_index)?step.step_index:null;
    if(stepIndex===null||!this.seenToolSteps.has(stepIndex)){
      if(stepIndex!==null)this.seenToolSteps.add(stepIndex);
      this.toolUseCounts[countedName]=(this.toolUseCounts[countedName]??0)+1;
    }
  }

  finish(exitCode:number|null,processFailure:string|null):NativeSessionEvidence {
    const reasons:string[]=[];
    if(this.broken)reasons.push(this.broken);
    if(processFailure&&processFailure!==this.broken)reasons.push(processFailure);
    if(!this.completed)reasons.push('ANTIGRAVITY_RESULT_MISSING');
    if(this.resultError){
      reasons.push(this.resultStatus==='CANCELED'||this.resultStatus==='INTERRUPTED'?'CANCELLED':'ANTIGRAVITY_RESULT_ERROR');
    }
    if(exitCode!==0)reasons.push('EXIT_NONZERO');
    const interrupted=processFailure==='CANCELLED'||processFailure==='TIMEOUT'||this.resultStatus==='CANCELED'||this.resultStatus==='INTERRUPTED';
    const outcome:NativeOutcome=reasons.length===0?'completed':interrupted?'interrupted':this.resultError&&!this.broken&&!processFailure?'failed':'incomplete';
    return {
      outcome,
      reasons:[...new Set(reasons)],
      threadId:this.sessionId,
      turnsStarted:this.sawTurn||this.completed&&!this.resultError?1:0,
      turnsCompleted:this.completed&&!this.resultError?1:0,
      turnsFailed:this.resultError?1:0,
      usage:this.usage,
      usageReported:this.usageReported,
      commands:[],
      fileChanges:this.fileChanges,
      agentMessages:this.agentMessages,
      finalMessage:this.finalMessage,
      events:this.events,
      eventCounts:{...this.eventCounts},
      unknownEvents:this.unknownEvents,
      unknownItems:0,
      transientErrors:0,
      errorItems:this.resultError?1:0,
      malformedLines:this.malformed,
      itemsOpen:0,
      exitCode,
      processFailure,
      ...(this.errorDetail?{errorDetail:this.errorDetail}:{}),
    };
  }
}

const manifestDigest=(dir:string)=>{
  const m=buildManifest(dir);
  return {clean:manifestClean(m),hash:sha(JSON.stringify({files:m.files,gitState:m.gitState,dependencyState:m.dependencyState,excludedSecrets:m.excludedSecrets}))};
};

interface WorkspaceMcpMount {
  restore:()=>void;
}

/**
 * Temporarily mounts `<workspace>/.agents/mcp_config.json` with ONLY the Host's `host_run` server,
 * and restores/cleans it up cleanly when the session ends (so it never leaks into Host verification or delivery.patch).
 */
function mountWorkspaceMcpConfig(workspace:string,configObj:Record<string,unknown>):WorkspaceMcpMount {
  const agentsDir=path.join(workspace,'.agents');
  const mcpFile=path.join(agentsDir,'mcp_config.json');
  const hadAgentsDir=fs.existsSync(agentsDir);
  const hadMcpFile=fs.existsSync(mcpFile);
  const priorBytes=hadMcpFile?fs.readFileSync(mcpFile):null;
  fs.mkdirSync(agentsDir,{recursive:true});
  fs.writeFileSync(mcpFile,JSON.stringify(configObj,null,2)+'\n','utf8');
  return {
    restore:()=>{
      try{
        if(hadMcpFile&&priorBytes!==null){
          fs.writeFileSync(mcpFile,priorBytes);
        }else if(fs.existsSync(mcpFile)){
          fs.unlinkSync(mcpFile);
        }
        if(!hadAgentsDir&&fs.existsSync(agentsDir)){
          const remaining=fs.readdirSync(agentsDir);
          if(remaining.length===0)fs.rmdirSync(agentsDir);
        }
      }catch{/* ignore cleanup errors */}
    },
  };
}

export async function runAntigravitySession(request:AntigravitySessionRequest):Promise<NativeSessionResult> {
  if(request.signal.aborted)throw new SafeError('CANCELLED',t("errors.CANCELLED"));
  if(!Number.isInteger(request.timeoutMs)||request.timeoutMs<1000||request.timeoutMs>4*3600000)
    throw new SafeError('TIMEOUT_INVALID',t("errors.TIMEOUT_INVALID"));
  const workspace=path.resolve(request.sandbox.workspace);
  if(!fs.statSync(workspace,{throwIfNoEntry:false})?.isDirectory())throw new SafeError('PATH_DENIED',t("errors.PATH_DENIED.2"));
  const configDir=path.resolve(request.configDir);
  if(inside(workspace,configDir)||inside(configDir,workspace))
    throw new SafeError('PATH_DENIED',t("errors.PATH_DENIED.3"));

  const disabledHostRun=request.sandbox.ue5HostBuild===true;
  const needsHostRun=request.profile!=='review'&&!disabledHostRun;
  if(needsHostRun&&!request.codexExecutable&&!request.hostRunExecutor){
    throw new SafeError('HOST_RUN_SANDBOX_REQUIRED',t("errors.HOST_RUN_SANDBOX_REQUIRED"));
  }

  const readOnlyCheck=request.enforceReadOnlyManifest??(request.profile==='review');
  const beforeReadOnly=readOnlyCheck?manifestDigest(workspace):null;
  const readDirs=request.profile==='ceo'?(request.ceo?.inspect??[]):[];

  fs.mkdirSync(configDir,{recursive:true});
  const tempDir=path.join(request.sandbox.scratch,'temp');
  fs.mkdirSync(tempDir,{recursive:true});

  const started=Date.now();
  const timeoutController=new AbortController();
  const signal=AbortSignal.any([request.signal,timeoutController.signal]);

  let broker:HostRunBroker|null=null;
  let mcpMount:WorkspaceMcpMount|null=null;
  let observer:ProcessWatch|undefined;
  let session:ReturnType<typeof startNativeProcess>|undefined;
  let observationFailure:string|null=null;
  const deadlineTimer=setTimeout(()=>{timeoutController.abort();session?.stop('TIMEOUT');},request.timeoutMs);
  deadlineTimer.unref();

  const collector=new AntigravityEventCollector({
    workspace,
    profile:request.profile,
    readDirs,
    rawFinalMessageBytes:request.rawFinalMessageBytes,
  });

  try{
    let connection:{port:number;token:string}|null=null;
    if(needsHostRun){
      broker=new HostRunBroker({
        codexExecutable:request.codexExecutable??'',
        profile:request.profile==='ceo'?'ceo':'workspace',
        sandbox:request.sandbox,
        ceo:request.ceo,
        pathDirectories:request.pathDirectories,
        signal,
        onRecord:request.onHostRun,
        executor:request.hostRunExecutor,
        ...request.hostRunLimits,
      });
      connection=await broker.start();
      mcpMount=mountWorkspaceMcpConfig(workspace,buildAntigravityMcpConfig(connection,request.mcpServerEntry,request.sandbox.ue5));
    }

    const settingsFile=path.join(configDir,'agy-settings.json');
    fs.writeFileSync(settingsFile,JSON.stringify(buildAntigravitySettings(request.profile,disabledHostRun),null,2)+'\n',{flag:'wx'});

    let outputSchemaFile:string|undefined;
    if(request.outputSchema){
      outputSchemaFile=path.join(configDir,'agy-schema.json');
      fs.writeFileSync(outputSchemaFile,JSON.stringify(request.outputSchema,null,2)+'\n',{flag:'wx'});
    }

    const {args,stdinInput}=antigravitySessionArgs({
      provider:request.provider,
      model:request.model,
      effort:request.effort,
      profile:request.profile,
      prompt:request.prompt,
      timeoutMs:request.timeoutMs,
      settingsFile,
      readDirs,
      outputSchemaFile,
    });

    if(request.observeProcesses){
      observer=await startProcessWatch({
        script:request.observeProcesses.script,
        scratch:request.sandbox.scratch,
        writableRoots:[request.sandbox.workspace,request.sandbox.scratch],
        signal,
        timeoutMs:request.timeoutMs,
      });
    }

    let release!:()=>void;
    const inputReady=new Promise<void>(r=>release=r);
    let announced=false;
    const mark=observer?.spawnMark()??0;
    const spawnFn=request.startProcess??startNativeProcess;
    session=spawnFn({
      executable:request.executable,
      args,
      cwd:workspace,
      env:antigravityEnvironment(tempDir,workspace),
      signal,
      ...(stdinInput!==undefined?{input:stdinInput,deferInput:inputReady}:{}),
      onLine:line=>{
        collector.line(line);
        if(!announced&&collector.thread){
          announced=true;
          request.onSessionId?.(collector.thread);
        }
      },
    });

    const running=session;
    if(observer){
      void observer.failed.then(e=>{observationFailure??=e.code;running.stop(e.code);});
      try{
        if(!session.pid)throw new SafeError('PROCESS_WATCH_BIND',t("errors.PROCESS_WATCH_BIND"));
        await Promise.race([
          observer.bind(session.pid,mark),
          session.completion.then(()=>{throw new SafeError('PROCESS_WATCH_BIND',t("errors.PROCESS_WATCH_BIND.2"));}),
        ]);
      }catch(e){
        observationFailure=e instanceof SafeError?e.code:'PROCESS_WATCH_FAILED';
        session.stop(observationFailure);
      }
    }

    if(!observationFailure)release();
    const procResult=await session.completion;

    // Restore/remove temporary workspace MCP config BEFORE read-only manifest checks and before returning.
    mcpMount?.restore();
    mcpMount=null;

    let processes:ProcessObservation[]|null=null;
    if(observer&&!observationFailure){
      try{
        const rows=await observer.finish();
        const images=new Map(rows.map(p=>[p.pid+':'+p.createdFileTime,p.image]));
        processes=rows.map(p=>({
          pid:p.pid,
          image:p.image.slice(0,80),
          depth:p.depth,
          firstSeenMs:p.firstSeenMs,
          queryOk:p.queryOk,
          isAppContainer:p.isAppContainer,
          isSandboxed:p.isSandboxed,
          error:p.error,
          parentImage:(p.parent===session!.pid?'agy.exe':images.get(p.parent+':'+p.parentCreatedFileTime)??'unknown').slice(0,80),
        }));
      }catch(e){
        observationFailure=e instanceof SafeError?e.code:'PROCESS_WATCH_FAILED';
      }
    }

    const hostRunSummary:HostRunSessionSummary|undefined=broker?.summary();
    const mcpPids=broker?.registeredMcpPids();
    let failure=procResult.failure??observationFailure;
    let readOnlyUnchanged:boolean|undefined;
    if(beforeReadOnly){
      const after=manifestDigest(workspace);
      readOnlyUnchanged=after.clean&&after.hash===beforeReadOnly.hash;
      if(!readOnlyUnchanged&&!failure)failure='ANTIGRAVITY_READONLY_MODIFIED_WORKSPACE';
    }

    const evidence=collector.finish(procResult.exitCode,failure);
    if(hostRunSummary){
      evidence.commands=hostRunSummary.records.map(r=>({
        id:'host_run_'+r.index,
        commandSha256:sha(r.command),
        status:r.failure?'failed':r.exitCode===0?'completed':'failed',
        exitCode:r.exitCode,
        outputBytes:Buffer.byteLength(r.outputTail,'utf8'),
        completed:r.failure===null,
      }));
    }

    return {
      provider:request.provider,
      evidence,
      durationMs:Date.now()-started,
      closed:procResult.closed,
      processes,
      toolUseCounts:collector.tools,
      sawShellToolUse:collector.sawShellToolUse,
      ...(hostRunSummary?{hostRun:hostRunSummary}:{}),
      ...(mcpPids?.length?{mcpPids}:{}),
      ...(readOnlyUnchanged!==undefined?{readOnlyUnchanged}:{}),
      ...(request.rawFinalMessageBytes?{rawFinalMessage:collector.rawFinalMessage}:{}),
    };
  }finally{
    clearTimeout(deadlineTimer);
    if(session){session.stop('CANCELLED');await session.completion;}
    mcpMount?.restore();
    await observer?.dispose();
    await broker?.close();
    try{if(fs.existsSync(configDir))removeTree(configDir);}catch{}
  }
}
