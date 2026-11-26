// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from '../i18n/index.ts';
/**
 * Host-side execution broker for the Claude Code `host_run` MCP tool.
 *
 * The MCP stdio server (`host-run-mcp.ts`) never executes commands itself: it forwards every call over loopback HTTP
 * (authenticated with a per-session 256-bit Bearer token) to this Host broker, which executes Windows PowerShell
 * inside the existing Codex MXC OS sandbox profile (`native-workspace` or `native-ceo`), with network off and the
 * exact workspace environment rules shared with Codex Worker sessions and Host verification.
 */
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {randomBytes,timingSafeEqual} from 'node:crypto';
import {stripVTControlCharacters} from 'node:util';
import {SafeError,redact} from '../security.ts';
import {runNativeProcess} from './process.ts';
import {runProjectCommand,UE5_DIAGNOSTIC} from './project-output.ts';
import {UE5_BUILD_TIMEOUT_MS} from './ue5.ts';
import {CEO_PROFILE,WORKSPACE_PROFILE,ceoSettings,profileSandboxArgs,workspaceEnvironment,workspaceSettings} from './sandbox-profile.ts';
import type {CeoSandboxSpec,WorkspaceSandboxSpec} from './sandbox-profile.ts';

export const HOST_RUN_DEFAULTS={
  defaultTimeoutSec:300,
  maxTimeoutSec:1800,
  maxCalls:60,
  modelOutputBytes:24*1024,
  reportOutputBytes:64*1024,
  maxCommandChars:16_000,
  ledgerCommandChars:2_000,
  mcpClientTimeoutMs:1_860_000,
} as const;
export const hostRunTimeoutSec=(ue5?:boolean)=>ue5?UE5_BUILD_TIMEOUT_MS/1000:HOST_RUN_DEFAULTS.maxTimeoutSec;
export const hostRunClientTimeoutMs=(ue5?:boolean)=>60_000+hostRunTimeoutSec(ue5)*1000;

export const HOST_RUN_TOOL_DESCRIPTION=
  'Run a command in Windows PowerShell inside the Host OS sandbox in the task workspace. '+
  'Network is off. Do not run interactive or long-running server commands. '+
  'Each call starts fresh (no persistent working directory or environment).';

export interface HostRunCallResult {
  exitCode:number|null;
  durationMs:number;
  outputTail:string;
  truncated:boolean;
}

/** Recorded in the task/grant ledger (without full output). */
export interface HostRunLedgerEntry {
  index:number;
  command:string;
  exitCode:number|null;
  durationMs:number;
  truncated:boolean;
  failure:string|null;
}

/** Stored in the run report (includes bounded scrubbed tail). */
export interface HostRunReportRecord extends HostRunLedgerEntry {
  role?:'worker'|'ceo';
  round?:number;
  outputTail:string;
}

export interface HostRunSessionSummary {
  calls:number;
  totalDurationMs:number;
  truncatedCalls:number;
  records:HostRunReportRecord[];
}

export interface HostRunExecRequest {
  command:string;
  timeoutMs:number;
  signal:AbortSignal;
  cwd:string;
  env:NodeJS.ProcessEnv;
  executable:string;
  args:string[];
}

export interface HostRunExecResult {
  exitCode:number|null;
  durationMs:number;
  output:string;
  failure:string|null;
}

export type HostRunExecutor=(request:HostRunExecRequest)=>Promise<HostRunExecResult>;

export interface HostRunBrokerOptions {
  codexExecutable:string;
  profile:'workspace'|'ceo';
  sandbox:WorkspaceSandboxSpec;
  ceo?:{inspect:string[];forbidden:string[]};
  pathDirectories:string[];
  signal:AbortSignal;
  maxCalls?:number;
  defaultTimeoutSec?:number;
  maxTimeoutSec?:number;
  modelOutputBytes?:number;
  reportOutputBytes?:number;
  onRecord?:(entry:HostRunLedgerEntry)=>void;
  /** Injectable for offline tests that do not launch the MXC sandbox. */
  executor?:HostRunExecutor;
}

const ERROR_WARNING_LINE=/\b(?:error|err!|fail(?:ed|ure)?|exception|fatal|warn(?:ing)?|assert(?:ion)?|traceback|syntaxerror|typeerror|referenceerror|rangeerror|enoent|eperm|eacces|ebusy|not ok|unhandled)\b|[✖×]|^FAIL\b|^\s*at\s+\S+:\d+/i;
const MARKER='[REDACTED]';
const escapePattern=(value:string)=>value.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');

/** Strip ANSI/control characters and redact secrets, tokens, private keys and home paths. */
export function sanitizeCommandOutput(raw:string,envs:NodeJS.ProcessEnv[]=[],home=os.homedir()):string {
  const values=[...new Set(envs.flatMap(env=>Object.keys(env)
    .filter(name=>/KEY|TOKEN|SECRET|PASSWORD/i.test(name))
    .flatMap(name=>(env[name]??'').split(/\r?\n/).filter(v=>v.length>=6))))].sort((a,b)=>b.length-a.length);
  const valuePattern=values.length?new RegExp(values.map(escapePattern).join('|'),'g'):null;
  const homePattern=home?new RegExp([...new Set([home,home.replaceAll('\\','/'),home.replaceAll('\\','\\\\'),
    encodeURI(home.replaceAll('\\','/'))])].map(escapePattern).join('|'),'gi'):null;

  const lines=raw.replace(/\r\n?/g,'\n').split('\n');
  const out:string[]=[];
  let inPrivateKey=false;
  for(const rawLine of lines){
    const plain=stripVTControlCharacters(rawLine).replace(/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g,'');
    const begin=/-----BEGIN [^-\r\n]*PRIVATE KEY-----/i.test(plain);
    const end=/-----END [^-\r\n]*PRIVATE KEY-----/i.test(plain);
    if(inPrivateKey||begin){
      if(begin)out.push('[PRIVATE KEY REDACTED]');
      inPrivateKey=!end;
      continue;
    }
    let text=plain
      .replace(/\b(?:proxy-)?authorization\b["']?\s*[:=].*/gi,'Authorization: '+MARKER)
      .replace(/\b(?:[\w.-]*(?:token|secret|password|api[_-]?key)|_auth)\b["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
        match=>match.slice(0,match.search(/[:=]/)+1)+' '+MARKER)
      .replace(/(https?:\/\/)[^\s/@:]+:[^\s/@]+@/gi,'$1'+MARKER+'@')
      .replace(/\b(?:Basic|Bearer)\s+[^\s,;]+/gi,MARKER);
    if(valuePattern)text=text.replace(valuePattern,MARKER);
    if(homePattern)text=text.replace(homePattern,'~');
    out.push(redact(text));
  }
  return out.join('\n');
}

function truncateUtf8(text:string,maxBytes:number):string {
  if(Buffer.byteLength(text,'utf8')<=maxBytes)return text;
  const buf=Buffer.from(text,'utf8');
  let end=Math.max(0,maxBytes);
  // Avoid splitting a multi-byte UTF-8 sequence.
  while(end>0&&(buf[end]&0xc0)===0x80)end--;
  return buf.subarray(0,end).toString('utf8');
}

/**
 * Smart output tail: keeps error/warning lines and the final lines within `maxBytes`,
 * and explicitly states what was omitted when truncated.
 */
export function smartOutputTail(raw:string,maxBytes:number=HOST_RUN_DEFAULTS.modelOutputBytes,
  envs:NodeJS.ProcessEnv[]=[],home=os.homedir()):{text:string;truncated:boolean} {
  const clean=sanitizeCommandOutput(raw,envs,home);
  const totalBytes=Buffer.byteLength(clean,'utf8');
  if(totalBytes<=maxBytes)return {text:clean,truncated:false};

  const lines=clean.split('\n');
  const reserveHeaderBytes=180;
  const budget=Math.max(256,maxBytes-reserveHeaderBytes);
  // Allocate up to 40% of budget to error/warning highlights from earlier lines, and the remainder to the final tail.
  const errorBudget=Math.floor(budget*0.4);
  const tailBudget=budget-errorBudget;

  // 1. Collect final tail lines from the bottom up.
  const tailIndices=new Set<number>();
  const tailLines:string[]=[];
  let tailBytes=0;
  for(let i=lines.length-1;i>=0;i--){
    const line=truncateUtf8(lines[i],Math.min(2048,tailBudget));
    const cost=Buffer.byteLength(line,'utf8')+(tailLines.length?1:0);
    if(tailBytes+cost>tailBudget){
      if(tailLines.length===0){
        const slice=truncateUtf8(lines[i],tailBudget);
        tailLines.push(slice);
        tailIndices.add(i);
        tailBytes+=Buffer.byteLength(slice,'utf8');
      }
      break;
    }
    tailLines.push(line);
    tailIndices.add(i);
    tailBytes+=cost;
  }
  tailLines.reverse();

  // 2. Collect error/warning lines not already in the tail.
  const errorLines:string[]=[];
  let errorBytes=0;
  for(let i=0;i<lines.length;i++){
    if(tailIndices.has(i)||!ERROR_WARNING_LINE.test(lines[i]))continue;
    const line=truncateUtf8(lines[i],Math.min(1024,errorBudget));
    const cost=Buffer.byteLength(line,'utf8')+(errorLines.length?1:0);
    if(errorBytes+cost>errorBudget)break;
    errorLines.push(line);
    errorBytes+=cost;
  }

  const keptCount=errorLines.length+tailLines.length;
  const omittedLines=Math.max(0,lines.length-keptCount);
  const omittedBytes=Math.max(0,totalBytes-errorBytes-tailBytes);
  const banner=`[output truncated: omitted ${omittedLines} lines (~${omittedBytes} bytes) of ${lines.length} lines (${totalBytes} bytes); kept ${errorLines.length} error/warning lines and final ${tailLines.length} lines]`;

  const sections:string[]=[banner];
  if(errorLines.length){
    sections.push('--- error/warning lines ---',errorLines.join('\n'),'--- final lines ---');
  }
  sections.push(tailLines.join('\n'));
  const combined=sections.join('\n');
  const bounded=Buffer.byteLength(combined,'utf8')<=maxBytes?combined:truncateUtf8(combined,maxBytes);
  return {text:bounded,truncated:true};
}

/** Encodes a PowerShell command for `powershell.exe -EncodedCommand` (UTF-16LE base64). */
export function encodePowerShellCommand(command:string):string {
  return Buffer.from(command,'utf16le').toString('base64');
}

export function buildHostRunSandboxArgs(options:Pick<HostRunBrokerOptions,'profile'|'sandbox'|'ceo'>,command:string):string[] {
  const win=process.env.SystemRoot??'C:\\Windows';
  const powershell=path.join(win,'System32','WindowsPowerShell','v1.0','powershell.exe');
  const encoded=encodePowerShellCommand(command);
  const argv=[powershell,'-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-EncodedCommand',encoded];
  if(options.profile==='ceo'){
    const spec:CeoSandboxSpec={...options.sandbox,inspect:options.ceo?.inspect??[],forbidden:options.ceo?.forbidden??[]};
    return profileSandboxArgs(ceoSettings(spec),CEO_PROFILE,options.sandbox.workspace,argv);
  }
  return profileSandboxArgs(workspaceSettings(options.sandbox),WORKSPACE_PROFILE,options.sandbox.workspace,argv);
}

const defaultExecutor:HostRunExecutor=async request=>{
  const chunks:Buffer[]=[];
  const maxCapture=4*1024*1024;
  let captured=0;
  let overflow=false;
  const accept=(_stream:'stdout'|'stderr',chunk:Buffer)=>{
    if(captured<maxCapture){
      const take=chunk.subarray(0,maxCapture-captured);
      chunks.push(take);
      captured+=take.length;
    }
    if(captured>=maxCapture)overflow=true;
  };
  const result=await runNativeProcess({
    executable:request.executable,
    args:request.args,
    cwd:request.cwd,
    env:request.env,
    signal:request.signal,
    timeoutMs:request.timeoutMs,
    maxBytes:16*1024*1024,
    onOutput:accept,
  });
  const text=Buffer.concat(chunks).toString('utf8')+(overflow?'\n[stream capture limit reached]':'');
  return {exitCode:result.exitCode,durationMs:result.durationMs,output:text,failure:result.failure};
};

const ue5Executor:HostRunExecutor=async request=>{
  const {exitCode,durationMs,outputTail,failure}=await runProjectCommand(request,UE5_DIAGNOSTIC);
  return {exitCode,durationMs,output:outputTail,failure};
};

export class HostRunBroker {
  private server:http.Server|null=null;
  private port=0;
  private readonly token:string;
  private readonly options:HostRunBrokerOptions;
  private readonly maxCalls:number;
  private readonly defaultTimeoutSec:number;
  private readonly maxTimeoutSec:number;
  private readonly modelOutputBytes:number;
  private readonly reportOutputBytes:number;
  private readonly records:HostRunReportRecord[]=[];
  private readonly mcpPids=new Set<number>();
  private queue:Promise<void>=Promise.resolve();
  private closed=false;
  private activeAbort:AbortController|null=null;

  constructor(options:HostRunBrokerOptions){
    this.options=options;
    this.token=randomBytes(32).toString('hex');
    this.maxCalls=options.maxCalls??HOST_RUN_DEFAULTS.maxCalls;
    this.defaultTimeoutSec=options.defaultTimeoutSec??HOST_RUN_DEFAULTS.defaultTimeoutSec;
    this.maxTimeoutSec=options.maxTimeoutSec??hostRunTimeoutSec(options.sandbox.ue5);
    this.modelOutputBytes=options.modelOutputBytes??HOST_RUN_DEFAULTS.modelOutputBytes;
    this.reportOutputBytes=options.reportOutputBytes??HOST_RUN_DEFAULTS.reportOutputBytes;
  }

  get connection():{port:number;token:string} {
    if(!this.server||!this.port)throw new SafeError('HOST_RUN_NOT_STARTED',t("errors.HOST_RUN_NOT_STARTED"));
    return {port:this.port,token:this.token};
  }

  /** PIDs registered by our authenticated host-run-mcp server process(es) for this session. */
  registeredMcpPids():number[] {
    return [...this.mcpPids];
  }

  summary():HostRunSessionSummary {
    return {
      calls:this.records.length,
      totalDurationMs:this.records.reduce((sum,r)=>sum+r.durationMs,0),
      truncatedCalls:this.records.filter(r=>r.truncated).length,
      records:this.records.map(r=>({...r})),
    };
  }

  async start():Promise<{port:number;token:string}> {
    if(this.server)return this.connection;
    const server=http.createServer((req,res)=>void this.handleHttp(req,res));
    await new Promise<void>((resolve,reject)=>{
      server.once('error',reject);
      server.listen(0,'127.0.0.1',()=>{server.off('error',reject);resolve();});
    });
    const addr=server.address();
    if(!addr||typeof addr==='string')throw new SafeError('HOST_RUN_BIND_FAILED',t("errors.HOST_RUN_BIND_FAILED"));
    this.server=server;
    this.port=addr.port;
    return this.connection;
  }

  async close():Promise<void> {
    this.closed=true;
    this.activeAbort?.abort();
    const server=this.server;
    this.server=null;
    if(!server)return;
    server.closeAllConnections();
    await new Promise<void>(resolve=>server.close(()=>resolve()));
  }

  private authorized(header:string|undefined):boolean {
    if(!header||!header.startsWith('Bearer '))return false;
    const candidate=Buffer.from(header.slice('Bearer '.length),'utf8');
    const expected=Buffer.from(this.token,'utf8');
    return candidate.length===expected.length&&timingSafeEqual(candidate,expected);
  }

  private async handleHttp(req:http.IncomingMessage,res:http.ServerResponse):Promise<void> {
    const reply=(status:number,body:unknown)=>{
      const payload=JSON.stringify(body);
      res.writeHead(status,{'content-type':'application/json','content-length':Buffer.byteLength(payload),connection:'close'});
      res.end(payload);
    };
    if(req.method!=='POST'||(req.url!=='/run'&&req.url!=='/register')){reply(404,{error:'NOT_FOUND'});return;}
    if(!this.authorized(req.headers.authorization)){reply(401,{error:'UNAUTHORIZED'});return;}
    const headerPid=Number(req.headers['x-host-run-pid']);
    if(Number.isInteger(headerPid)&&headerPid>0)this.mcpPids.add(headerPid);
    let raw='';
    try{
      raw=await new Promise<string>((resolve,reject)=>{
        let size=0;const chunks:Buffer[]=[];
        req.on('data',(chunk:Buffer)=>{
          size+=chunk.length;
          if(size>64*1024){reject(new SafeError('HOST_RUN_REQUEST_TOO_LARGE',t("errors.HOST_RUN_REQUEST_TOO_LARGE")));req.destroy();return;}
          chunks.push(chunk);
        });
        req.on('end',()=>resolve(Buffer.concat(chunks).toString('utf8')));
        req.on('error',reject);
      });
    }catch(e){
      reply(400,{error:e instanceof SafeError?e.code:'BAD_REQUEST',message:e instanceof SafeError?e.message:t("hostRun.1")});
      return;
    }
    let parsed:unknown;
    try{parsed=JSON.parse(raw);}catch{reply(400,{error:'BAD_JSON',message:t("hostRun.2")});return;}
    if(req.url==='/register'){
      const pid=Number((parsed as {pid?:unknown})?.pid);
      if(Number.isInteger(pid)&&pid>0)this.mcpPids.add(pid);
      reply(200,{ok:true});
      return;
    }
    try{
      const result=await this.enqueueRun(parsed as {command?:unknown;timeoutSec?:unknown});
      reply(200,result);
    }catch(e){
      const code=e instanceof SafeError?e.code:'HOST_RUN_FAILED';
      const message=e instanceof SafeError?e.message:t("hostRun.3");
      reply(code==='HOST_RUN_CALL_LIMIT'?429:400,{error:code,message});
    }
  }

  private enqueueRun(input:{command?:unknown;timeoutSec?:unknown}):Promise<HostRunCallResult> {
    let resolve!:(value:HostRunCallResult)=>void;
    let reject!:(reason:unknown)=>void;
    const out=new Promise<HostRunCallResult>((res,rej)=>{resolve=res;reject=rej;});
    this.queue=this.queue.then(async()=>{
      try{resolve(await this.execute(input));}
      catch(e){reject(e);}
    });
    return out;
  }

  /** Direct programmatic execution (used by HTTP handler and unit tests). */
  async execute(input:{command?:unknown;timeoutSec?:unknown}):Promise<HostRunCallResult> {
    if(this.closed||this.options.signal.aborted)throw new SafeError('CANCELLED',t("errors.CANCELLED.2"));
    if(typeof input?.command!=='string'||!input.command.trim()||input.command.length>HOST_RUN_DEFAULTS.maxCommandChars)
      throw new SafeError('HOST_RUN_INVALID_COMMAND',t("errors.HOST_RUN_INVALID_COMMAND"));
    if(input.timeoutSec!==undefined&&(typeof input.timeoutSec!=='number'||!Number.isFinite(input.timeoutSec)||input.timeoutSec<=0))
      throw new SafeError('HOST_RUN_INVALID_TIMEOUT',t("errors.HOST_RUN_INVALID_TIMEOUT"));

    const command=input.command;
    const index=this.records.length+1;
    const ledgerCommand=redact(command).replace(/[\x00-\x08\x0b-\x1f\x7f]/g,' ').slice(0,HOST_RUN_DEFAULTS.ledgerCommandChars);
    if(this.records.length>=this.maxCalls){
      const limitEntry:HostRunLedgerEntry={index,command:ledgerCommand,exitCode:null,durationMs:0,truncated:false,failure:'HOST_RUN_CALL_LIMIT'};
      this.options.onRecord?.(limitEntry);
      throw new SafeError('HOST_RUN_CALL_LIMIT',t("errors.HOST_RUN_CALL_LIMIT", { p0: this.maxCalls }));
    }

    const effectiveTimeoutSec=Math.min(this.maxTimeoutSec,input.timeoutSec??this.defaultTimeoutSec);
    const timeoutMs=Math.max(100,Math.round(effectiveTimeoutSec*1000));
    const args=buildHostRunSandboxArgs(this.options,command);
    const env=workspaceEnvironment(this.options.sandbox,this.options.pathDirectories);
    const callAbort=new AbortController();
    this.activeAbort=callAbort;
    const signal=AbortSignal.any([this.options.signal,callAbort.signal]);
    const executor=this.options.executor??(this.options.sandbox.ue5?ue5Executor:defaultExecutor);

    let rawResult:HostRunExecResult;
    try{
      rawResult=await executor({
        command,
        timeoutMs,
        signal,
        cwd:this.options.sandbox.workspace,
        env,
        executable:this.options.codexExecutable,
        args,
      });
    }finally{
      if(this.activeAbort===callAbort)this.activeAbort=null;
    }

    const suffix=rawResult.failure?`\n[host_run failure: ${rawResult.failure}]`:'';
    const combinedOutput=rawResult.output+suffix;
    const modelTail=smartOutputTail(combinedOutput,this.modelOutputBytes,[process.env,env]);
    const reportTail=smartOutputTail(combinedOutput,this.reportOutputBytes,[process.env,env]);
    const entry:HostRunLedgerEntry={
      index,
      command:ledgerCommand,
      exitCode:rawResult.exitCode,
      durationMs:rawResult.durationMs,
      truncated:modelTail.truncated,
      failure:rawResult.failure,
    };
    this.records.push({...entry,outputTail:reportTail.text});
    this.options.onRecord?.(entry);

    return {
      exitCode:rawResult.exitCode,
      durationMs:rawResult.durationMs,
      outputTail:modelTail.text,
      truncated:modelTail.truncated,
    };
  }
}
