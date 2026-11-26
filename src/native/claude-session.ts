// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
/**
 * Shared Host-controlled Claude Code session runner for native Reviewer, CEO, and Worker roles.
 *
 * Security model on native Windows (without WSL2):
 * - Claude NEVER receives Bash, PowerShell, WebFetch, WebSearch, NotebookEdit, or external MCP servers.
 * - `--restricted` removes built-in command/code tools, ignores user/project/local settings, confines
 *   file tools to the working directories (`cwd` + `--add-dir`), and refuses `bypassPermissions`.
 * - Per-run `--settings` and `--mcp-config` files are written by the Host outside the workspace.
 * - Every command for Worker (and CEO experiments) runs through the Host's `host_run` MCP tool,
 *   which forwards to `HostRunBroker` and executes inside Codex's MXC OS sandbox with network off.
 * - `ClaudeEventCollector` monitors `stream-json` in real time and fails closed on any disallowed tool,
 *   out-of-workspace path argument, or permission prompt.
 * - Subscription login only: `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` and related API/cloud keys
 *   are stripped from the child environment; user Claude config/credentials are never read or modified.
 */
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {PROJECT} from '../config.ts';
import type {CatalogEffort} from '../config.ts';
import {SafeError,cliEnvironment,inside,redact} from '../security.ts';
import {supportsEffort} from '../routing.ts';
import {emptyUsage} from '../types.ts';
import type {Usage} from '../types.ts';
import type {FileChangeRecord,NativeOutcome,NativeSessionEvidence} from './exec-events.ts';
import {hostRunClientTimeoutMs,HostRunBroker} from './host-run.ts';
import type {HostRunExecutor,HostRunLedgerEntry,HostRunSessionSummary} from './host-run.ts';
import {buildManifest,manifestClean,removeTree} from './manifest.ts';
import {startNativeProcess} from './process.ts';
import {startProcessWatch} from './process-watch.ts';
import type {ProcessWatch} from './process-watch.ts';
import type {WorkspaceSandboxSpec} from './sandbox-profile.ts';
import type {NativeSessionResult,ProcessAssessment,ProcessObservation} from './session.ts';

export type ClaudeRoleProfile='review'|'ceo'|'workspace';

export const ALWAYS_DENIED_TOOLS=[
  'Bash','PowerShell','WebFetch','WebSearch','NotebookEdit',
  'Agent','Task','TodoWrite','TodoRead','Skill',
  'EnterPlanMode','ExitPlanMode','AskUserQuestion','SendUserMessage',
] as const;

export const CLAUDE_ROLE_BUILTIN_TOOLS:Record<ClaudeRoleProfile,readonly string[]>={
  review:['Read','Grep','Glob'],
  ceo:['Read','Grep','Glob'],
  workspace:['Read','Grep','Glob','Edit','Write'],
};

const FILE_READ_TOOLS=new Set(['Read','Grep','Glob']);
const FILE_WRITE_TOOLS=new Set(['Edit','Write']);
const SHELL_TOOL_NAMES=new Set(['Bash','PowerShell']);
const MCP_HOST_RUN_TOOL='mcp__host__host_run';
const STRUCTURED_OUTPUT_TOOL='StructuredOutput';

const STRIP_ENV_PATTERN=/^(?:ANTHROPIC_|CLAUDE_API_|CLAUDE_CODE_USE_|OPENAI_|AWS_|GOOGLE_APPLICATION_CREDENTIALS|VERTEX_|CLOUD_ML_REGION|BEDROCK_|FOUNDRY_)/i;

const FORBIDDEN_CLAUDE_CHILDREN=new Set([
  'bash.exe','sh.exe','dash.exe','zsh.exe','cmd.exe','powershell.exe','pwsh.exe',
  'wsl.exe','git-bash.exe','git-cmd.exe',
  'wscript.exe','cscript.exe','mshta.exe','python.exe','python3.exe',
  'npm.exe','npx.exe','pnpm.exe','yarn.exe',
]);

/** Windows runtime/console helpers legitimately spawned by Claude Code itself (non-shell, non-user-code). */
const CLAUDE_RUNTIME_HELPERS=new Set([
  'claude.exe','conhost.exe','openconsole.exe','rg.exe','where.exe','cygpath.exe','chcp.com',
]);

/**
 * Narrow startup-probe allowlist for Claude Code on Windows:
 * `git.exe` (startup git status context probe) and `reg.exe` (Windows registry probe) are permitted
 * ONLY as direct children of the root `claude.exe` we started (`depth === 1 && parentImage === 'claude.exe'`)
 * and ONLY while no Bash/PowerShell `tool_use` has occurred. Deeper descendants or children of
 * `node.exe` (`host-run-mcp`) remain rejected as `CLAUDE_PROCESS_UNSANDBOXED`.
 */
const CLAUDE_STARTUP_PROBES=new Set(['git.exe','reg.exe']);

const KNOWN_STREAM_EVENTS=new Set([
  'system','assistant','user','result','stream_event','rate_limit_event','tool_progress','auth_status',
  'control_request','permission_request',
]);

const PERMISSION_DENIAL_TEXT=/(?:claude requested permissions to use|permission to use .+ has been denied|requires (?:user )?approval|denied by permission|auto-denied|permission_denials)/i;
const SESSION_ID_PATTERN=/^[0-9a-zA-Z_-]{6,120}$/;
const LIMITS={events:200_000,malformed:64,message:2000};

const sha=(text:string)=>createHash('sha256').update(text).digest('hex');
const num=(v:unknown):number|null=>typeof v==='number'&&Number.isFinite(v)&&v>=0?v:null;

export interface ClaudeSessionRequest {
  executable:string;
  /** Required for Worker and CEO sessions so `host_run` executes commands inside MXC. */
  codexExecutable?:string;
  model:string;
  effort:CatalogEffort;
  profile:ClaudeRoleProfile;
  sandbox:WorkspaceSandboxSpec;
  pathDirectories:string[];
  prompt:string;
  timeoutMs:number;
  signal:AbortSignal;
  /** Host-owned directory for per-run settings and MCP config (must lie outside workspace). */
  configDir:string;
  /** CEO read-only inspection directories (mounted via `--add-dir` for Read/Grep/Glob only). */
  ceo?:{inspect:string[];forbidden:string[]};
  /** Optional JSON Schema for structured final output (`--json-schema`). */
  outputSchema?:Record<string,unknown>;
  /** Keep the unredacted final message up to this many bytes for a Host parser. */
  rawFinalMessageBytes?:number;
  /** Optional Host process watch script. */
  observeProcesses?:{script:string};
  /** Ledger callback for every `host_run` invocation (no full output). */
  onHostRun?:(entry:HostRunLedgerEntry)=>void;
  /** Optional callback when Claude announces its session ID. */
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
 * Sanitized environment for `claude.exe`.
 * Keeps opaque Windows subscription login access (`USERPROFILE`/`APPDATA`/`LOCALAPPDATA`) via `cliEnvironment`,
 * strips all API/cloud key variables so subscription auth is enforced, disables built-in Git workflow instructions
 * (`CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS=1`, verified in Claude Code 2.1.330), sets hardened Git env including
 * `GIT_CEILING_DIRECTORIES` at the workspace's parent so startup `git.exe` probes cannot discover a repo above
 * the run copy, and puts Claude Code's MCP tool timeout above the Host command deadline.
 */
export function claudeEnvironment(tempDir:string,workspace?:string,extraEnv?:NodeJS.ProcessEnv,ue5=false):NodeJS.ProcessEnv {
  const base=cliEnvironment(tempDir);
  const env:NodeJS.ProcessEnv={...base,...(extraEnv??{})};
  for(const key of Object.keys(env)){
    if(STRIP_ENV_PATTERN.test(key))delete env[key];
  }
  env.TEMP=tempDir;
  env.TMP=tempDir;
  env.NO_COLOR='1';
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC='1';
  env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS='1';
  env.DISABLE_AUTOUPDATER='1';
  env.MCP_TOOL_TIMEOUT=String(hostRunClientTimeoutMs(ue5));
  env.GIT_CONFIG_GLOBAL='NUL';
  env.GIT_CONFIG_NOSYSTEM='1';
  env.GIT_TERMINAL_PROMPT='0';
  env.GIT_OPTIONAL_LOCKS='0';
  if(workspace){
    env.GIT_CEILING_DIRECTORIES=path.dirname(path.resolve(workspace));
  }
  return env;
}

export function allowedToolsForRole(profile:ClaudeRoleProfile,hasSchema:boolean,disableHostRun=false):string[] {
  const builtin=[...CLAUDE_ROLE_BUILTIN_TOOLS[profile]];
  const mcp=profile==='review'||disableHostRun?[]:[MCP_HOST_RUN_TOOL];
  const structured=hasSchema?[STRUCTURED_OUTPUT_TOOL]:[];
  return [...builtin,...mcp,...structured];
}

export function disallowedToolsForRole(profile:ClaudeRoleProfile,disableHostRun=false):string[] {
  const extra=profile==='workspace'?[]:['Edit','Write'];
  return [...ALWAYS_DENIED_TOOLS,...extra,...(disableHostRun?[MCP_HOST_RUN_TOOL]:[])];
}

/** Per-run `--settings` JSON written by the Host outside the workspace. */
export function buildClaudeSettings(profile:ClaudeRoleProfile,hasSchema:boolean,ue5=false,disableHostRun=false,restrictProjectAccess=false):Record<string,unknown> {
  const allow=allowedToolsForRole(profile,hasSchema,disableHostRun);
  const deniedTools=disallowedToolsForRole(profile,disableHostRun);
  const deny:string[]=[
    ...deniedTools.flatMap(t=>[t,`${t}(*)`]),
    'Read(~/.claude/**)',
    'Read(~/.codex/**)',
    'Read(//**/.env)',
    'Read(//**/.env.*)',
    'Read(//**/*.pem)',
    'Read(//**/*.key)',
    'Edit(//**/.git/**)',
    'Write(//**/.git/**)',
  ];
  return {
    disableAllHooks:true,
    // Verified in installed Claude Code 2.1.330 (`includeGitInstructions` / `CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS`).
    // Disables built-in Git workflow instructions; note startup git/reg probes may still run and are narrowly gated below.
    includeGitInstructions:false,
    env:{
      MCP_TOOL_TIMEOUT:String(hostRunClientTimeoutMs(ue5)),
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC:'1',
      CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS:'1',
      DISABLE_AUTOUPDATER:'1',
    },
    permissions:{
      defaultMode:'dontAsk',
      ...(restrictProjectAccess?{blockReadsOutsideWorkingDirectories:true,blockWritesOutsideWorkingDirectories:true}:{}),
      allow,
      deny,
    },
  };
}

/** Per-run `--mcp-config` JSON written by the Host outside the workspace. */
export function buildClaudeMcpConfig(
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
      },
    },
  };
}

export interface ClaudeArgsOptions {
  model:string;
  effort:CatalogEffort;
  profile:ClaudeRoleProfile;
  settingsFile:string;
  mcpConfigFile:string;
  disableHostRun?:boolean;
  readDirs?:string[];
  outputSchema?:Record<string,unknown>;
}

/** Builds the exact Claude Code CLI argument list using only flags verified against installed v2.1.330. */
export function claudeSessionArgs(options:ClaudeArgsOptions):string[] {
  if(options.effort!=='n/a'&&!supportsEffort('claude',options.model,options.effort)){
    throw new SafeError('EFFORT_UNSUPPORTED',t("errors.EFFORT_UNSUPPORTED.2", { p0: options.model, p1: options.effort }));
  }
  const hasSchema=options.outputSchema!==undefined;
  const builtin=CLAUDE_ROLE_BUILTIN_TOOLS[options.profile].join(',');
  const allowed=allowedToolsForRole(options.profile,hasSchema,options.disableHostRun).join(',');
  const disallowed=disallowedToolsForRole(options.profile,options.disableHostRun).join(',');
  const args:string[]=[
    '-p',
    '--restricted',
    // Safe-mode disables all MCP servers; use it only for read-only Reviewer which needs no MCP.
    ...(options.profile==='review'?['--safe-mode']:[]),
    '--no-chrome',
    '--no-session-persistence',
    '--disable-slash-commands',
    '--tools',builtin,
    '--allowedTools',allowed,
    '--disallowedTools',disallowed,
    '--strict-mcp-config',
    '--mcp-config',options.mcpConfigFile,
    '--setting-sources','',
    '--settings',options.settingsFile,
    '--permission-mode','dontAsk',
    '--permission-prompts','none',
    '--model',options.model,
    ...(options.effort!=='n/a'?['--effort',options.effort]:[]),
    '--output-format','stream-json',
    '--verbose',
  ];
  for(const dir of options.readDirs??[]){
    args.push('--add-dir',path.resolve(dir));
  }
  if(options.outputSchema){
    args.push('--json-schema',JSON.stringify(options.outputSchema));
  }
  return args;
}

export interface ClaudeProcessPolicyOptions {
  allowMcp:boolean;
  /** Registered OS PIDs of our host-run-mcp server process(es). When non-empty, only these node.exe PIDs are allowed. */
  mcpPids?:readonly number[]|ReadonlySet<number>;
  /** True if any Bash/PowerShell tool_use appeared in the Claude stream (disables startup probe allowlist). */
  sawShellToolUse?:boolean;
}

/**
 * Provider-aware process policy for Claude sessions (CEO, Worker, Reviewer):
 * - Allowed unsandboxed: the claude.exe tree (claude.exe + its Windows runtime/console helpers),
 *   direct-child startup probes (`git.exe`, `reg.exe` at `depth === 1` under root `claude.exe` only,
 *   and only when no Bash/PowerShell `tool_use` occurred), and our authenticated host-run-mcp server
 *   process (`node.exe` directly under `claude.exe`).
 * - Everything executed via `host_run` runs in MXC (`isSandboxed && isAppContainer`).
 * - Any other unsandboxed process (shells, git/reg deeper in the tree or under node.exe, powershell,
 *   node running user code, or any non-console child of host-run-mcp) is flagged in `unexpectedUnsandboxed`.
 */
export function assessClaudeProcesses(
  processes:ProcessObservation[],
  options:boolean|ClaudeProcessPolicyOptions,
):ProcessAssessment {
  const opts:ClaudeProcessPolicyOptions=typeof options==='boolean'?{allowMcp:options}:options;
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
    if(FORBIDDEN_CLAUDE_CHILDREN.has(image)){
      if(!result.unexpectedUnsandboxed.includes(image))result.unexpectedUnsandboxed.push(image);
      continue;
    }
    // Narrow startup-probe allowlist: direct child of the root claude.exe only, never grandchildren or host-run-mcp children.
    if(CLAUDE_STARTUP_PROBES.has(image)){
      if(!opts.sawShellToolUse&&p.depth===1&&parent==='claude.exe'){
        result.hostSide++;continue;
      }
      if(!result.unexpectedUnsandboxed.includes(image))result.unexpectedUnsandboxed.push(image);
      continue;
    }
    // Windows console host may appear under claude.exe or under our host-run-mcp node.exe.
    if(image==='conhost.exe'||image==='openconsole.exe'){
      result.hostSide++;continue;
    }
    // Claude Code's own runtime helpers (claude.exe workers/ripgrep, rg.exe, read-only path probes).
    if(CLAUDE_RUNTIME_HELPERS.has(image)&&(parent==='claude.exe'||image==='claude.exe')){
      result.hostSide++;continue;
    }
    // Our host-run-mcp server process (never allowed for read-only Reviewer; never allowed as grandchild/user node).
    if(image==='node.exe'&&opts.allowMcp&&parent==='claude.exe'){
      if(mcpPidSet.size>0){
        if(p.pid!==undefined&&mcpPidSet.has(p.pid)){result.hostSide++;continue;}
      }else if(p.depth<=1&&fallbackMcpNodes===0){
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

function extractPathCandidates(toolName:string,input:unknown):string[] {
  if(!input||typeof input!=='object'||Array.isArray(input))return [];
  const obj=input as Record<string,unknown>;
  const keys=toolName==='Edit'||toolName==='Write'
    ?['file_path','path','target_file','notebook_path']
    :['file_path','path','directory','dir','cwd','notebook_path'];
  const out:string[]=[];
  for(const key of keys){
    const v=obj[key];
    if(typeof v==='string'&&v.trim())out.push(v.trim());
  }
  return out;
}

function insideGitDir(workspace:string,resolved:string):boolean {
  const rel=path.relative(path.resolve(workspace),path.resolve(resolved)).replaceAll('\\','/');
  return rel.toLowerCase()==='.git'||rel.toLowerCase().startsWith('.git/');
}

export interface ClaudeCollectorOptions {
  workspace:string;
  profile:ClaudeRoleProfile;
  readDirs?:string[];
  hasSchema?:boolean;
  rawFinalMessageBytes?:number;
}

export class ClaudeEventCollector {
  private readonly workspace:string;
  private readonly readRoots:string[];
  private readonly allowedTools:Set<string>;
  private readonly hasSchema:boolean;
  private readonly rawLimit:number;

  private sessionId:string|null=null;
  private completed=false;
  private resultError=false;
  private usage:Usage=emptyUsage();
  private usageReported=false;
  private toolUseCounts:Record<string,number>={};
  private toolUseById=new Map<string,string>();
  private fileChanges:FileChangeRecord[]=[];
  private agentMessages=0;
  private finalMessage:string|null=null;
  private rawFinal:string|null=null;
  private structuredOutputRaw:string|null=null;
  private events=0;
  private sawTurn=false;
  private eventCounts:Record<string,number>={};
  private unknownEvents=0;
  private malformed=0;
  private permissionDenials=0;
  private sawShellTool=false;
  private resolvedModelId:string|null=null;
  private errorDetail:string|null=null;
  private broken:string|null=null;

  constructor(options:ClaudeCollectorOptions){
    this.workspace=path.resolve(options.workspace);
    this.readRoots=[this.workspace,...(options.readDirs??[]).map(d=>path.resolve(d))];
    this.hasSchema=options.hasSchema===true;
    this.allowedTools=new Set(allowedToolsForRole(options.profile,this.hasSchema));
    this.rawLimit=options.rawFinalMessageBytes??0;
  }

  get thread():string|null {return this.sessionId;}
  get rawFinalMessage():string|null {return this.rawFinal??this.structuredOutputRaw;}
  get tools():Record<string,number> {return {...this.toolUseCounts};}
  get denials():number {return this.permissionDenials;}
  get sawShellToolUse():boolean {return this.sawShellTool;}
  get resolvedModel():string|null {return this.resolvedModelId;}

  private fail(code:string):never {
    this.broken=code;
    throw new SafeError(code,t("claudeSession.1", { p0: code }));
  }

  line(text:string):void {
    if(this.broken||!text.trim())return;
    if(++this.events>LIMITS.events)this.fail('EVENT_LIMIT');
    let event:any;
    try{event=JSON.parse(text);}catch{event=null;}
    if(!event||typeof event!=='object'||Array.isArray(event)||typeof event.type!=='string'){
      if(++this.malformed>LIMITS.malformed)this.fail('MALFORMED_STREAM');
      return;
    }
    const type=KNOWN_STREAM_EVENTS.has(event.type)?event.type:'unknown';
    this.eventCounts[type]=(this.eventCounts[type]??0)+1;
    if(type==='unknown'){this.unknownEvents++;return;}

    if(typeof event.session_id==='string'&&SESSION_ID_PATTERN.test(event.session_id)){
      if(this.sessionId!==null&&this.sessionId!==event.session_id)this.fail('SESSION_ID_CHANGED');
      this.sessionId=event.session_id;
    }

    if(type==='control_request'||type==='permission_request'){
      this.permissionDenials++;
      this.fail('CLAUDE_PERMISSION_PROMPT');
    }

    if(type==='system'&&typeof event.model==='string'&&event.model.trim()&&event.model.trim().length<=120){
      this.resolvedModelId=event.model.trim();
    }

    if(type==='assistant'){
      this.sawTurn=true;
      if(typeof event.message?.model==='string'&&event.message.model.trim()&&event.message.model.trim().length<=120){
        this.resolvedModelId=event.message.model.trim();
      }
      if(!Array.isArray(event.message?.content))return;
      for(const block of event.message.content){
        if(!block||typeof block!=='object')continue;
        if(block.type==='tool_use'){
          this.handleToolUse(block);
        }else if(block.type==='text'&&typeof block.text==='string'){
          this.agentMessages++;
          this.finalMessage=redact(block.text).slice(0,LIMITS.message);
          if(this.rawLimit>0&&Buffer.byteLength(block.text,'utf8')<=this.rawLimit){
            this.rawFinal=block.text;
          }
        }
      }
      return;
    }

    if(type==='user'&&Array.isArray(event.message?.content)){
      for(const block of event.message.content){
        if(!block||typeof block!=='object'||block.type!=='tool_result')continue;
        const toolName=typeof block.tool_use_id==='string'?this.toolUseById.get(block.tool_use_id):undefined;
        // Ignore stderr text coming from host_run tool output; only detect Claude's own permission denials.
        if(block.is_error===true&&toolName!==MCP_HOST_RUN_TOOL){
          const content=typeof block.content==='string'?block.content:
            Array.isArray(block.content)?block.content.map((c:any)=>typeof c?.text==='string'?c.text:'').join('\n'):'';
          if(PERMISSION_DENIAL_TEXT.test(content)){
            this.permissionDenials++;
            this.fail('CLAUDE_PERMISSION_PROMPT');
          }
        }
      }
      return;
    }

    if(type==='result'){
      if(Array.isArray(event.permission_denials)&&event.permission_denials.length>0){
        this.permissionDenials+=event.permission_denials.length;
        this.fail('CLAUDE_PERMISSION_PROMPT');
      }
      const u=event.usage;
      if(u&&typeof u==='object'){
        this.usage={
          inputTokens:num(u.input_tokens),
          outputTokens:num(u.output_tokens),
          cachedInputTokens:num(u.cache_read_input_tokens),
          cacheCreationTokens:num(u.cache_creation_input_tokens),
          reasoningTokens:null,
          costUsd:num(event.total_cost_usd),
          source:'cli',
        };
        this.usageReported=num(u.input_tokens)!==null&&num(u.output_tokens)!==null;
      }
      if(typeof event.model==='string'&&event.model.trim()&&event.model.trim().length<=120){
        this.resolvedModelId=event.model.trim();
      }else if(!this.resolvedModelId&&event.modelUsage&&typeof event.modelUsage==='object'){
        const firstKey=Object.keys(event.modelUsage).find(k=>k.trim().length>0&&k.trim().length<=120);
        if(firstKey)this.resolvedModelId=firstKey.trim();
      }
      if(event.is_error===true||(typeof event.subtype==='string'&&event.subtype!=='success')){
        this.resultError=true;
        const errMsg=typeof event.result==='string'?event.result:Array.isArray(event.errors)?event.errors.join('; '):null;
        if(errMsg)this.errorDetail=redact(errMsg).slice(0,300);
      }
      if(event.structured_output!==undefined&&event.structured_output!==null){
        const serialized=JSON.stringify(event.structured_output);
        this.finalMessage=redact(serialized).slice(0,LIMITS.message);
        if(this.rawLimit>0){
          this.rawFinal=Buffer.byteLength(serialized,'utf8')<=this.rawLimit?serialized:null;
        }
      }else if(typeof event.result==='string'&&event.result.trim()){
        this.finalMessage=redact(event.result).slice(0,LIMITS.message);
        if(this.rawLimit>0){
          const fits=Buffer.byteLength(event.result,'utf8')<=this.rawLimit;
          // If --json-schema was used and result is prose while StructuredOutput captured JSON, prefer StructuredOutput.
          if(this.hasSchema&&this.structuredOutputRaw){
            try{JSON.parse(event.result);this.rawFinal=fits?event.result:null;}
            catch{this.rawFinal=this.structuredOutputRaw;}
          }else{
            this.rawFinal=fits?event.result:null;
          }
        }
      }
      this.completed=true;
    }
  }

  private handleToolUse(block:any):void {
    const name=typeof block.name==='string'?block.name:'';
    if(!name)this.fail('CLAUDE_TOOL_DISALLOWED');
    if(SHELL_TOOL_NAMES.has(name))this.sawShellTool=true;
    if(typeof block.id==='string')this.toolUseById.set(block.id,name);
    if(name===STRUCTURED_OUTPUT_TOOL){
      if(!this.hasSchema)this.fail('CLAUDE_TOOL_DISALLOWED');
      if(this.rawLimit>0&&block.input!==undefined&&block.input!==null){
        const serialized=JSON.stringify(block.input);
        if(Buffer.byteLength(serialized,'utf8')<=this.rawLimit)this.structuredOutputRaw=serialized;
      }
      return;
    }
    this.toolUseCounts[name]=(this.toolUseCounts[name]??0)+1;
    if(!this.allowedTools.has(name)){
      this.fail('CLAUDE_TOOL_DISALLOWED');
    }
    if(FILE_WRITE_TOOLS.has(name)){
      const paths=extractPathCandidates(name,block.input);
      const changes:{path:string;kind:string}[]=[];
      let outside=0;
      for(const candidate of paths){
        const resolved=path.resolve(this.workspace,candidate);
        if(!inside(this.workspace,resolved)||insideGitDir(this.workspace,resolved)){
          outside++;
          this.fail('CLAUDE_EDIT_OUTSIDE_WORKSPACE');
        }
        const rel=path.relative(this.workspace,resolved).replaceAll('\\','/');
        changes.push({path:rel.slice(0,400),kind:name==='Write'?'write':'update'});
      }
      this.fileChanges.push({
        id:typeof block.id==='string'?block.id:'fc_'+this.fileChanges.length,
        status:'completed',
        completed:true,
        changes,
        outsideWorkspace:outside,
      });
    }else if(FILE_READ_TOOLS.has(name)){
      const paths=extractPathCandidates(name,block.input);
      for(const candidate of paths){
        const resolved=path.resolve(this.workspace,candidate);
        if(!isInsideAny(resolved,this.readRoots)){
          this.fail('CLAUDE_PATH_OUTSIDE_WORKSPACE');
        }
      }
    }
  }

  finish(exitCode:number|null,processFailure:string|null):NativeSessionEvidence {
    const reasons:string[]=[];
    if(this.broken)reasons.push(this.broken);
    if(processFailure&&processFailure!==this.broken)reasons.push(processFailure);
    if(!this.completed)reasons.push('CLAUDE_RESULT_MISSING');
    if(this.resultError)reasons.push('CLAUDE_RESULT_ERROR');
    if(exitCode!==0)reasons.push('EXIT_NONZERO');
    const interrupted=processFailure==='CANCELLED'||processFailure==='TIMEOUT';
    const outcome:NativeOutcome=reasons.length===0?'completed':interrupted?'interrupted':this.resultError&&!this.broken&&!processFailure?'failed':'incomplete';
    return {
      outcome,
      reasons,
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

export async function runClaudeSession(request:ClaudeSessionRequest):Promise<NativeSessionResult> {
  if(request.signal.aborted)throw new SafeError('CANCELLED',t("errors.CANCELLED"));
  if(!Number.isInteger(request.timeoutMs)||request.timeoutMs<1000||request.timeoutMs>4*3600000)
    throw new SafeError('TIMEOUT_INVALID',t("errors.TIMEOUT_INVALID"));
  const workspace=path.resolve(request.sandbox.workspace);
  if(!fs.statSync(workspace,{throwIfNoEntry:false})?.isDirectory())throw new SafeError('PATH_DENIED',t("errors.PATH_DENIED.2"));
  const configDir=path.resolve(request.configDir);
  if(inside(workspace,configDir)||inside(configDir,workspace))
    throw new SafeError('PATH_DENIED',t("errors.PATH_DENIED.4"));

  const disabledHostRun=request.sandbox.ue5HostBuild===true;
  const needsHostRun=request.profile!=='review'&&!disabledHostRun;
  if(needsHostRun&&!request.codexExecutable&&!request.hostRunExecutor){
    throw new SafeError('HOST_RUN_SANDBOX_REQUIRED',t("errors.HOST_RUN_SANDBOX_REQUIRED"));
  }

  const readOnlyCheck=request.enforceReadOnlyManifest??(request.profile==='review');
  const beforeReadOnly=readOnlyCheck?manifestDigest(workspace):null;
  const readDirs=request.profile==='ceo'?(request.ceo?.inspect??[]):[];
  const hasSchema=request.outputSchema!==undefined;

  fs.mkdirSync(configDir,{recursive:true});
  const tempDir=path.join(request.sandbox.scratch,'temp');
  fs.mkdirSync(tempDir,{recursive:true});

  const started=Date.now();
  const timeoutController=new AbortController();
  const signal=AbortSignal.any([request.signal,timeoutController.signal]);

  let broker:HostRunBroker|null=null;
  let observer:ProcessWatch|undefined;
  let session:ReturnType<typeof startNativeProcess>|undefined;
  let observationFailure:string|null=null;
  const deadlineTimer=setTimeout(()=>{timeoutController.abort();session?.stop('TIMEOUT');},request.timeoutMs);
  deadlineTimer.unref();

  const collector=new ClaudeEventCollector({
    workspace,
    profile:request.profile,
    readDirs,
    hasSchema,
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
    }

    const settingsFile=path.join(configDir,'claude-settings.json');
    const mcpConfigFile=path.join(configDir,'claude-mcp.json');
    fs.writeFileSync(settingsFile,JSON.stringify(buildClaudeSettings(request.profile,hasSchema,request.sandbox.ue5,disabledHostRun,request.sandbox.restrictProjectAccess),null,2)+'\n',{flag:'wx'});
    fs.writeFileSync(mcpConfigFile,JSON.stringify(buildClaudeMcpConfig(connection,request.mcpServerEntry,request.sandbox.ue5),null,2)+'\n',{flag:'wx'});

    const args=claudeSessionArgs({
      model:request.model,
      effort:request.effort,
      profile:request.profile,
      settingsFile,
      mcpConfigFile,
      disableHostRun:disabledHostRun,
      readDirs,
      outputSchema:request.outputSchema,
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
      env:claudeEnvironment(tempDir,workspace,undefined,request.sandbox.ue5),
      signal,
      input:request.prompt,
      deferInput:inputReady,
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
          parentImage:(p.parent===session!.pid?'claude.exe':images.get(p.parent+':'+p.parentCreatedFileTime)??'unknown').slice(0,80),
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
      if(!readOnlyUnchanged&&!failure)failure='CLAUDE_READONLY_MODIFIED_WORKSPACE';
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
      provider:'claude',
      evidence,
      durationMs:Date.now()-started,
      closed:procResult.closed,
      processes,
      toolUseCounts:collector.tools,
      sawShellToolUse:collector.sawShellToolUse,
      ...(hostRunSummary?{hostRun:hostRunSummary}:{}),
      ...(mcpPids?.length?{mcpPids}:{}),
      ...(readOnlyUnchanged!==undefined?{readOnlyUnchanged}:{}),
      ...(collector.resolvedModel?{resolvedModel:collector.resolvedModel}:{}),
      ...(request.rawFinalMessageBytes?{rawFinalMessage:collector.rawFinalMessage}:{}),
    };
  }finally{
    clearTimeout(deadlineTimer);
    if(session){session.stop('CANCELLED');await session.completion;}
    await observer?.dispose();
    await broker?.close();
    try{if(fs.existsSync(configDir))removeTree(configDir);}catch{}
  }
}
