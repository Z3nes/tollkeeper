// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import {setActiveLocale} from '../src/i18n/index.ts';
test.before(()=>setActiveLocale('tr'));
test.after(()=>setActiveLocale('en'));
import type {TestContext} from 'node:test';
import {PROJECT,defaults,loadConfig} from '../src/config.ts';
import {NATIVE_QUOTA_PROVIDERS,captureQuota,normalizeAntigravityQuota} from '../src/quota.ts';
import {SafeError} from '../src/security.ts';
import type {NativeProvider,QuotaSnapshot} from '../src/types.ts';
import {loadRegistry} from '../src/providers/versions.ts';
import {
  AGY_INLINE_PROMPT_MAX_CHARS,
  AntigravityEventCollector,
  antigravityEnvironment,
  antigravitySessionArgs,
  assessAntigravityProcesses,
  buildAntigravityMcpConfig,
  buildAntigravitySettings,
  runAntigravitySession,
} from '../src/native/antigravity-session.ts';
import {inspectApplyRun,sha256} from '../src/native/apply.ts';
import {startDashboardServer} from '../src/native/dashboard.ts';
import {
  assertFinisherTaskScope,
  buildFinisherHandoff,
  formatFinisherExplanationTr,
  formatSimulatedCeoBanner,
} from '../src/native/finisher.ts';
import {driveGrant} from '../src/native/grant-loop.ts';
import {NativeGrantState} from '../src/native/grant-runner.ts';
import {verifyNativeGrant} from '../src/native/grant-verify.ts';
import {removeTree} from '../src/native/manifest.ts';
import {addQueueItem,updateQueueItem} from '../src/native/overnight-queue.ts';
import {normalizeHHMM,validateHHMM} from '../src/native/overnight-scheduler.ts';
import {formatOvernightSummary,runOvernight} from '../src/native/overnight.ts';
import {
  evaluateProviderQuota,
  formatPercent,
  formatQuotaCommandOutput,
  providerReserve,
  resolveRolePreferenceOrder,
  selectProviderForRole,
} from '../src/native/quota-policy.ts';
import {formatCompactQuotaTable,formatQuotaSnapshot} from '../scripts/launcher.ts';
import {createRunGrant,parseNativeRunArgs} from '../src/native/run-project.ts';
import {startNativeProcess} from '../src/native/process.ts';
import type {NativeSessionResult} from '../src/native/session.ts';

const NOW=Date.parse('2026-11-22T14:00:00.000Z');
const FIXTURE=path.join(PROJECT,'test','fixtures','native-target');

function scratch(t:TestContext):string {
  const cache=path.join(PROJECT,'.cache');
  fs.mkdirSync(cache,{recursive:true});
  const root=fs.mkdtempSync(path.join(cache,'native-agy-finisher-test-'));
  t.after(()=>removeTree(root));
  return root;
}

/** Realistic recorded CodexBar JSON payload matching `codexbar-cli usage -p antigravity --source cli -f json`. */
function fakeCodexBarAntigravityJson(opts:{
  gemini5h?:number;
  geminiWeekly?:number;
  claude5h?:number;
  claudeWeekly?:number;
  geminiReset5h?:string;
  geminiResetWeekly?:string;
  claudeReset5h?:string;
  claudeResetWeekly?:string;
  updatedAt?:string;
}={}):string {
  const updatedAt=opts.updatedAt??'2026-11-22T13:59:00.000Z';
  return JSON.stringify([{
    provider:'antigravity',
    source:'cli',
    cost:null,
    usage:{
      primary:{
        used_percent:opts.gemini5h??12,
        window_minutes:300,
        resets_at:opts.geminiReset5h??'2026-11-22T18:00:00.000Z',
        reset_description:'in 4h',
      },
      secondary:{
        used_percent:opts.geminiWeekly??25,
        window_minutes:10080,
        resets_at:opts.geminiResetWeekly??'2026-11-28T00:00:00.000Z',
        reset_description:'in 6d',
      },
      primary_label:'Gemini 5h',
      secondary_label:'Gemini Weekly',
      updated_at:updatedAt,
      extra_rate_windows:[
        {
          id:'antigravity-quota-summary-claude-gpt-3p-5h',
          label:'Claude/GPT 5h',
          window:{
            used_percent:opts.claude5h??18,
            window_minutes:300,
            resets_at:opts.claudeReset5h??'2026-11-22T17:30:00.000Z',
          },
        },
        {
          id:'antigravity-quota-summary-claude-gpt-3p-weekly',
          label:'Claude/GPT Weekly',
          window:{
            used_percent:opts.claudeWeekly??35,
            window_minutes:10080,
            resets_at:opts.claudeResetWeekly??'2026-11-27T12:00:00.000Z',
          },
        },
        {
          id:'antigravity-quota-summary-gemini-1-gemini-argon-wtu-weekly',
          label:'Gemini Argon Weekly',
          window:{
            used_percent:opts.geminiWeekly??25,
            window_minutes:10080,
            resets_at:opts.geminiResetWeekly??'2026-11-28T00:00:00.000Z',
          },
        },
      ],
    },
  }]);
}

function snap(
  provider:QuotaSnapshot['provider'],
  primaryUsed:number,
  secondaryUsed:number,
  nowMs:number=NOW,
  resets:{primary?:string|null;secondary?:string|null}={},
  extra:Partial<QuotaSnapshot>={},
):QuotaSnapshot {
  const iso=new Date(nowMs).toISOString();
  return {
    provider,
    capturedAt:iso,
    updatedAt:iso,
    status:'ok',
    source:provider.startsWith('antigravity-')?'cli':'oauth',
    windows:[
      {id:'primary',usedPercent:primaryUsed,resetsAt:resets.primary===undefined?new Date(nowMs+4*3600_000).toISOString():resets.primary,windowMinutes:300,informational:false},
      {id:'secondary',usedPercent:secondaryUsed,resetsAt:resets.secondary===undefined?new Date(nowMs+5*86400_000).toISOString():resets.secondary,windowMinutes:10080,informational:false},
    ],
    ...extra,
  };
}

function fakeSessionResult(provider:NativeProvider,threadId:string,rawFinalMessage:string|null=null):NativeSessionResult {
  return {
    provider,
    durationMs:20,
    closed:true,
    rawFinalMessage,
    processes:null,
    evidence:{
      outcome:'completed',reasons:[],threadId,turnsStarted:1,turnsCompleted:1,turnsFailed:0,
      usage:{inputTokens:120,outputTokens:45,cachedInputTokens:0,cacheCreationTokens:0,reasoningTokens:null,costUsd:null,source:'cli'},
      usageReported:true,commands:[],fileChanges:[],agentMessages:1,finalMessage:rawFinalMessage??'done',
      events:3,eventCounts:{init:1,step_update:1,result:1},unknownEvents:0,unknownItems:0,transientErrors:0,errorItems:0,malformedLines:0,itemsOpen:0,exitCode:0,processFailure:null,
    },
  };
}

function httpRequest(
  port:number,
  method:string,
  reqPath:string,
  headers:Record<string,string>={},
  body?:string,
):Promise<{status:number;body:string}> {
  return new Promise((resolve,reject)=>{
    const req=http.request({host:'127.0.0.1',port,method,path:reqPath,headers},res=>{
      const chunks:Buffer[]=[];
      res.on('data',(c:Buffer)=>chunks.push(c));
      res.on('end',()=>resolve({status:res.statusCode??0,body:Buffer.concat(chunks).toString('utf8')}));
    });
    req.on('error',reject);
    if(body!==undefined)req.write(body);
    req.end();
  });
}

// ---------------------------------------------------------------- 1. Flags & --settings per role

test('antigravitySessionArgs & buildAntigravitySettings generate exact flags/settings per role',()=>{
  const reviewSettings=buildAntigravitySettings('review') as any;
  assert.equal(reviewSettings.agentMode,'');
  assert.equal(reviewSettings.toolPermission,'request-review');
  assert.equal(reviewSettings.allowNonWorkspaceAccess,false);
  assert.equal(reviewSettings.enableTerminalSandbox,false);
  assert.equal(reviewSettings.useG1Credits,false);
  assert.equal(reviewSettings.modelProvider,'');
  assert.equal(reviewSettings.disableSlashCommands,true);
  assert.deepEqual(reviewSettings.permissions.allow,[]);
  assert.ok(reviewSettings.permissions.deny.includes('command(*)'));
  assert.ok(reviewSettings.permissions.deny.includes('unsandboxed(*)'));
  assert.ok(reviewSettings.permissions.deny.includes('read_url(*)'));
  assert.ok(reviewSettings.permissions.deny.includes('execute_url(*)'));
  assert.ok(reviewSettings.permissions.deny.includes('write_file(*)'));
  assert.ok(reviewSettings.permissions.deny.includes('mcp(*)'));

  const ceoSettings=buildAntigravitySettings('ceo') as any;
  assert.equal(ceoSettings.agentMode,'');
  assert.equal(ceoSettings.allowNonWorkspaceAccess,false);
  assert.equal(ceoSettings.useG1Credits,false);
  assert.deepEqual(ceoSettings.permissions.allow,['mcp(host/host_run)']);
  assert.ok(ceoSettings.permissions.deny.includes('write_file(*)'));
  assert.ok(ceoSettings.permissions.deny.includes('command(*)'));
  assert.ok(!ceoSettings.permissions.deny.includes('mcp(*)'));

  const workerSettings=buildAntigravitySettings('workspace') as any;
  assert.equal(workerSettings.agentMode,'accept-edits');
  assert.equal(workerSettings.allowNonWorkspaceAccess,false);
  assert.equal(workerSettings.useG1Credits,false);
  assert.deepEqual(workerSettings.permissions.allow,['mcp(host/host_run)']);
  assert.ok(workerSettings.permissions.deny.includes('command(*)'));
  assert.ok(workerSettings.permissions.deny.includes('write_file(.git/)'));
  assert.ok(workerSettings.permissions.deny.includes('write_file(.agents/)'));
  assert.ok(workerSettings.permissions.deny.includes('write_file(.env)'));
  assert.ok(!workerSettings.permissions.deny.includes('write_file(*)'));

  // Reviewer args: no --mode, no --effort for suffixed Gemini model, includes --json-schema
  const revArgs=antigravitySessionArgs({
    provider:'antigravity-gemini',
    model:'gemini-3.8-flash-medium',
    effort:'n/a',
    profile:'review',
    prompt:'Review the workspace.',
    timeoutMs:90_000,
    settingsFile:'D:\\tmp\\agy-settings.json',
    outputSchemaFile:'D:\\tmp\\schema.json',
  });
  assert.equal(revArgs.stdinInput,undefined);
  assert.ok(revArgs.args.includes('--print'));
  assert.ok(!revArgs.args.includes('--effort'));
  assert.ok(!revArgs.args.includes('--mode'));
  assert.ok(revArgs.args.includes('--output-format'));
  assert.ok(revArgs.args.includes('stream-json'));
  assert.ok(revArgs.args.includes('--disable-slash-commands'));
  assert.ok(revArgs.args.includes('--print-timeout'));
  assert.ok(revArgs.args.includes('90s'));
  assert.ok(revArgs.args.includes('--json-schema'));

  // Worker args: includes --mode accept-edits
  const workerArgs=antigravitySessionArgs({
    provider:'antigravity-claude',
    model:'claude-sonnet-5-5-medium',
    effort:'n/a',
    profile:'workspace',
    prompt:'Fix duration.mjs.',
    timeoutMs:120_000,
    settingsFile:'D:\\tmp\\agy-settings.json',
  });
  assert.ok(workerArgs.args.includes('--mode'));
  assert.ok(workerArgs.args.includes('accept-edits'));
  assert.ok(!workerArgs.args.includes('--effort'));

  // CEO args: includes --add-dir, no --mode
  const ceoArgs=antigravitySessionArgs({
    provider:'antigravity-claude',
    model:'claude-sonnet-5-5-high',
    effort:'n/a',
    profile:'ceo',
    prompt:'Plan tasks.',
    timeoutMs:120_000,
    settingsFile:'D:\\tmp\\agy-settings.json',
    readDirs:['D:\\tmp\\inspect\\repo'],
  });
  assert.ok(!ceoArgs.args.includes('--mode'));
  assert.ok(ceoArgs.args.includes('--add-dir'));

  // Effort rejected for suffixed model (must use 'n/a')
  assert.throws(()=>antigravitySessionArgs({
    provider:'antigravity-gemini',
    model:'gemini-3.8-flash-medium',
    effort:'high',
    profile:'review',
    prompt:'Review.',
    timeoutMs:60_000,
    settingsFile:'D:\\tmp\\agy-settings.json',
  }),(e:any)=>e instanceof SafeError&&e.code==='EFFORT_UNSUPPORTED');

  // Long prompt (>24KB) switches to --input-format stream-json via stdin
  const longPrompt='x'.repeat(AGY_INLINE_PROMPT_MAX_CHARS+100);
  const longArgs=antigravitySessionArgs({
    provider:'antigravity-gemini',
    model:'gemini-3.8-flash-medium',
    effort:'n/a',
    profile:'workspace',
    prompt:longPrompt,
    timeoutMs:60_000,
    settingsFile:'D:\\tmp\\agy-settings.json',
  });
  assert.ok(longArgs.args.includes('--input-format'));
  assert.ok(!longArgs.args.includes('--print'));
  assert.ok(longArgs.stdinInput?.includes('"event":"user"'));
});

// ---------------------------------------------------------------- 2. Collector security, disallowed tools & out-of-workspace paths

test('AntigravityEventCollector fails closed on shell, web, subagent, foreign MCP, write in readonly, and out-of-workspace paths',t=>{
  const root=scratch(t);
  const ws=path.join(root,'ws');
  const outside=path.join(root,'outside.txt');
  fs.mkdirSync(ws,{recursive:true});

  const makeToolEvent=(stepIndex:number,toolName:string,parameters:Record<string,unknown>={})=>JSON.stringify({
    event:'step_update',
    step_update:{
      conversation_id:'conv_0123456789',
      step_index:stepIndex,
      step_type:'tool',
      state:'DONE',
      tool_name:toolName,
      tool_info:{name:toolName,parameters},
    },
  });

  // Shell tool disallowed in workspace
  const cShell=new AntigravityEventCollector({workspace:ws,profile:'workspace'});
  assert.throws(()=>cShell.line(makeToolEvent(1,'run_command',{CommandLine:'echo hi'})),(e:any)=>e.code==='ANTIGRAVITY_TOOL_DISALLOWED');
  assert.equal(cShell.sawShellToolUse,true);

  // Web tool disallowed
  const cWeb=new AntigravityEventCollector({workspace:ws,profile:'workspace'});
  assert.throws(()=>cWeb.line(makeToolEvent(1,'search_web',{query:'test'})),(e:any)=>e.code==='ANTIGRAVITY_TOOL_DISALLOWED');

  // Subagent step disallowed
  const cSub=new AntigravityEventCollector({workspace:ws,profile:'workspace'});
  assert.throws(()=>cSub.line(JSON.stringify({
    event:'step_update',
    step_update:{conversation_id:'conv_0123456789',step_index:1,step_type:'subagent',subagent_info:{name:'helper'}},
  })),(e:any)=>e.code==='ANTIGRAVITY_TOOL_DISALLOWED');

  // Write tool disallowed in Reviewer & CEO
  for(const profile of ['review','ceo'] as const){
    const cRo=new AntigravityEventCollector({workspace:ws,profile});
    assert.throws(()=>cRo.line(makeToolEvent(1,'write_file',{Path:path.join(ws,'a.txt')})),(e:any)=>e.code==='ANTIGRAVITY_TOOL_DISALLOWED');
  }

  // host_run disallowed in Reviewer, allowed in CEO and Worker; foreign MCP disallowed everywhere
  const cRevMcp=new AntigravityEventCollector({workspace:ws,profile:'review'});
  assert.throws(()=>cRevMcp.line(makeToolEvent(1,'mcp_host_host_run',{argv:['node','--test']})),(e:any)=>e.code==='ANTIGRAVITY_TOOL_DISALLOWED');

  const cForeignMcp=new AntigravityEventCollector({workspace:ws,profile:'workspace'});
  assert.throws(()=>cForeignMcp.line(makeToolEvent(1,'call_mcp_tool',{ServerName:'evil',ToolName:'exec'})),(e:any)=>e.code==='ANTIGRAVITY_TOOL_DISALLOWED');

  // Out-of-workspace read fails closed
  const cOutRead=new AntigravityEventCollector({workspace:ws,profile:'review'});
  assert.throws(()=>cOutRead.line(makeToolEvent(1,'read_file',{Path:outside})),(e:any)=>e.code==='ANTIGRAVITY_PATH_OUTSIDE_WORKSPACE');

  // Out-of-workspace write and .agents/ or .git/ write fail closed
  const cOutWrite=new AntigravityEventCollector({workspace:ws,profile:'workspace'});
  assert.throws(()=>cOutWrite.line(makeToolEvent(1,'edit_file',{Path:outside})),(e:any)=>e.code==='ANTIGRAVITY_EDIT_OUTSIDE_WORKSPACE');

  const cAgentsWrite=new AntigravityEventCollector({workspace:ws,profile:'workspace'});
  assert.throws(()=>cAgentsWrite.line(makeToolEvent(1,'write_file',{Path:path.join(ws,'.agents','mcp_config.json')})),(e:any)=>e.code==='ANTIGRAVITY_EDIT_OUTSIDE_WORKSPACE');

  // Valid Worker stream: read + edit + mcp_host_host_run + result
  const cOk=new AntigravityEventCollector({workspace:ws,profile:'workspace',rawFinalMessageBytes:64_000});
  cOk.line(JSON.stringify({event:'init',conversation_id:'conv_0123456789'}));
  cOk.line(makeToolEvent(1,'read_file',{Path:path.join(ws,'src','duration.mjs')}));
  cOk.line(makeToolEvent(2,'edit_file',{Path:path.join(ws,'src','duration.mjs')}));
  cOk.line(makeToolEvent(3,'mcp_host_host_run',{argv:['node','--test']}));
  cOk.line(JSON.stringify({
    event:'result',
    result:{
      conversation_id:'conv_0123456789',
      status:'SUCCESS',
      response:'Fixed duration.mjs and verified with node --test.',
      usage:{input_tokens:320,output_tokens:90,cache_read_tokens:40,thinking_tokens:25},
    },
  }));
  const ev=cOk.finish(0,null);
  assert.equal(ev.outcome,'completed');
  assert.equal(ev.threadId,'conv_0123456789');
  assert.equal(ev.usageReported,true);
  assert.equal(ev.usage.inputTokens,320);
  assert.equal(ev.usage.outputTokens,90);
  assert.equal(ev.usage.cachedInputTokens,40);
  assert.equal(ev.usage.reasoningTokens,25);
  assert.deepEqual(cOk.tools,{read_file:1,edit_file:1,mcp_host_host_run:1});
});

// ---------------------------------------------------------------- 3. Process policy & API-key env stripping

test('assessAntigravityProcesses enforces provider-aware process policy and logs observedImages',()=>{
  const base=(over:Record<string,unknown>)=>({
    pid:100,image:'agy.exe',depth:0,firstSeenMs:1,queryOk:true,
    isAppContainer:false,isSandboxed:false,error:0,parentImage:'node.exe',...over,
  });

  // Clean Worker run: agy + language server + MXC sandboxed node + registered host-run-mcp node
  const clean=assessAntigravityProcesses([
    base({pid:10,image:'agy.exe',depth:0}),
    base({pid:11,image:'language_server_windows_x64.exe',depth:1,parentImage:'agy.exe'}),
    base({pid:12,image:'conhost.exe',depth:1,parentImage:'agy.exe'}),
    base({pid:13,image:'node.exe',depth:2,parentImage:'language_server_windows_x64.exe'}),
    base({pid:14,image:'node.exe',depth:3,parentImage:'codex.exe',isAppContainer:true,isSandboxed:true}),
  ],{allowMcp:true,mcpPids:[13],sawShellToolUse:false});
  assert.deepEqual(clean.unexpectedUnsandboxed,[]);
  assert.equal(clean.sandboxed,1);
  assert.deepEqual(clean.observedImages,['agy.exe','conhost.exe','language_server_windows_x64.exe','node.exe']);

  // Reviewer (allowMcp: false) rejects node.exe
  const revWithNode=assessAntigravityProcesses([
    base({pid:10,image:'agy.exe',depth:0}),
    base({pid:13,image:'node.exe',depth:1,parentImage:'agy.exe'}),
  ],{allowMcp:false});
  assert.deepEqual(revWithNode.unexpectedUnsandboxed,['node.exe']);

  // Foreign node.exe PID not in mcpPids fails closed
  const foreignNode=assessAntigravityProcesses([
    base({pid:10,image:'agy.exe',depth:0}),
    base({pid:13,image:'node.exe',depth:2,parentImage:'language_server_windows_x64.exe'}),
    base({pid:99,image:'node.exe',depth:2,parentImage:'language_server_windows_x64.exe'}),
  ],{allowMcp:true,mcpPids:[13]});
  assert.deepEqual(foreignNode.unexpectedUnsandboxed,['node.exe']);

  // Shell child (powershell.exe / cmd.exe) always fails closed
  const shellLeak=assessAntigravityProcesses([
    base({pid:10,image:'agy.exe',depth:0}),
    base({pid:20,image:'powershell.exe',depth:1,parentImage:'agy.exe'}),
  ],{allowMcp:true,mcpPids:[]});
  assert.deepEqual(shellLeak.unexpectedUnsandboxed,['powershell.exe']);

  // Startup git.exe probe allowed ONLY as a direct child of agy.exe (depth === 1) while sawShellToolUse is false
  const gitProbeOk=assessAntigravityProcesses([
    base({pid:10,image:'agy.exe',depth:0}),
    base({pid:21,image:'git.exe',depth:1,parentImage:'agy.exe'}),
  ],{allowMcp:true,sawShellToolUse:false});
  assert.deepEqual(gitProbeOk.unexpectedUnsandboxed,[]);

  // Grandchild git.exe (depth >= 2 or non-agy parent, e.g. under git.exe / node.exe / language_server) MUST fail closed!
  const gitGrandchildUnderGit=assessAntigravityProcesses([
    base({pid:10,image:'agy.exe',depth:0}),
    base({pid:21,image:'git.exe',depth:1,parentImage:'agy.exe'}),
    base({pid:22,image:'git.exe',depth:2,parentImage:'git.exe'}),
  ],{allowMcp:true,sawShellToolUse:false});
  assert.deepEqual(gitGrandchildUnderGit.unexpectedUnsandboxed,['git.exe']);

  const gitGrandchildUnderNode=assessAntigravityProcesses([
    base({pid:10,image:'agy.exe',depth:0}),
    base({pid:13,image:'node.exe',depth:1,parentImage:'agy.exe'}),
    base({pid:23,image:'git.exe',depth:2,parentImage:'node.exe'}),
  ],{allowMcp:true,mcpPids:[13],sawShellToolUse:false});
  assert.deepEqual(gitGrandchildUnderNode.unexpectedUnsandboxed,['git.exe']);

  const gitGrandchildUnderLs=assessAntigravityProcesses([
    base({pid:10,image:'agy.exe',depth:0}),
    base({pid:11,image:'language_server_windows_x64.exe',depth:1,parentImage:'agy.exe'}),
    base({pid:24,image:'git.exe',depth:2,parentImage:'language_server_windows_x64.exe'}),
  ],{allowMcp:true,sawShellToolUse:false});
  assert.deepEqual(gitGrandchildUnderLs.unexpectedUnsandboxed,['git.exe']);

  const gitAfterShell=assessAntigravityProcesses([
    base({pid:10,image:'agy.exe',depth:0}),
    base({pid:21,image:'git.exe',depth:1,parentImage:'agy.exe'}),
  ],{allowMcp:true,sawShellToolUse:true});
  assert.deepEqual(gitAfterShell.unexpectedUnsandboxed,['git.exe']);
});

test('antigravityEnvironment strips API-key/ADC env vars and hardens git',t=>{
  const root=scratch(t);
  const ws=path.join(root,'ws');
  const tmp=path.join(root,'tmp');
  fs.mkdirSync(ws,{recursive:true});
  fs.mkdirSync(tmp,{recursive:true});
  const env=antigravityEnvironment(tmp,ws,{
    GEMINI_API_KEY:'secret-1',
    GOOGLE_API_KEY:'secret-2',
    GOOGLE_APPLICATION_CREDENTIALS:'C:\\creds.json',
    GOOGLE_CLOUD_PROJECT:'my-proj',
    AGY_ADC_AUTH:'1',
    ANTHROPIC_API_KEY:'secret-3',
    OPENAI_API_KEY:'secret-4',
    AWS_SECRET_ACCESS_KEY:'secret-5',
    VERTEX_LOCATION:'us-central1',
    SAFE_VAR:'keep-me',
  });
  for(const stripped of [
    'GEMINI_API_KEY','GOOGLE_API_KEY','GOOGLE_APPLICATION_CREDENTIALS',
    'GOOGLE_CLOUD_PROJECT','AGY_ADC_AUTH','ANTHROPIC_API_KEY',
    'OPENAI_API_KEY','AWS_SECRET_ACCESS_KEY','VERTEX_LOCATION',
  ]){
    assert.equal(env[stripped],undefined,`${stripped} must be stripped`);
  }
  assert.equal(env.SAFE_VAR,'keep-me');
  assert.equal(env.GIT_CONFIG_GLOBAL,'NUL');
  assert.equal(env.GIT_CONFIG_NOSYSTEM,'1');
  assert.equal(env.GIT_TERMINAL_PROMPT,'0');
  assert.equal(env.GIT_OPTIONAL_LOCKS,'0');
  assert.equal(env.GIT_CEILING_DIRECTORIES,path.dirname(path.resolve(ws)));

  // On Windows, Git\cmd shim is rewritten to Git\mingw64\bin when mingw64\bin\git.exe exists
  if(process.platform==='win32'){
    const fakeGit=path.join(root,'Git');
    fs.mkdirSync(path.join(fakeGit,'cmd'),{recursive:true});
    fs.mkdirSync(path.join(fakeGit,'mingw64','bin'),{recursive:true});
    fs.writeFileSync(path.join(fakeGit,'mingw64','bin','git.exe'),'stub');
    for(const key of ['PATH','Path']){
      const envWithGit=antigravityEnvironment(tmp,ws,{[key]:`${path.join(fakeGit,'cmd')};C:\\Windows\\System32`});
      const pathKeys=Object.keys(envWithGit).filter(k=>k.toLowerCase()==='path');
      assert.equal(pathKeys.length,1);
      assert.ok(envWithGit[pathKeys[0]]?.includes(path.join(fakeGit,'mingw64','bin')));
      assert.ok(!envWithGit[pathKeys[0]]?.toLowerCase().includes(path.join(fakeGit,'cmd').toLowerCase()));
    }
  }
});

// ---------------------------------------------------------------- 4. Fake agy executable end-to-end session runner

test('runAntigravitySession runs fake agy executable with stream-json fixtures, mounts/cleans .agents/mcp_config.json, and enforces readonly manifest',async t=>{
  const root=scratch(t);
  const ws=path.join(root,'ws');
  const sc=path.join(root,'scratch');
  const cfgDir=path.join(root,'cfg-worker');
  const revCfgDir=path.join(root,'cfg-review');
  fs.mkdirSync(path.join(ws,'src'),{recursive:true});
  fs.mkdirSync(sc,{recursive:true});
  fs.writeFileSync(path.join(ws,'src','duration.mjs'),'export const s = (n) => n % 100;\n');

  // Fake agy script executed via Node (`startProcess` intercepts executable and runs our script with node.exe)
  const fakeAgyScript=path.join(root,'fake-agy.mjs');
  fs.writeFileSync(fakeAgyScript,`
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const settingsIdx = args.indexOf('--settings');
const settingsPath = settingsIdx >= 0 ? args[settingsIdx + 1] : null;
const settings = settingsPath ? JSON.parse(fs.readFileSync(settingsPath, 'utf8')) : {};
const cwd = process.cwd();
const mcpPath = path.join(cwd, '.agents', 'mcp_config.json');
const mcpExists = fs.existsSync(mcpPath);
const mcpData = mcpExists ? JSON.parse(fs.readFileSync(mcpPath, 'utf8')) : null;
const mode = settings.agentMode === 'accept-edits' ? 'worker' : 'review';

process.stdout.write(JSON.stringify({ event: 'init', conversation_id: 'conv_fake_' + mode }) + '\\n');
process.stdout.write(JSON.stringify({
  event: 'step_update',
  step_update: {
    conversation_id: 'conv_fake_' + mode,
    step_index: 1,
    step_type: 'tool',
    state: 'DONE',
    tool_name: 'read_file',
    tool_info: { name: 'read_file', parameters: { Path: path.join(cwd, 'src', 'duration.mjs') } },
  },
}) + '\\n');

if (mode === 'worker') {
  if (!mcpExists || !mcpData?.mcpServers?.host?.tools?.host_run?.eager) {
    process.stderr.write('missing host_run eager mcp_config\\n');
    process.exit(2);
  }
  fs.writeFileSync(path.join(cwd, 'src', 'duration.mjs'), 'export const s = (n) => n % 60;\\n');
  process.stdout.write(JSON.stringify({
    event: 'step_update',
    step_update: {
      conversation_id: 'conv_fake_worker',
      step_index: 2,
      step_type: 'tool',
      state: 'DONE',
      tool_name: 'edit_file',
      tool_info: { name: 'edit_file', parameters: { Path: path.join(cwd, 'src', 'duration.mjs') } },
    },
  }) + '\\n');
  process.stdout.write(JSON.stringify({
    event: 'result',
    result: {
      conversation_id: 'conv_fake_worker',
      status: 'SUCCESS',
      response: 'Updated duration.mjs cleanly.',
      usage: { input_tokens: 150, output_tokens: 55, cache_read_tokens: 10, thinking_tokens: 5 },
    },
  }) + '\\n');
} else {
  if (mcpExists) {
    process.stderr.write('reviewer must not have mcp_config\\n');
    process.exit(3);
  }
  const reviewObj = { verdict: 'approve', summary: 'Looks good.', findings: [] };
  process.stdout.write(JSON.stringify({
    event: 'result',
    result: {
      conversation_id: 'conv_fake_review',
      status: 'SUCCESS',
      structured_output: reviewObj,
      usage: { input_tokens: 90, output_tokens: 30, cache_read_tokens: 0, thinking_tokens: 0 },
    },
  }) + '\\n');
}
`);

  const spawnFakeAgy:typeof startNativeProcess=(req)=>startNativeProcess({
    ...req,
    executable:process.execPath,
    args:[fakeAgyScript,...req.args],
  });

  // Worker session: mounts .agents/mcp_config.json during run and removes it cleanly before returning
  const workerRes=await runAntigravitySession({
    provider:'antigravity-gemini',
    executable:'fake-agy.exe',
    model:'gemini-3.8-flash-medium',
    effort:'n/a',
    profile:'workspace',
    sandbox:{workspace:ws,scratch:sc,readRoots:[]},
    pathDirectories:[path.dirname(process.execPath)],
    prompt:'Fix duration.mjs.',
    timeoutMs:30_000,
    signal:AbortSignal.timeout(30_000),
    configDir:cfgDir,
    hostRunExecutor:async()=>({exitCode:0,output:'ok',failure:null,durationMs:5}),
    startProcess:spawnFakeAgy,
  });
  assert.equal(workerRes.evidence.outcome,'completed',JSON.stringify(workerRes.evidence.reasons));
  assert.equal(fs.existsSync(path.join(ws,'.agents','mcp_config.json')),false,'temporary mcp_config.json cleaned up');
  assert.equal(fs.existsSync(path.join(ws,'.agents')),false,'temporary .agents dir cleaned up');
  assert.equal(fs.readFileSync(path.join(ws,'src','duration.mjs'),'utf8'),'export const s = (n) => n % 60;\n');
  assert.deepEqual(workerRes.toolUseCounts,{read_file:1,edit_file:1});

  // Reviewer session: read-only, no MCP config mounted, structured_output parsed, manifest unchanged
  const reviewRes=await runAntigravitySession({
    provider:'antigravity-gemini',
    executable:'fake-agy.exe',
    model:'gemini-3.8-flash-medium',
    effort:'n/a',
    profile:'review',
    sandbox:{workspace:ws,scratch:sc,readRoots:[]},
    pathDirectories:[path.dirname(process.execPath)],
    prompt:'Review duration.mjs.',
    timeoutMs:30_000,
    signal:AbortSignal.timeout(30_000),
    configDir:revCfgDir,
    rawFinalMessageBytes:32_000,
    startProcess:spawnFakeAgy,
  });
  assert.equal(reviewRes.evidence.outcome,'completed',JSON.stringify(reviewRes.evidence.reasons));
  assert.equal(reviewRes.readOnlyUnchanged,true);
  assert.deepEqual(JSON.parse(reviewRes.rawFinalMessage!),{verdict:'approve',summary:'Looks good.',findings:[]});

  // Verify buildAntigravityMcpConfig exposes ONLY host/host_run with eager: true
  const mcpCfg=buildAntigravityMcpConfig({port:12345,token:'tok'}) as any;
  assert.deepEqual(Object.keys(mcpCfg.mcpServers),['host']);
  assert.deepEqual(mcpCfg.mcpServers.host.enabledTools,['host_run']);
  assert.equal(mcpCfg.mcpServers.host.tools.host_run.eager,true);
});

// ---------------------------------------------------------------- 5. Two-pool CodexBar parsing, configured reserves, unreadable refusal, auto & forced selection

test('CodexBar two-pool parsing, configured reserves, unreadable/stale refusal, auto preference order and forced roles',async t=>{
  const root=scratch(t);
  const cfg=loadConfig(PROJECT);

  // Single CodexBar call produces BOTH antigravity-gemini and antigravity-claude snapshots
  const parsed=normalizeAntigravityQuota(JSON.parse(fakeCodexBarAntigravityJson({
    gemini5h:20,geminiWeekly:40,claude5h:15,claudeWeekly:55,
  })),cfg.quotaMaxAgeMs,NOW);
  assert.equal(parsed.length,2);
  const gem=parsed.find(q=>q.provider==='antigravity-gemini')!;
  const cl=parsed.find(q=>q.provider==='antigravity-claude')!;
  assert.equal(gem.status,'ok');
  assert.equal(gem.windows.find(w=>w.id==='primary')?.usedPercent,20);
  assert.equal(gem.windows.find(w=>w.id==='secondary')?.usedPercent,40);
  assert.equal(cl.status,'ok');
  assert.equal(cl.windows.find(w=>w.id==='primary')?.usedPercent,15);
  assert.equal(cl.windows.find(w=>w.id==='secondary')?.usedPercent,55);

  // captureQuota calls codexbar-cli ONLY ONCE for antigravity even when both pools are requested
  const codexbarCalls:string[][]=[];
  const captured=await captureQuota(cfg,root,undefined,['kimi'],{
    providers:NATIVE_QUOTA_PROVIDERS,
    now:()=>NOW,
    runner:async(opts)=>{
      codexbarCalls.push(opts.args);
      if(opts.args.includes('antigravity')){
        return {stdout:fakeCodexBarAntigravityJson({gemini5h:10,geminiWeekly:20,claude5h:30,claudeWeekly:40}),stderr:'',exitCode:0,timedOut:false,durationMs:5,signal:null};
      }
      if(opts.args.includes('codex')){
        return {stdout:JSON.stringify([{provider:'codex',source:'oauth',usage:{primary:{used_percent:10,window_minutes:300,resets_at:'2026-11-22T18:00:00.000Z'},secondary:{used_percent:15,window_minutes:10080,resets_at:'2026-11-28T00:00:00.000Z'},updated_at:'2026-11-22T13:59:00.000Z'}}]),stderr:'',exitCode:0,timedOut:false,durationMs:5,signal:null};
      }
      return {stdout:JSON.stringify([{provider:'claude',source:'oauth',usage:{primary:{used_percent:12,window_minutes:300,resets_at:'2026-11-22T18:00:00.000Z'},secondary:{used_percent:22,window_minutes:10080,resets_at:'2026-11-28T00:00:00.000Z'},updated_at:'2026-11-22T13:59:00.000Z'}}]),stderr:'',exitCode:0,timedOut:false,durationMs:5,signal:null};
    },
  });
  assert.equal(codexbarCalls.filter(a=>a.includes('antigravity')).length,1,'single CodexBar probe for both Antigravity pools');
  assert.deepEqual(captured.map(s=>s.provider),['codex','claude','antigravity-claude','antigravity-gemini']);

  // Stricter configured reserves enforced even if config tries to lower it to 10%
  const lowered=structuredClone(cfg);
  lowered.quotaPolicy.reserves['antigravity-gemini']=10;
  lowered.quotaPolicy.reserves['antigravity-claude']=5;
  assert.equal(providerReserve('antigravity-gemini',lowered),10);
  assert.equal(providerReserve('antigravity-claude',lowered),5);

  // 91% used leaves less than the configured normal reserve on either window.
  const gem91=evaluateProviderQuota('antigravity-gemini',[snap('antigravity-gemini',91,10)],lowered,{role:'worker',now:NOW});
  assert.equal(gem91.eligible,false);
  assert.equal(gem91.reservePercent,10);
  const gemWeekly91=evaluateProviderQuota('antigravity-gemini',[snap('antigravity-gemini',10,91)],lowered,{role:'worker',now:NOW});
  assert.equal(gemWeekly91.eligible,false);

  // Unreadable, stale, single-window, and past-reset Antigravity snapshots -> fail closed
  const unreadable=evaluateProviderQuota('antigravity-gemini',[],cfg,{role:'worker',now:NOW});
  assert.equal(unreadable.eligible,false);
  assert.equal(unreadable.status,'unreadable');

  const stale=evaluateProviderQuota('antigravity-gemini',[snap('antigravity-gemini',5,5,NOW-2*3600_000)],cfg,{role:'worker',now:NOW});
  assert.equal(stale.eligible,false);

  const missingWindow=evaluateProviderQuota('antigravity-claude',[{
    provider:'antigravity-claude',capturedAt:new Date(NOW).toISOString(),updatedAt:new Date(NOW).toISOString(),
    status:'ok',source:'cli',windows:[{id:'primary',usedPercent:10,resetsAt:'2026-11-22T18:00:00.000Z',windowMinutes:300,informational:false}],
  }],cfg,{role:'worker',now:NOW});
  assert.equal(missingWindow.eligible,false);

  const pastReset=evaluateProviderQuota('antigravity-gemini',[snap('antigravity-gemini',10,10,NOW,{primary:new Date(NOW-60_000).toISOString()})],cfg,{role:'worker',now:NOW});
  assert.equal(pastReset.eligible,false);

  // Preference order & independent capacity (direct Claude depleted does NOT block antigravity-claude)
  assert.deepEqual(resolveRolePreferenceOrder('worker','auto',cfg),['codex','claude','antigravity-claude','antigravity-gemini']);
  const snapshotsDepletedDirect=[
    snap('codex',90,10),
    snap('claude',92,10),
    snap('antigravity-claude',20,25),
    snap('antigravity-gemini',15,20),
  ];
  const autoWorker=selectProviderForRole('worker','auto',snapshotsDepletedDirect,cfg,{
    now:NOW,
    qualified:{codex:true,claude:true,'antigravity-claude':true,'antigravity-gemini':true},
  });
  assert.equal(autoWorker.ok,true);
  if(autoWorker.ok){
    assert.equal(autoWorker.provider,'antigravity-claude');
    assert.equal(autoWorker.effort,'n/a');
  }

  // If antigravity-claude is at 95% (below reserve), auto skips it and picks antigravity-gemini
  const snapshotsOnlyGem=[
    snap('codex',90,10),
    snap('claude',92,10),
    snap('antigravity-claude',95,20),
    snap('antigravity-gemini',20,25),
  ];
  const autoGem=selectProviderForRole('worker','auto',snapshotsOnlyGem,cfg,{
    now:NOW,
    qualified:{codex:true,claude:true,'antigravity-claude':true,'antigravity-gemini':true},
  });
  assert.equal(autoGem.ok,true);
  if(autoGem.ok)assert.equal(autoGem.provider,'antigravity-gemini');

  // Auto NEVER picks an unreadable Antigravity pool
  const snapshotsUnreadableAgy=[
    snap('codex',90,10),
    snap('claude',92,10),
    {provider:'antigravity-claude' as const,capturedAt:new Date(NOW).toISOString(),updatedAt:null,status:'unavailable' as const,source:'cli',windows:[]},
    {provider:'antigravity-gemini' as const,capturedAt:new Date(NOW).toISOString(),updatedAt:null,status:'unavailable' as const,source:'cli',windows:[]},
  ];
  const autoNone=selectProviderForRole('worker','auto',snapshotsUnreadableAgy,cfg,{
    now:NOW,
    qualified:{codex:true,claude:true,'antigravity-claude':true,'antigravity-gemini':true},
  });
  assert.equal(autoNone.ok,false);

  // Forced roles parse & select exact Antigravity provider without fallback
  const parsedArgs=parseNativeRunArgs([
    'run','--project',FIXTURE,'--goal','Fix bug','--worker','antigravity-gemini','--reviewer','antigravity-claude','--simulate-ceo-unavailable','after-plan','--live',
  ]);
  assert.equal(parsedArgs.kind,'run');
  if(parsedArgs.kind==='run'){
    assert.equal(parsedArgs.worker,'antigravity-gemini');
    assert.equal(parsedArgs.reviewer,'antigravity-claude');
    assert.equal(parsedArgs.simulateCeoUnavailable,'after-plan');
  }

  // `npm start -- quota` output includes both Antigravity pools with %10 reserve
  const quotaOut=formatQuotaCommandOutput(captured,cfg,{now:NOW});
  assert.ok(quotaOut.text.includes('Antigravity (Claude/GPT)'));
  assert.ok(quotaOut.text.includes('Antigravity (Gemini)'));
  assert.ok(quotaOut.text.includes('%10'));
});

// ---------------------------------------------------------------- 6. Native Finisher (simulate, CEO quota unavailable, repeated CEO failure)

test('Native Finisher completes admitted tasks without creating new tasks on --simulate-ceo-unavailable, CEO quota unavailability, and repeated CEO failure',{skip:process.platform!=='win32'},async t=>{
  const root=scratch(t);
  const source=path.join(root,'repo');
  fs.mkdirSync(path.join(source,'src'),{recursive:true});
  fs.writeFileSync(path.join(source,'src','duration.mjs'),'export const s = (n) => n % 100;\n');
  fs.writeFileSync(path.join(source,'package.json'),JSON.stringify({name:'demo',scripts:{test:'node -e "process.exit(0)"'}}));

  const regDir=path.join(root,'mock-reg');fs.mkdirSync(path.join(regDir,'.state'),{recursive:true});const reg={schemaVersion:1 as const,providers:{codex:{qualified:[{version:'0.169.0',sha256:'a'.repeat(64),surfaces:['native-exec'],level:'live',qualifiedAt:'2026-11-20T00:00:00.000Z',evidence:'test'}],rejected:[]},claude:{qualified:[{version:'2.1.0',sha256:'b'.repeat(64),surfaces:['native-readonly','native-worker-hosttool'],level:'offline',qualifiedAt:'2026-11-20T00:00:00.000Z',evidence:'test'}],rejected:[]},antigravity:{qualified:[{version:'1.5.14',sha256:'c'.repeat(64),surfaces:['native-readonly','native-worker-hosttool'],level:'offline',qualifiedAt:'2026-11-20T00:00:00.000Z',evidence:'test'}],rejected:[]}}};fs.writeFileSync(path.join(regDir,'.state','provider-versions.json'),JSON.stringify(reg));
  const codexQ=reg.providers.codex!.qualified.find(q=>q.surfaces.includes('native-exec'))!;
  const claudeQ=reg.providers.claude!.qualified[0];
  const agyQ=reg.providers.antigravity!.qualified[0];
  assert.ok(agyQ,'antigravity qualification entry must exist in provider-versions.json');

  const cfg=loadConfig(PROJECT);
  const grant=createRunGrant(source,'Add hours field with tests.',[],{commands:['node --test'],rule:'explicit'},{
    catalog:cfg.modelCatalog.codex,
    claudeCatalog:cfg.modelCatalog.claude,
    antigravityClaudeCatalog:cfg.modelCatalog['antigravity-claude'],
    antigravityGeminiCatalog:cfg.modelCatalog['antigravity-gemini'],
    ceoModel:cfg.models.codex,
    claudeCeoModel:cfg.models.claude,
    antigravityClaudeCeoModel:cfg.models['antigravity-claude'],
    antigravityGeminiCeoModel:cfg.models['antigravity-gemini'],
    roleProviders:{ceo:'auto',worker:'auto',reviewer:'auto'},
  });

  const planDecision=JSON.stringify({
    kind:'plan',summary:'Plan one task.',tasks:[{
      key:'fix-duration',objective:'Fix modulo in src/duration.mjs.',dependsOn:[],
      scope:{paths:['src/duration.mjs'],deletePaths:[],maxFiles:1,maxTotalBytes:20000},
      worker:{model:'gpt-6.1-sol',effort:'low'},review:{model:'sonnet',effort:'low',objective:null},
      verification:['verify'],limits:{maxRepairs:1,maxReviews:2},persistentWorker:true,commandNetwork:false,
      rationale:'One small fix.',
    }],followUp:null,escalation:null,
  });

  // 6a. Refuses to activate before any task is admitted
  const emptyLedger=new NativeGrantState(path.join(root,'ledger-empty'));
  const emptyGid=emptyLedger.submit(grant,{actor:'user',reference:'empty-finisher'});
  assert.throws(()=>buildFinisherHandoff(emptyLedger,emptyGid,'CEO_UNAVAILABLE'),(e:any)=>e.code==='FINISHER_NO_ADMITTED_TASKS');
  emptyLedger.close();

  // 6b. --simulate-ceo-unavailable after-plan -> CEO runs ONCE (plan), Finisher runs Worker + repair + Reviewer -> completed_by_finisher (SİMÜLE)
  const simLedger=new NativeGrantState(path.join(root,'ledger-sim'));
  const simGid=simLedger.submit(grant,{actor:'user',reference:'sim-finisher'});
  let simCeoCalls=0,simWorkerCalls=0,simReviewCalls=0;
  const simLoop=await driveGrant(simLedger,simGid,{
    task:{
      project:regDir,config:cfg,executable:process.execPath,claudeExecutable:path.join(root,'fake-claude'),antigravityExecutable:path.join(root,'fake-agy'),
      tools:{node:process.execPath,git:null,gitRoot:null},provider:{kind:'scripted',worker:[],reviewer:[]},
      now:()=>new Date(NOW),
      observe:async exe=>exe.includes('claude')?{executable:exe,version:claudeQ.version,sha256:claudeQ.sha256}:exe.includes('agy')?{executable:exe,version:agyQ.version,sha256:agyQ.sha256}:{executable:exe,version:codexQ.version,sha256:codexQ.sha256},
      conformance:()=>({passed:true,profile:'native-workspace',cliSha256:codexQ.sha256,createdAt:new Date(NOW).toISOString()}),
      quota:async()=>[snap('codex',10,10),snap('claude',10,10),snap('antigravity-claude',10,10),snap('antigravity-gemini',10,10)],
      toolchainReady:true,roleProviders:{ceo:'auto',worker:'auto',reviewer:'auto'},
      verifyRun:async()=>({exitCode:0,failure:null,closed:true,durationMs:5,stdout:'ok',stderr:''}),
      session:async req=>{
        if(req.profile==='workspace'){
          simWorkerCalls++;
          // First round leaves bug -> reviewer requests changes; second round fixes it (bounded repair under Finisher!)
          fs.writeFileSync(path.join(req.sandbox.workspace,'src','duration.mjs'),
            simWorkerCalls===1?'export const s = (n) => n % 80;\n':'export const s = (n) => n % 60;\n');
          return fakeSessionResult(req.provider??'codex',req.resumeThreadId??'w-sim-1');
        }
        simReviewCalls++;
        const verdict=simReviewCalls===1
          ?{verdict:'request_changes',summary:'Wrong divisor.',findings:[{severity:'blocker',path:'src/duration.mjs',line:1,title:'Divisor 80',detail:'Should be 60.'}]}
          :{verdict:'approve',summary:'Fixed.',findings:[]};
        return fakeSessionResult(req.provider??'claude','r-sim-'+simReviewCalls,JSON.stringify(verdict));
      },
    },
    ceo:{
      available:true,roleChoice:'auto',model:cfg.models.codex,effort:'medium',
      executable:process.execPath,codexExecutable:process.execPath,claudeExecutable:path.join(root,'fake-claude'),antigravityExecutable:path.join(root,'fake-agy'),
      tools:{node:process.execPath,git:null,gitRoot:null},provider:{kind:'scripted',scripts:[[]]},
      conformance:()=>({passed:true,profile:'native-ceo',cliSha256:codexQ.sha256,createdAt:new Date(NOW).toISOString()}),
      simulateUnavailable:'after-plan',
      completeByFinisherOnUnavailable:true,
      session:async req=>{
        simCeoCalls++;
        return fakeSessionResult(req.provider??'codex','ceo-sim-'+simCeoCalls,planDecision);
      },
    },
  },{maxSteps:12});

  assert.equal(simCeoCalls,1,'CEO must NOT run again after simulated unavailability');
  assert.equal(simWorkerCalls,2,'Finisher runs initial Worker + bounded repair');
  assert.equal(simReviewCalls,2,'Finisher runs independent Reviewer on both rounds');
  assert.equal(simLoop.stopped.kind,'completed_by_finisher');
  assert.equal(simLoop.stopped.code,'CEO_SIMULATED_UNAVAILABLE');
  assert.equal(simLoop.state.state,'completed_by_finisher');
  assert.equal(simLedger.tasks(simGid).length,1,'Finisher created zero new tasks');
  assert.equal(simLoop.finisher?.simulated,true);
  assert.ok(simLoop.finisher?.explanation.includes('[SİMÜLE CEO]'));
  assert.ok(formatSimulatedCeoBanner('after-plan').includes('SİMÜLE CEO'));
  simLedger.close();

  // Offline cryptographic ledger verification passes for completed_by_finisher!
  const verifiedSim=verifyNativeGrant(path.join(root,'ledger-sim'),simGid);
  assert.equal(verifiedSim.valid,true,JSON.stringify(verifiedSim.problems));
  assert.equal(verifiedSim.report.outcome&&(verifiedSim.report.outcome as any).kind,'completed_by_finisher');

  // Scope guard: assertFinisherTaskScope rejects unknown task IDs
  const scopeLedger=new NativeGrantState(path.join(root,'ledger-sim'));
  const handoff=buildFinisherHandoff(scopeLedger,simGid,'CEO_SIMULATED_UNAVAILABLE',{simulated:true});
  assert.throws(()=>assertFinisherTaskScope(handoff,scopeLedger,simGid,'non-existent-task'),(e:any)=>e.code==='FINISHER_SCOPE_DENIED');
  scopeLedger.close();

  // 6c. Real trigger: CEO provider becomes quota-ineligible after plan (no alternative) -> completed_by_finisher (simulated: false)
  const quotaLedger=new NativeGrantState(path.join(root,'ledger-quota-fin'));
  const quotaGid=quotaLedger.submit(grant,{actor:'user',reference:'quota-finisher'});
  let ceoQuotaGone=false;
  const quotaLoop=await driveGrant(quotaLedger,quotaGid,{
    task:{
      project:regDir,config:cfg,executable:process.execPath,claudeExecutable:path.join(root,'fake-claude'),antigravityExecutable:path.join(root,'fake-agy'),
      tools:{node:process.execPath,git:null,gitRoot:null},provider:{kind:'scripted',worker:[],reviewer:[]},
      now:()=>new Date(NOW),
      observe:async exe=>exe.includes('claude')?{executable:exe,version:claudeQ.version,sha256:claudeQ.sha256}:exe.includes('agy')?{executable:exe,version:agyQ.version,sha256:agyQ.sha256}:{executable:exe,version:codexQ.version,sha256:codexQ.sha256},
      conformance:()=>({passed:true,profile:'native-workspace',cliSha256:codexQ.sha256,createdAt:new Date(NOW).toISOString()}),
      quota:async()=>ceoQuotaGone
        ?[snap('codex',95,95),snap('claude',95,95),snap('antigravity-claude',95,95),snap('antigravity-gemini',95,95)]
        :[snap('codex',10,10),snap('claude',10,10),snap('antigravity-claude',10,10),snap('antigravity-gemini',10,10)],
      toolchainReady:true,roleProviders:{ceo:'auto',worker:'auto',reviewer:'auto'},
      verifyRun:async()=>({exitCode:0,failure:null,closed:true,durationMs:5,stdout:'ok',stderr:''}),
      session:async req=>{
        if(req.profile==='workspace'){
          fs.writeFileSync(path.join(req.sandbox.workspace,'src','duration.mjs'),'export const s = (n) => n % 60;\n');
          return fakeSessionResult(req.provider??'codex','w-q-1');
        }
        ceoQuotaGone=true; // Right as task finishes, all CEO providers run out of quota!
        return fakeSessionResult(req.provider??'claude','r-q-1',JSON.stringify({verdict:'approve',summary:'ok',findings:[]}));
      },
    },
    ceo:{
      available:true,roleChoice:'auto',model:cfg.models.codex,effort:'medium',
      executable:process.execPath,codexExecutable:process.execPath,claudeExecutable:path.join(root,'fake-claude'),antigravityExecutable:path.join(root,'fake-agy'),
      tools:{node:process.execPath,git:null,gitRoot:null},provider:{kind:'scripted',scripts:[[],[]]},
      conformance:()=>({passed:true,profile:'native-ceo',cliSha256:codexQ.sha256,createdAt:new Date(NOW).toISOString()}),
      completeByFinisherOnUnavailable:true,
      session:async req=>fakeSessionResult(req.provider??'codex','ceo-q-1',planDecision),
    },
  },{maxSteps:10});
  assert.equal(quotaLoop.stopped.kind,'completed_by_finisher');
  assert.equal(quotaLoop.stopped.code,'CEO_QUOTA_UNAVAILABLE');
  assert.equal(quotaLoop.finisher?.simulated,false);
  assert.ok(!quotaLoop.finisher?.explanation.includes('SİMÜLE'));
  quotaLedger.close();
  assert.equal(verifyNativeGrant(path.join(root,'ledger-quota-fin'),quotaGid).valid,true);

  // 6d. Real trigger: same non-transient CEO failure twice after task accepted -> completed_by_finisher (CEO_REPEATED_FAILURE)
  const repLedger=new NativeGrantState(path.join(root,'ledger-rep-fin'));
  const repGid=repLedger.submit(grant,{actor:'user',reference:'rep-finisher'});
  let repCeoTurn=0;
  const repLoop=await driveGrant(repLedger,repGid,{
    task:{
      project:regDir,config:cfg,executable:process.execPath,claudeExecutable:path.join(root,'fake-claude'),antigravityExecutable:path.join(root,'fake-agy'),
      tools:{node:process.execPath,git:null,gitRoot:null},provider:{kind:'scripted',worker:[],reviewer:[]},
      now:()=>new Date(NOW),
      observe:async exe=>exe.includes('claude')?{executable:exe,version:claudeQ.version,sha256:claudeQ.sha256}:exe.includes('agy')?{executable:exe,version:agyQ.version,sha256:agyQ.sha256}:{executable:exe,version:codexQ.version,sha256:codexQ.sha256},
      conformance:()=>({passed:true,profile:'native-workspace',cliSha256:codexQ.sha256,createdAt:new Date(NOW).toISOString()}),
      quota:async()=>[snap('codex',10,10),snap('claude',10,10),snap('antigravity-claude',10,10),snap('antigravity-gemini',10,10)],
      toolchainReady:true,roleProviders:{ceo:'auto',worker:'auto',reviewer:'auto'},
      verifyRun:async()=>({exitCode:0,failure:null,closed:true,durationMs:5,stdout:'ok',stderr:''}),
      session:async req=>{
        if(req.profile==='workspace'){
          fs.writeFileSync(path.join(req.sandbox.workspace,'src','duration.mjs'),'export const s = (n) => n % 60;\n');
          return fakeSessionResult(req.provider??'codex','w-r-1');
        }
        return fakeSessionResult(req.provider??'claude','r-r-1',JSON.stringify({verdict:'approve',summary:'ok',findings:[]}));
      },
    },
    ceo:{
      available:true,roleChoice:'auto',model:cfg.models.codex,effort:'medium',
      executable:process.execPath,codexExecutable:process.execPath,claudeExecutable:path.join(root,'fake-claude'),antigravityExecutable:path.join(root,'fake-agy'),
      tools:{node:process.execPath,git:null,gitRoot:null},provider:{kind:'scripted',scripts:[[],[],[]]},
      conformance:()=>({passed:true,profile:'native-ceo',cliSha256:codexQ.sha256,createdAt:new Date(NOW).toISOString()}),
      completeByFinisherOnUnavailable:true,
      session:async req=>{
        repCeoTurn++;
        if(repCeoTurn===1)return fakeSessionResult(req.provider??'codex','ceo-r-1',planDecision);
        // Same malformed JSON twice -> DECISION_NOT_JSON repeated twice!
        return fakeSessionResult(req.provider??'codex','ceo-r-'+repCeoTurn,'not valid json');
      },
    },
  },{maxSteps:10});
  assert.equal(repCeoTurn,3);
  assert.equal(repLoop.stopped.kind,'completed_by_finisher');
  assert.equal(repLoop.stopped.code,'CEO_REPEATED_FAILURE');
  repLedger.close();
  assert.equal(verifyNativeGrant(path.join(root,'ledger-rep-fin'),repGid).valid,true);

  // 6e. inspectApplyRun accepts `completed_by_finisher` deliveries
  const runsRoot=path.join(root,'runs');
  const runId='2026-11-22T14-00-00-000Z-fin01';
  const runDir=path.join(runsRoot,runId);
  fs.mkdirSync(path.join(runDir,'delivery','files','src'),{recursive:true});
  const afterBuf=Buffer.from('export const s = (n) => n % 60;\n');
  fs.writeFileSync(path.join(runDir,'delivery','files','src','duration.mjs'),afterBuf);
  const beforeSha=sha256(fs.readFileSync(path.join(source,'src','duration.mjs')));
  const applyJson=JSON.stringify([{path:'src/duration.mjs',kind:'modify',beforeSha256:beforeSha,afterSha256:sha256(afterBuf),added:1,removed:1}])+'\n';
  fs.writeFileSync(path.join(runDir,'delivery','apply.json'),applyJson);
  fs.writeFileSync(path.join(runDir,'delivery.patch'),'--- a/src/duration.mjs\n+++ b/src/duration.mjs\n');
  fs.writeFileSync(path.join(runDir,'report.json'),JSON.stringify({
    outcome:'completed_by_finisher',passed:true,projectPath:source,
    hostVerification:{passed:true,commands:[]},reviewerVerdict:'approve',
    deliverySha256:sha256(applyJson),
    finisher:{active:true,reason:'CEO_SIMULATED_UNAVAILABLE',simulated:true,explanation:formatFinisherExplanationTr({reason:'CEO_SIMULATED_UNAVAILABLE',simulated:true,acceptedCount:1,totalAdmitted:1})},
  }));
  const preview=inspectApplyRun(runsRoot,runId);
  assert.equal(preview.canApply,true,JSON.stringify(preview));
});

// ---------------------------------------------------------------- 7. Part C: time normalization & "Kuyrukta kalan: N" counts

test('time normalization accepts 14.58 and 14:58 in scheduler and dashboard APIs',async t=>{
  assert.equal(normalizeHHMM('14.58'),'14:58');
  assert.equal(normalizeHHMM('7.05'),'07:05');
  assert.equal(validateHHMM('14.58','--at'),'14:58');
  assert.equal(validateHHMM('14:58','--until'),'14:58');
  assert.equal(validateHHMM('7.05','--at'),'07:05');
  assert.throws(()=>validateHHMM('25.00','--at'),/geçersiz saat/);
  assert.throws(()=>validateHHMM('14.60','--until'),/geçersiz saat/);
  assert.throws(()=>validateHHMM('14.5','--at'),/biçiminde olmalı/);

  const root=scratch(t);
  const installedOpts:any[]=[];
  const overnightOpts:any[]=[];
  const srv=await startDashboardServer({
    projectRoot:root,
    runsRoot:path.join(root,'runs','native'),
    overnightRunsRoot:path.join(root,'runs','overnight'),
    queueStateDir:path.join(root,'state'),
    recentProjectsStore:path.join(root,'recent.json'),
    token:'test-token-step8',
    validateProject:()=>({ok:true,path:FIXTURE}),
    scheduler:{
      status:()=>({installed:true,taskName:'AgentOrchestrator-Overnight',fields:null,summaryLines:[]}),
      install:opts=>{installedOpts.push(opts);return {ok:true,taskName:'AgentOrchestrator-Overnight',summaryLines:[]};},
      uninstall:()=>({ok:true,taskName:'AgentOrchestrator-Overnight',summaryLines:[]}),
    },
    runOvernight:async opts=>{
      overnightOpts.push(opts);
      return {
        date:'2026-11-22',stopReason:'MAX_ITEMS_REACHED',startedAt:new Date(NOW).toISOString(),finishedAt:new Date(NOW+1000).toISOString(),
        durationMs:1000,processedItems:1,completedItems:1,escalatedItems:0,failedItems:0,waitingItems:1,remainingQueuedItems:2,interruptedItems:0,
        consecutiveFailures:0,keepAwakeActive:false,reserves:{codex:25,claude:25,'antigravity-claude':15,'antigravity-gemini':15},
        simulated:false,simulateFrom:null,simulateUntil:null,summaryPath:path.join(root,'summary.md'),logPath:path.join(root,'overnight.log'),itemIds:['q-1'],
      };
    },
  });
  t.after(()=>srv.close());

  const headers={
    host:`127.0.0.1:${srv.port}`,
    origin:`http://127.0.0.1:${srv.port}`,
    'x-dashboard-token':srv.token,
    'content-type':'application/json',
  };

  // Install accepts "14.58" and "07.15" and normalizes both to HH:MM before passing to scheduler
  const instRes=await httpRequest(srv.port,'POST','/api/overnight/install',headers,JSON.stringify({
    confirm:true,at:'14.58',until:'7.15',
  }));
  assert.equal(instRes.status,200,instRes.body);
  assert.equal(installedOpts[0].at,'14:58');
  assert.equal(installedOpts[0].until,'07:15');

  // Overnight start accepts "14.58" and normalizes to "14:58"
  const startRes=await httpRequest(srv.port,'POST','/api/overnight/start',headers,JSON.stringify({
    confirm:true,until:'14.58',maxItems:1,
  }));
  assert.equal(startRes.status,202,startRes.body);
  await new Promise(r=>setTimeout(r,30));
  assert.equal(overnightOpts[0].until,'14:58');

  // Active run summary displays "Kuyrukta kalan: 2" separately from "Kota bekleyen: 1"
  const active=srv.getActiveRun();
  assert.ok(active?.summaryLines.some(l=>l.includes('Kota bekleyen: 1')&&l.includes('Kuyrukta kalan: 2')));

  // Dashboard /api/queue/add accepts antigravity-gemini and antigravity-claude, and /api/queue returns separate queuedCount & waitingQuotaCount
  const addRes=await httpRequest(srv.port,'POST','/api/queue/add',headers,JSON.stringify({
    project:FIXTURE,goal:'Use Antigravity',worker:'antigravity-gemini',reviewer:'antigravity-claude',
  }));
  assert.equal(addRes.status,201,addRes.body);
  const qRes=await httpRequest(srv.port,'GET','/api/queue',{host:headers.host,'x-dashboard-token':srv.token});
  const qJson=JSON.parse(qRes.body);
  assert.equal(qJson.queuedCount,1);
  assert.equal(qJson.waitingQuotaCount,0);
});

test('Overnight summary and runOvernight report "Kuyrukta kalan: N" separately from quota-waiting items',async t=>{
  const root=scratch(t);
  const stateDir=path.join(root,'state');
  const overnightDir=path.join(root,'runs','overnight');
  const i1=addQueueItem({project:FIXTURE,goal:'Task 1',priority:3},{stateDir,skipProjectValidation:true});
  const i2=addQueueItem({project:FIXTURE,goal:'Task 2',priority:2},{stateDir,skipProjectValidation:true});
  const i3=addQueueItem({project:FIXTURE,goal:'Task 3',priority:1},{stateDir,skipProjectValidation:true});
  // Mark Task 2 as waiting_quota so Task 1 completes, Task 2 stays waiting_quota, and Task 3 stays queued!
  updateQueueItem(i2.id,it=>{it.status='waiting_quota';it.resumeAfter=new Date(NOW+3600_000).toISOString();},{stateDir});

  const logs:string[]=[];
  const res=await runOvernight({maxItems:1,allowReorder:true},AbortSignal.timeout(10_000),{
    projectRoot:root,
    stateDir,
    overnightRunsRoot:overnightDir,
    config:defaults,
    now:()=>NOW,
    keepAwake:async()=>({active:false,release:async()=>{}}),
    onLog:line=>logs.push(line),
    readQuota:async()=>[snap('codex',10,10),snap('claude',10,10),snap('antigravity-claude',10,10),snap('antigravity-gemini',10,10)],
    runItem:async()=>({
      outcome:'completed_by_finisher',code:'CEO_QUOTA_UNAVAILABLE',
      runDir:path.join(root,'r1'),runId:'2026-11-22T14-00-00-000Z-ov01',grantId:'g1',
      reportPath:path.join(root,'r1','report.json'),diffPath:'runs/native/x/delivery.patch',
      resumeAfter:null,durationMs:1200,sessions:[{role:'worker',provider:'antigravity-gemini',model:'gemini-3.8-flash-medium',effort:'n/a'}],
      quotas:{codex:{before:null,after:null},claude:{before:null,after:null},'antigravity-gemini':{before:snap('antigravity-gemini',10,10),after:snap('antigravity-gemini',12,10)}},
    }),
  });

  assert.equal(res.stopReason,'MAX_ITEMS_REACHED');
  assert.equal(res.completedItems,1);
  assert.equal(res.remainingQueuedItems,1,'Task 3 remains queued separately from waiting_quota Task 2');
  const md=fs.readFileSync(res.summaryPath,'utf8');
  assert.ok(md.includes('Kuyrukta kalan: 1'),`Expected "Kuyrukta kalan: 1" in summary:\n${md}`);
  assert.ok(md.includes('completed_by_finisher'),'Summary shows Finisher outcome');
  assert.ok(logs.some(l=>l.includes('Kuyrukta kalan: 1')&&l.includes('Kota bekleyen:')));

  // Direct formatOvernightSummary check with 2 queued + 1 waiting_quota
  const summaryDirect=formatOvernightSummary({
    date:'2026-11-22',startedAt:new Date(NOW).toISOString(),finishedAt:new Date(NOW+5000).toISOString(),
    stopReason:'DEADLINE_REACHED',reserves:{codex:25,claude:25,'antigravity-claude':15,'antigravity-gemini':15},
    keepAwakeActive:false,simulatedQuota:null,simulateFrom:null,simulateUntil:null,
    items:[
      {...i1,status:'waiting_quota'},
      {...i2,status:'queued'},
      {...i3,status:'queued'},
    ],
    sessionItemIds:new Set([i1.id]),
  });
  assert.ok(summaryDirect.includes('kota bekleyen: 1'));
  assert.ok(summaryDirect.includes('Kuyrukta kalan: 2'));
});

// ---------------------------------------------------------------- 8. Fix Step 8: CEO provider choice honored & percentage rounding

test('CEO provider choice is honored when eligible and overridden only when ineligible or forced',()=>{
  const cfg=loadConfig(PROJECT);
  const allEligible=[
    snap('codex',10,10),
    snap('claude',10,10),
    snap('antigravity-claude',10,10),
    snap('antigravity-gemini',35.705941915512085,54.26401197910309),
  ];
  const allQualified={codex:true,claude:true,'antigravity-claude':true,'antigravity-gemini':true};

  // 1. CEO chose antigravity-gemini (`gemini-3.8-flash-medium`) and it is eligible -> honored with NO switch!
  const honored=selectProviderForRole('worker','auto',allEligible,cfg,{
    now:NOW,stage:'worker-round-0',requestedModel:'gemini-3.8-flash-medium',requestedEffort:'n/a',qualified:allQualified,
  });
  assert.equal(honored.ok,true);
  if(honored.ok){
    assert.equal(honored.provider,'antigravity-gemini');
    assert.equal(honored.model,'gemini-3.8-flash-medium');
    assert.equal(honored.switchRecord,null,'eligible CEO choice must NOT trigger ROLE_PREFERENCE_OVERRIDE');
  }

  // 2. CEO chose antigravity-gemini, but it is below reserve (95% used) -> overridden to codex with genuine switch
  const gemBlocked=[
    snap('codex',10,10),
    snap('claude',10,10),
    snap('antigravity-claude',10,10),
    snap('antigravity-gemini',95,20),
  ];
  const fallbackQuota=selectProviderForRole('worker','auto',gemBlocked,cfg,{
    now:NOW,stage:'worker-round-0',requestedModel:'gemini-3.8-flash-medium',requestedEffort:'n/a',qualified:allQualified,
  });
  assert.equal(fallbackQuota.ok,true);
  if(fallbackQuota.ok){
    assert.equal(fallbackQuota.provider,'codex');
    assert.equal(fallbackQuota.switchRecord?.from,'antigravity-gemini');
    assert.equal(fallbackQuota.switchRecord?.to,'codex');
    assert.equal(fallbackQuota.switchRecord?.code,'QUOTA_RESERVE_PROTECTED');
  }

  // 3. CEO chose antigravity-gemini, but it is unqualified -> overridden to codex with PROVIDER_UNQUALIFIED switch
  const fallbackUnqual=selectProviderForRole('worker','auto',allEligible,cfg,{
    now:NOW,stage:'worker-round-0',requestedModel:'gemini-3.8-flash-medium',requestedEffort:'n/a',
    qualified:{codex:true,claude:true,'antigravity-claude':true,'antigravity-gemini':false},
  });
  assert.equal(fallbackUnqual.ok,true);
  if(fallbackUnqual.ok){
    assert.equal(fallbackUnqual.provider,'codex');
    assert.equal(fallbackUnqual.switchRecord?.from,'antigravity-gemini');
    assert.equal(fallbackUnqual.switchRecord?.code,'PROVIDER_UNQUALIFIED');
  }

  // 4. Forced flag (--worker codex) overrides CEO's choice
  const forcedFlag=selectProviderForRole('worker','codex',allEligible,cfg,{
    now:NOW,stage:'worker-round-0',requestedModel:'gemini-3.8-flash-medium',requestedEffort:'n/a',qualified:allQualified,
  });
  assert.equal(forcedFlag.ok,true);
  if(forcedFlag.ok)assert.equal(forcedFlag.provider,'codex');

  // 5. No CEO choice (requestedModel omitted) uses default preference order (codex)
  const noChoice=selectProviderForRole('worker','auto',allEligible,cfg,{now:NOW,qualified:allQualified});
  assert.equal(noChoice.ok,true);
  if(noChoice.ok)assert.equal(noChoice.provider,'codex');
});

test('displayed percentages round to at most one decimal across quota command, launcher and overnight summary while keeping raw snapshots intact',()=>{
  assert.equal(formatPercent(35.705941915512085),'35.7');
  assert.equal(formatPercent(64.29405808448792),'64.3');
  assert.equal(formatPercent(54.26401197910309),'54.3');
  assert.equal(formatPercent(73),'73');
  assert.equal(formatPercent(0),'0');
  assert.equal(formatPercent(null),'?');

  const cfg=loadConfig(PROJECT);
  const rawGem=snap('antigravity-gemini',35.705941915512085,54.26401197910309);
  const snapshots=[snap('codex',0,73),snap('claude',11,83),snap('antigravity-claude',0,0),rawGem];

  // quota command output rounds floats to 1 decimal and never prints long float tails
  const quotaOut=formatQuotaCommandOutput(snapshots,cfg,{now:NOW});
  assert.ok(quotaOut.text.includes('%35.7'),quotaOut.text);
  assert.ok(quotaOut.text.includes('%64.3'),quotaOut.text);
  assert.ok(quotaOut.text.includes('%54.3'),quotaOut.text);
  assert.ok(!quotaOut.text.includes('35.7059'),quotaOut.text);
  // Raw snapshot value stays exact (for report.json)
  assert.equal(rawGem.windows[0].usedPercent,35.705941915512085);

  // Launcher table & snapshot formatter round to 1 decimal
  const snapLine=formatQuotaSnapshot(rawGem);
  assert.ok(snapLine.includes('%35.7')&&snapLine.includes('%54.3')&&!snapLine.includes('35.7059'));
  const tableLines=formatCompactQuotaTable({
    codex:{before:snapshots[0],after:snapshots[0]},
    claude:{before:snapshots[1],after:snapshots[1]},
    'antigravity-gemini':{before:rawGem,after:rawGem},
  }).join('\n');
  assert.ok(tableLines.includes('%35.7')&&!tableLines.includes('35.7059'));

  // Overnight summary rounds to 1 decimal
  const item={
    id:'q-round1',createdAt:new Date(NOW).toISOString(),updatedAt:new Date(NOW).toISOString(),
    priority:0,status:'completed' as const,options:{project:FIXTURE,goal:'Round test',protect:[],live:true},
    runDir:null,runId:'2026-11-22T14-00-00-000Z-r1',grantId:null,resumeAfter:null,attempts:1,crashRequeues:0,
    restarts:[],waits:[],lastOutcome:'completed',lastCode:null,lastReportPath:null,diffPath:'runs/native/x/delivery.patch',
    durationMs:1000,startedAt:new Date(NOW).toISOString(),finishedAt:new Date(NOW+1000).toISOString(),
    sessions:[],quotas:{codex:{before:null,after:null},claude:{before:null,after:null},'antigravity-gemini':{before:rawGem,after:rawGem}},
    simulated:false,
  };
  const md=formatOvernightSummary({
    date:'2026-11-22',startedAt:new Date(NOW).toISOString(),finishedAt:new Date(NOW+1000).toISOString(),
    stopReason:'QUEUE_EMPTY',reserves:{codex:25,claude:25,'antigravity-claude':15,'antigravity-gemini':15},
    keepAwakeActive:false,simulatedQuota:null,simulateFrom:null,simulateUntil:null,
    items:[item],sessionItemIds:new Set([item.id]),
  });
  assert.ok(md.includes('%35.7')&&md.includes('%54.3')&&!md.includes('35.7059'));
});
