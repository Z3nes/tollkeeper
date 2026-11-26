// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import { t } from './i18n/index.ts';
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { SafeError, cliEnvironment, confined } from './security.ts';
import type { FailureDiagnostic } from './security.ts';

export interface ProcessRequest {
  executable:string; args:string[]; cwd:string; input?:string; timeoutMs:number;
  signal?:AbortSignal; onLine?:(line:string)=>void; maxOutputBytes?:number;
  /** Local configuration validation only: an empty project-local CLI home, without login access. */
  isolatedCodexHome?:boolean;
}
export interface ProcessResult { stdout:string; stderr:string; exitCode:number; durationMs:number; signal?:NodeJS.Signals|null; }
export async function runProcess(req:ProcessRequest):Promise<ProcessResult> {
  if (req.signal?.aborted) throw new SafeError('CANCELLED',t("errors.CANCELLED"));
  if (!path.isAbsolute(req.executable) || /\.(cmd|bat|ps1)$/i.test(req.executable)) throw new SafeError('SHELL_DENIED',t("errors.SHELL_DENIED"));
  const temp=path.join(req.cwd,'temp'); fs.mkdirSync(temp,{recursive:true});
  const env=cliEnvironment(temp);
  if(req.isolatedCodexHome){const home=confined(req.cwd,'codex-home');fs.mkdirSync(home,{recursive:true});env.CODEX_HOME=home;}
  return await new Promise((resolve,reject)=>{
    const started=Date.now(); let stdout='', stderr='', pending='', bytes=0;
    let failure:SafeError|undefined; let settled=false; let forceTimer:ReturnType<typeof setTimeout>|undefined;
    const outDecoder=new StringDecoder('utf8'),errDecoder=new StringDecoder('utf8');
    const child=spawn(req.executable,req.args,{cwd:req.cwd,env,shell:false,windowsHide:true,
      stdio:['pipe','pipe','pipe'],detached:process.platform!=='win32'});
    const stop=(error:SafeError)=>{
      if (failure) return; failure=error;
      if (child.pid) {
        if (process.platform==='win32') {
          const killer=spawn(path.join(process.env.SystemRoot ?? 'C:/Windows','System32/taskkill.exe'),['/PID',String(child.pid),'/T','/F'],{shell:false,windowsHide:true,stdio:'ignore'});
          killer.on('error',()=>child.kill());
          killer.on('close',code=>{if(code!==0)child.kill();});
        } else { try { process.kill(-child.pid,'SIGKILL'); } catch { child.kill('SIGKILL'); } }
      }
      forceTimer=setTimeout(()=>{child.kill();finish();},5000); forceTimer.unref();
    };
    const finish=(exitCode:number|null=null,signal:NodeJS.Signals|null=null)=>{
      if(settled)return; settled=true; clearTimeout(timer); if(forceTimer)clearTimeout(forceTimer);
      req.signal?.removeEventListener('abort',abort);
      const durationMs=Date.now()-started;
      if(failure){failure.diagnostic={...failureDiagnostic(failure,failure.diagnostic?.stage??'process'),exitCode,signal,durationMs};reject(failure);}
      else resolve({stdout,stderr,exitCode:exitCode??1,signal,durationMs});
    };
    const abort=()=>stop(new SafeError('CANCELLED',t("errors.CANCELLED")));
    const timer=setTimeout(()=>stop(new SafeError('TIMEOUT',t("errors.TIMEOUT"))),req.timeoutMs);
    req.signal?.addEventListener('abort',abort,{once:true});
    if(req.signal?.aborted)abort();
    const take=(data:Buffer,isError:boolean)=>{
      if(failure)return;
      bytes+=data.length;
      if(bytes>(req.maxOutputBytes??4*1024*1024)){stop(new SafeError('OUTPUT_LIMIT',t("errors.OUTPUT_LIMIT")));return;}
      const chunk=isError?errDecoder.write(data):outDecoder.write(data);
      if(isError){stderr+=chunk;return;}
      stdout+=chunk; pending+=chunk;
      let newline:number;
      while((newline=pending.indexOf('\n'))>=0){ const line=pending.slice(0,newline);pending=pending.slice(newline+1);
        if(req.onLine)try{req.onLine(line);}catch(e){stop(e instanceof SafeError?e:new SafeError('PROTOCOL_ERROR',t("errors.PROTOCOL_ERROR.3")));return;}
      }
    };
    child.stdout.on('data',data=>take(data,false));child.stderr.on('data',data=>take(data,true));
    child.on('error',(e:NodeJS.ErrnoException)=>{
      failure??=new SafeError('SPAWN_FAILED',t("errors.SPAWN_FAILED.2"));
      failure.diagnostic={...failureDiagnostic(failure,'spawn'),spawnError:e.code==='ENOENT'||e.code==='EACCES'||e.code==='EPERM'?e.code:'other'};finish();
    });
    child.on('close',(code,signal)=>{
      stdout+=outDecoder.end();stderr+=errDecoder.end();
      if(!failure&&pending.trim()&&req.onLine)try{req.onLine(pending);}catch(e){failure=e instanceof SafeError?e:new SafeError('PROTOCOL_ERROR',t("errors.PROTOCOL_ERROR.3"));}
      finish(code,signal);
    });
    child.stdin.on('error',()=>{});child.stdin.end(req.input??'');
  });
}

/** Fixed categories and canned startup summaries, never redacted excerpts of untrusted CLI text. */
export function failureDiagnostic(error:SafeError,stage:string,result?:ProcessResult):FailureDiagnostic {
  const categories:Record<string,string>={SPAWN_FAILED:'spawn',CLI_ARGUMENT_UNSUPPORTED:'arguments',CLI_CONFIG_UNSUPPORTED:'configuration',
    CLI_CONFIG_INVALID:'configuration',CLI_STARTUP_VALIDATION_UNSUPPORTED:'configuration',MODEL_CATALOG_INVALID:'model-catalog',
    CLI_PERMISSION_DENIED:'permissions',CLI_VERSION_UNVERIFIED:'version',AUTH_REQUIRED:'authentication',SUBSCRIPTION_REQUIRED:'authentication',
    RATE_LIMIT:'quota',MODEL_UNAVAILABLE:'model',TRANSIENT:'transport',PROTOCOL_ERROR:'protocol',INCOMPLETE_RESULT:'protocol',
    TOOL_VIOLATION:'tool-isolation',CLI_TOOL_ISOLATION_UNSUPPORTED:'tool-isolation',TIMEOUT:'timeout',CANCELLED:'cancellation',OUTPUT_LIMIT:'output-limit'};
  return {...error.diagnostic,stage,category:categories[error.code]??'unknown',
    exitCode:result?(result.signal?null:result.exitCode):error.diagnostic?.exitCode??null,
    signal:result?.signal??error.diagnostic?.signal??null,durationMs:result?.durationMs??error.diagnostic?.durationMs??null,
    startupError:error.diagnostic?.startupError??null};
}

/** Reads a provider-stated retry delay ("retry-after: 30", "try again in 5 minutes", "resets_in_seconds": 90). Null when absent. */
export function parseRetryAfterMs(text:string):number|null {
  const unit=(u:string|undefined):number=>{const v=(u??'s').toLowerCase();return v.startsWith('ms')||v.startsWith('milli')?1:v.startsWith('h')?3600000:v.startsWith('d')?86400000:v.startsWith('m')?60000:1000;};
  const patterns=[/retry[-_ ]?after(?:[-_ ]?(ms|seconds|secs?))?["']?\s*[:=]?\s*["']?(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)?/i,
    /(?:try|retry) again in\s+()(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?)/i,
    /resets?[-_ ]?in[-_ ]?(seconds|secs?|ms)["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)()/i];
  for(const p of patterns){
    const m=text.match(p);if(!m)continue;
    const ms=Number(m[2])*unit(m[3]||m[1]||undefined);
    if(Number.isFinite(ms)&&ms>0)return Math.min(Math.max(Math.ceil(ms),1000),24*3600000);
  }
  return null;
}
export function classifyFailure(text:string):SafeError {
  const startup=(code:string,message:string,summary:string)=>{
    const e=new SafeError(code,message);e.diagnostic={...failureDiagnostic(e,'cli-startup'),startupError:summary};return e;
  };
  if(/model_providers contains reserved built-in provider IDs/i.test(text))return startup('CLI_CONFIG_UNSUPPORTED',
    t("process.1"),'Built-in provider overrides are unsupported.');
  if(/failed to (?:parse|read|load) model_catalog_json/i.test(text))return startup('MODEL_CATALOG_INVALID',
    t("process.2"),'The local model catalog could not be loaded.');
  if(/unexpected argument|unrecognized (?:option|subcommand)|unknown (?:argument|option|feature|subcommand)/i.test(text))return startup('CLI_ARGUMENT_UNSUPPORTED',
    t("process.3"),'A required CLI option or feature is unsupported.');
  if(/failed to (?:load|parse) (?:configuration|config)|error (?:loading|parsing) (?:configuration|config)|unknown (?:field|variant)|invalid type:/i.test(text))return startup('CLI_CONFIG_INVALID',
    t("process.4"),'CLI startup configuration is invalid.');
  if(/permission denied|access is denied|access denied \(os error/i.test(text))return startup('CLI_PERMISSION_DENIED',
    t("process.5"),'Local access was denied; permissions were not expanded.');
  if(/rate.?limit|quota|usage.limit|insufficient_quota|429/i.test(text)){
    const e=new SafeError('RATE_LIMIT',t("errors.RATE_LIMIT"));e.retryAfterMs=parseRetryAfterMs(text);return e;
  }
  if(/model.*(not.found|not.supported|unavailable|does not exist|access)|invalid.model/i.test(text))return new SafeError('MODEL_UNAVAILABLE',t("errors.MODEL_UNAVAILABLE"));
  if(/unauthorized|not.logged|authentication|401|403|login/i.test(text))return new SafeError('AUTH_REQUIRED',t("errors.AUTH_REQUIRED"));
  if(/503|502|connection|network|socket|stream disconnected|temporarily|timed out|dns/i.test(text))return new SafeError('TRANSIENT',t("errors.TRANSIENT"),true);
  return new SafeError('PROVIDER_FAILED',t("errors.PROVIDER_FAILED.2"));
}
