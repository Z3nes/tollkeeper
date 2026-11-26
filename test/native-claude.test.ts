// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import test from 'node:test';
import type {TestContext} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {PROJECT,defaults,loadConfig} from '../src/config.ts';
import {SafeError} from '../src/security.ts';
import {Store} from '../src/store.ts';
import {isQualified,loadRegistry} from '../src/providers/versions.ts';
import {removeTree} from '../src/native/manifest.ts';
import {
  ClaudeEventCollector,
  assessClaudeProcesses,
  buildClaudeMcpConfig,
  buildClaudeSettings,
  claudeEnvironment,
  claudeSessionArgs,
  runClaudeSession,
} from '../src/native/claude-session.ts';
import {
  HOST_RUN_DEFAULTS,
  HOST_RUN_TOOL_DESCRIPTION,
  HostRunBroker,
  buildHostRunSandboxArgs,
  smartOutputTail,
} from '../src/native/host-run.ts';
import {startNativeProcess} from '../src/native/process.ts';
import {CEO_DECISION_SCHEMA,parseCeoDecision,validateCeoDecision} from '../src/native/ceo-decision.ts';
import {buildCeoPrompt} from '../src/native/ceo-prompt.ts';
import {runCeoSession} from '../src/native/ceo.ts';
import {NativeGrantState} from '../src/native/grant-runner.ts';
import {driveGrant,isTransientFailureCode} from '../src/native/grant-loop.ts';
import {REVIEW_OUTPUT_SCHEMA} from '../src/native/review.ts';
import {runReviewedTask,verifyReviewedTask} from '../src/native/review-pipeline.ts';
import {createRunGrant,effectiveRoleSelection,parseNativeRunArgs,resolveClaudeFallback} from '../src/native/run-project.ts';
import {consumptionDelta,nativeQuota,quotaRefusal} from '../src/native/consumption.ts';
import {evaluatePreflight,requirement} from '../src/native/preflight.ts';
import {captureQuota,createQuotaReader} from '../src/quota.ts';
import type {QuotaSnapshot} from '../src/types.ts';

const FIXTURE=path.join(PROJECT,'test','fixtures','native-target');
const MCP_SERVER=path.join(PROJECT,'src','native','host-run-mcp.ts');

function scratch(t:TestContext) {
  const cache=path.join(PROJECT,'.cache');
  fs.mkdirSync(cache,{recursive:true});
  const root=fs.mkdtempSync(path.join(cache,'native-claude-test-'));
  t.after(()=>removeTree(root));
  return root;
}

/** Writes a fake `claude` Node script that reads stdin, inspects env/settings/mcp-config, optionally calls MCP or edits files, and emits recorded stream-json fixtures. */
function writeFakeClaude(dir:string,body:string,name='fake-claude.mjs'):string {
  const script=path.join(dir,name);
  fs.writeFileSync(script,body,'utf8');
  return script;
}

const fakeSpawn=(script:string):typeof startNativeProcess=>opts=>
  startNativeProcess({...opts,executable:process.execPath,args:[script,...opts.args]});

const okQuota=(provider:'codex'|'claude',used=10,at=new Date().toISOString()):QuotaSnapshot=>({
  provider,capturedAt:at,updatedAt:at,status:'ok',source:'test',
  windows:[
    {id:'primary',usedPercent:used,resetsAt:null,windowMinutes:300,informational:false},
    {id:'secondary',usedPercent:used,resetsAt:null,windowMinutes:10080,informational:false},
  ],
});

// ---------------------------------------------------------------- 1. Event parsing & fail-closed collector checks

test('ClaudeEventCollector parses stream-json, tracks tool counts/usage, and extracts StructuredOutput',()=>{
  const ws=path.join(PROJECT,'test','fixtures','native-target');
  const c=new ClaudeEventCollector({workspace:ws,profile:'review',hasSchema:true,rawFinalMessageBytes:65536});
  c.line(JSON.stringify({type:'system',subtype:'init',session_id:'sess-claude-001',model:'sonnet'}));
  c.line(JSON.stringify({type:'assistant',message:{content:[
    {type:'tool_use',id:'tu_1',name:'Read',input:{file_path:'src/duration.mjs'}},
    {type:'tool_use',id:'tu_2',name:'Grep',input:{pattern:'seconds',path:'src'}},
  ]}}));
  c.line(JSON.stringify({type:'user',message:{content:[
    {type:'tool_result',tool_use_id:'tu_1',content:'file contents'},
  ]}}));
  const reviewObj={verdict:'approve',summary:'Looks good.',findings:[]};
  c.line(JSON.stringify({type:'assistant',message:{content:[
    {type:'tool_use',id:'tu_3',name:'StructuredOutput',input:reviewObj},
  ]}}));
  c.line(JSON.stringify({
    type:'result',subtype:'success',is_error:false,session_id:'sess-claude-001',
    structured_output:reviewObj,
    usage:{input_tokens:320,output_tokens:95,cache_read_input_tokens:40,cache_creation_input_tokens:10},
    total_cost_usd:0.012,
  }));
  const evidence=c.finish(0,null);
  assert.equal(evidence.outcome,'completed');
  assert.deepEqual(evidence.reasons,[]);
  assert.equal(evidence.threadId,'sess-claude-001');
  assert.deepEqual(c.tools,{Read:1,Grep:1});
  assert.equal(evidence.usage.inputTokens,320);
  assert.equal(evidence.usage.outputTokens,95);
  assert.equal(evidence.usage.cachedInputTokens,40);
  assert.equal(evidence.usage.cacheCreationTokens,10);
  assert.equal(evidence.usageReported,true);
  assert.deepEqual(JSON.parse(c.rawFinalMessage!),reviewObj);
});

test('ClaudeEventCollector fails closed on disallowed tools, permission prompts, and out-of-workspace paths',()=>{
  const ws=path.join(PROJECT,'test','fixtures','native-target');

  // Disallowed tools (Bash, WebFetch, external MCP, Edit on read-only Reviewer)
  for(const [profile,tool,input] of [
    ['workspace','Bash',{command:'dir'}],
    ['workspace','PowerShell',{command:'Get-ChildItem'}],
    ['workspace','WebFetch',{url:'https://example.com'}],
    ['workspace','WebSearch',{query:'test'}],
    ['workspace','NotebookEdit',{notebook_path:'a.ipynb'}],
    ['workspace','mcp__evil__exec',{cmd:'whoami'}],
    ['review','Edit',{file_path:'src/duration.mjs'}],
    ['review','mcp__host__host_run',{command:'node --test'}],
    ['ceo','Edit',{file_path:'src/duration.mjs'}],
  ] as const){
    const c=new ClaudeEventCollector({workspace:ws,profile,hasSchema:profile!=='workspace'});
    assert.throws(()=>c.line(JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',id:'t1',name:tool,input}]}})),
      (e:unknown)=>e instanceof SafeError&&e.code==='CLAUDE_TOOL_DISALLOWED',`${profile}/${tool}`);
    assert.equal(c.sawShellToolUse,tool==='Bash'||tool==='PowerShell',`sawShellToolUse for ${tool}`);
    assert.equal(c.finish(0,'CLAUDE_TOOL_DISALLOWED').outcome,'incomplete');
  }

  // Permission prompts: control_request, permission_request, permission_denials, tool_result denial
  for(const line of [
    JSON.stringify({type:'control_request',request_id:'r1'}),
    JSON.stringify({type:'permission_request',tool:'Edit'}),
    JSON.stringify({type:'result',subtype:'success',is_error:false,permission_denials:[{tool_name:'Bash'}]}),
  ]){
    const c=new ClaudeEventCollector({workspace:ws,profile:'workspace'});
    assert.throws(()=>c.line(line),(e:unknown)=>e instanceof SafeError&&e.code==='CLAUDE_PERMISSION_PROMPT');
  }
  const cResultDeny=new ClaudeEventCollector({workspace:ws,profile:'workspace'});
  cResultDeny.line(JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',id:'t1',name:'Read',input:{file_path:'src/duration.mjs'}}]}}));
  assert.throws(()=>cResultDeny.line(JSON.stringify({type:'user',message:{content:[
    {type:'tool_result',tool_use_id:'t1',is_error:true,content:'Permission to use Read has been denied.'},
  ]}})),(e:unknown)=>e instanceof SafeError&&e.code==='CLAUDE_PERMISSION_PROMPT');

  // Edit outside workspace and inside .git
  for(const target of ['../outside.txt','C:\\Windows\\win.ini','.git/config']){
    const c=new ClaudeEventCollector({workspace:ws,profile:'workspace'});
    assert.throws(()=>c.line(JSON.stringify({type:'assistant',message:{content:[
      {type:'tool_use',id:'e1',name:'Edit',input:{file_path:target}},
    ]}})),(e:unknown)=>e instanceof SafeError&&e.code==='CLAUDE_EDIT_OUTSIDE_WORKSPACE',target);
  }

  // Read outside workspace (while allowing CEO readDirs)
  const inspectDir=path.join(PROJECT,'docs');
  const ceoCol=new ClaudeEventCollector({workspace:ws,profile:'ceo',readDirs:[inspectDir]});
  ceoCol.line(JSON.stringify({type:'assistant',message:{content:[
    {type:'tool_use',id:'r1',name:'Read',input:{file_path:path.join(inspectDir,'ROADMAP.md')}},
  ]}}));
  assert.equal(ceoCol.tools.Read,1);
  assert.throws(()=>ceoCol.line(JSON.stringify({type:'assistant',message:{content:[
    {type:'tool_use',id:'r2',name:'Read',input:{file_path:path.join(PROJECT,'package.json')}},
  ]}})),(e:unknown)=>e instanceof SafeError&&e.code==='CLAUDE_PATH_OUTSIDE_WORKSPACE');
});

test('claudeEnvironment strips API/cloud keys and sets MCP_TOOL_TIMEOUT and hardened Git env with ceiling directory',()=>{
  const workspace='C:\\Projects\\tollkeeper\\runs\\native\\run-1\\workspace';
  const env=claudeEnvironment('D:\\scratch\\temp',workspace,{
    ANTHROPIC_API_KEY:'sk-ant-secret-key-123456',
    ANTHROPIC_AUTH_TOKEN:'secret-auth-token',
    ANTHROPIC_BASE_URL:'https://evil.example',
    CLAUDE_API_KEY:'secret-claude-key',
    CLAUDE_CODE_USE_BEDROCK:'1',
    OPENAI_API_KEY:'sk-proj-secret-123456',
    AWS_SECRET_ACCESS_KEY:'aws-secret',
  });
  for(const key of ['ANTHROPIC_API_KEY','ANTHROPIC_AUTH_TOKEN','ANTHROPIC_BASE_URL','CLAUDE_API_KEY','CLAUDE_CODE_USE_BEDROCK','OPENAI_API_KEY','AWS_SECRET_ACCESS_KEY']){
    assert.equal(env[key],undefined,key+' must be stripped');
  }
  assert.equal(env.MCP_TOOL_TIMEOUT,String(HOST_RUN_DEFAULTS.mcpClientTimeoutMs));
  assert.equal(env.GIT_CONFIG_GLOBAL,'NUL');
  assert.equal(env.GIT_CONFIG_NOSYSTEM,'1');
  assert.equal(env.GIT_TERMINAL_PROMPT,'0');
  assert.equal(env.GIT_OPTIONAL_LOCKS,'0');
  assert.equal(env.GIT_CEILING_DIRECTORIES,path.dirname(path.resolve(workspace)));
  assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC,'1');
  assert.equal(env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS,'1');
});

test('claudeSessionArgs and settings/mcp builders enforce role boundaries without invented flags',()=>{
  const reviewArgs=claudeSessionArgs({
    model:'sonnet',effort:'low',profile:'review',
    settingsFile:'D:\\cfg\\claude-settings.json',mcpConfigFile:'D:\\cfg\\claude-mcp.json',
    outputSchema:REVIEW_OUTPUT_SCHEMA as unknown as Record<string,unknown>,
  });
  assert(reviewArgs.includes('-p'));
  assert(reviewArgs.includes('--restricted'));
  assert(reviewArgs.includes('--safe-mode'),'Reviewer disables customizations with --safe-mode');
  assert(reviewArgs.includes('--strict-mcp-config'));
  assert.equal(reviewArgs[reviewArgs.indexOf('--tools')+1],'Read,Grep,Glob');
  assert.equal(reviewArgs[reviewArgs.indexOf('--permission-mode')+1],'dontAsk');
  assert.equal(reviewArgs[reviewArgs.indexOf('--permission-prompts')+1],'none');
  assert(reviewArgs[reviewArgs.indexOf('--disallowedTools')+1].includes('Bash'));
  assert(reviewArgs[reviewArgs.indexOf('--disallowedTools')+1].includes('Edit'));

  const workerArgs=claudeSessionArgs({
    model:'sonnet',effort:'medium',profile:'workspace',
    settingsFile:'D:\\cfg\\claude-settings.json',mcpConfigFile:'D:\\cfg\\claude-mcp.json',
  });
  assert(!workerArgs.includes('--safe-mode'),'Worker needs Host MCP server so --safe-mode is omitted');
  assert(workerArgs.includes('--restricted'));
  assert.equal(workerArgs[workerArgs.indexOf('--tools')+1],'Read,Grep,Glob,Edit,Write');
  assert(workerArgs[workerArgs.indexOf('--allowedTools')+1].includes('mcp__host__host_run'));
  assert(workerArgs[workerArgs.indexOf('--disallowedTools')+1].includes('Bash'));

  const naArgs=claudeSessionArgs({
    model:'sonnet',effort:'n/a',profile:'workspace',
    settingsFile:'D:\\cfg\\claude-settings.json',mcpConfigFile:'D:\\cfg\\claude-mcp.json',
  });
  assert(!naArgs.includes('--effort'),'effort "n/a" omits --effort flag');

  const reviewSettings=buildClaudeSettings('review',true) as any;
  assert.equal(reviewSettings.disableAllHooks,true);
  assert.equal(reviewSettings.includeGitInstructions,false);
  assert.equal(reviewSettings.env.MCP_TOOL_TIMEOUT,'1860000');
  assert.equal(reviewSettings.env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS,'1');
  assert(reviewSettings.permissions.deny.includes('Bash'));
  assert(reviewSettings.permissions.deny.includes('Edit'));
  assert.deepEqual(buildClaudeMcpConfig(null),{mcpServers:{}});
});

test('assessClaudeProcesses narrowly allows direct-child git/reg probes under root claude.exe and rejects grandchildren, node children, shell tool_use, and other images',()=>{
  const obs=(image:string,parentImage='claude.exe',extra:Record<string,unknown>={}):any=>({
    image,depth:1,firstSeenMs:1,queryOk:true,isAppContainer:false,isSandboxed:false,error:0,parentImage,...extra,
  });
  // Allowed: claude tree, Windows runtime helpers, direct-child git.exe & reg.exe startup probes, registered host-run-mcp node.exe, and MXC-sandboxed command children
  const allowed=assessClaudeProcesses([
    obs('claude.exe'),
    obs('conhost.exe'),
    obs('openconsole.exe','node.exe'),
    obs('rg.exe'),
    obs('where.exe'),
    obs('cygpath.exe'),
    obs('git.exe','claude.exe',{depth:1}),
    obs('reg.exe','claude.exe',{depth:1}),
    obs('node.exe','claude.exe',{pid:4242}),
    obs('powershell.exe','codex.exe',{isAppContainer:true,isSandboxed:true}),
  ],{allowMcp:true,mcpPids:[4242],sawShellToolUse:false});
  assert.deepEqual(allowed.unexpectedUnsandboxed,[]);
  assert.equal(allowed.sandboxed,1);
  assert(allowed.observedImages?.includes('git.exe'),'observedImages must keep logging git.exe');
  assert(allowed.observedImages?.includes('reg.exe'),'observedImages must keep logging reg.exe');
  assert(allowed.observedImages?.includes('where.exe'));
  assert(allowed.observedImages?.includes('node.exe'));

  // Rejected: git.exe / reg.exe as grandchildren (depth >= 2) or children of node.exe (host-run-mcp)
  assert.deepEqual(assessClaudeProcesses([obs('git.exe','claude.exe',{depth:2})],{allowMcp:true,mcpPids:[4242]}).unexpectedUnsandboxed,['git.exe'],'grandchild git.exe under child claude.exe must be rejected');
  assert.deepEqual(assessClaudeProcesses([obs('git.exe','git.exe',{depth:2})],{allowMcp:true,mcpPids:[4242]}).unexpectedUnsandboxed,['git.exe'],'grandchild git.exe under git.exe must be rejected');
  assert.deepEqual(assessClaudeProcesses([obs('reg.exe','claude.exe',{depth:2})],{allowMcp:true,mcpPids:[4242]}).unexpectedUnsandboxed,['reg.exe'],'grandchild reg.exe must be rejected');
  assert.deepEqual(assessClaudeProcesses([obs('git.exe','node.exe',{depth:2}),obs('reg.exe','node.exe',{depth:2})],{allowMcp:true,mcpPids:[4242]}).unexpectedUnsandboxed,['git.exe','reg.exe'],'git/reg under host-run-mcp node.exe must be rejected');
  assert.deepEqual(assessClaudeProcesses([obs('git.exe','node.exe',{depth:1}),obs('reg.exe','node.exe',{depth:1})],{allowMcp:true,mcpPids:[4242]}).unexpectedUnsandboxed,['git.exe','reg.exe'],'git/reg with non-claude parent must be rejected');

  // Rejected: direct-child git.exe / reg.exe when a Bash/PowerShell tool_use occurred
  assert.deepEqual(assessClaudeProcesses([obs('git.exe','claude.exe',{depth:1}),obs('reg.exe','claude.exe',{depth:1})],{allowMcp:true,mcpPids:[4242],sawShellToolUse:true}).unexpectedUnsandboxed,['git.exe','reg.exe'],'startup probe allowlist must be disabled when shell tool_use occurred');

  // Rejected: Reviewer must not spawn node; unauthorized node.exe (user code) rejected when mcpPids known; shells & other images rejected
  assert.deepEqual(assessClaudeProcesses([obs('node.exe','claude.exe',{pid:4242})],{allowMcp:false}).unexpectedUnsandboxed,['node.exe']);
  assert.deepEqual(assessClaudeProcesses([obs('node.exe','claude.exe',{pid:9999})],{allowMcp:true,mcpPids:[4242]}).unexpectedUnsandboxed,['node.exe'],'user node.exe with unregistered PID must be rejected');
  assert.deepEqual(assessClaudeProcesses([obs('bash.exe'),obs('powershell.exe'),obs('cmd.exe'),obs('curl.exe'),obs('python.exe')],{allowMcp:true,mcpPids:[4242]}).unexpectedUnsandboxed,['bash.exe','powershell.exe','cmd.exe','curl.exe','python.exe']);
  assert.deepEqual(assessClaudeProcesses([obs('cmd.exe','node.exe')],{allowMcp:true,mcpPids:[4242]}).unexpectedUnsandboxed,['cmd.exe'],'host-run-mcp must never spawn a shell');
});

// ---------------------------------------------------------------- 2. Fake claude executable end-to-end session tests

test('runClaudeSession enforces read-only manifest, strips API keys in real child env, and fails closed on violations',async t=>{
  const root=scratch(t),ws=path.join(root,'workspace'),scratchDir=path.join(root,'scratch');
  fs.mkdirSync(ws,{recursive:true});fs.mkdirSync(scratchDir,{recursive:true});
  fs.writeFileSync(path.join(ws,'a.txt'),'original\n');

  // 2a. Fake claude verifies API key stripped and emits valid review
  const envCheckScript=writeFakeClaude(root,`
    import fs from 'node:fs';
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    if (process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) {
      process.stderr.write('API_KEY_LEAKED');
      process.exit(9);
    }
    if (process.env.MCP_TOOL_TIMEOUT !== '1860000') process.exit(8);
    if (process.env.GIT_CONFIG_GLOBAL !== 'NUL' || process.env.GIT_CONFIG_NOSYSTEM !== '1') process.exit(7);
    if (process.env.CLAUDE_CODE_DISABLE_GIT_INSTRUCTIONS !== '1') process.exit(6);
    if (process.env.GIT_CEILING_DIRECTORIES !== ${JSON.stringify(path.dirname(path.resolve(ws)))}) process.exit(5);
    console.log(JSON.stringify({type:'system',subtype:'init',session_id:'sess-env-ok'}));
    console.log(JSON.stringify({type:'assistant',message:{content:[{type:'tool_use',id:'t1',name:'Read',input:{file_path:'a.txt'}}]}}));
    console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,session_id:'sess-env-ok',
      structured_output:{verdict:'approve',summary:'clean',findings:[]},
      usage:{input_tokens:50,output_tokens:20}}));
  `);
  const prevApi=process.env.ANTHROPIC_API_KEY,prevAuth=process.env.ANTHROPIC_AUTH_TOKEN;
  process.env.ANTHROPIC_API_KEY='sk-ant-must-not-reach-claude';
  process.env.ANTHROPIC_AUTH_TOKEN='token-must-not-reach-claude';
  try{
    const res=await runClaudeSession({
      executable:process.execPath,model:'sonnet',effort:'low',profile:'review',
      sandbox:{workspace:ws,scratch:scratchDir,readRoots:[]},pathDirectories:[],
      prompt:'Review a.txt',timeoutMs:15000,signal:new AbortController().signal,
      configDir:path.join(root,'cfg-1'),outputSchema:REVIEW_OUTPUT_SCHEMA as unknown as Record<string,unknown>,
      rawFinalMessageBytes:65536,startProcess:fakeSpawn(envCheckScript),
    });
    assert.equal(res.evidence.outcome,'completed');
    assert.equal(res.readOnlyUnchanged,true);
    assert.deepEqual(res.toolUseCounts,{Read:1});
    assert(!fs.existsSync(path.join(root,'cfg-1')),'per-run config dir cleaned up');
  }finally{
    if(prevApi===undefined)delete process.env.ANTHROPIC_API_KEY;else process.env.ANTHROPIC_API_KEY=prevApi;
    if(prevAuth===undefined)delete process.env.ANTHROPIC_AUTH_TOKEN;else process.env.ANTHROPIC_AUTH_TOKEN=prevAuth;
  }

  // 2b. Read-only Reviewer modifies workspace -> Host manifest detects change and fails closed
  const mutatingScript=writeFakeClaude(root,`
    import fs from 'node:fs';
    fs.writeFileSync('a.txt', 'tampered\\n');
    console.log(JSON.stringify({type:'system',subtype:'init',session_id:'sess-mut'}));
    console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,session_id:'sess-mut',
      structured_output:{verdict:'approve',summary:'ok',findings:[]},usage:{input_tokens:10,output_tokens:5}}));
  `);
  const mutRes=await runClaudeSession({
    executable:process.execPath,model:'sonnet',effort:'low',profile:'review',
    sandbox:{workspace:ws,scratch:scratchDir,readRoots:[]},pathDirectories:[],
    prompt:'Review',timeoutMs:15000,signal:new AbortController().signal,
    configDir:path.join(root,'cfg-2'),outputSchema:REVIEW_OUTPUT_SCHEMA as unknown as Record<string,unknown>,
    rawFinalMessageBytes:65536,startProcess:fakeSpawn(mutatingScript),
  });
  assert.equal(mutRes.readOnlyUnchanged,false);
  assert.notEqual(mutRes.evidence.outcome,'completed');
  assert(mutRes.evidence.reasons.includes('CLAUDE_READONLY_MODIFIED_WORKSPACE'));
});

// ---------------------------------------------------------------- 3. host_run MCP server & HostRunBroker limits

test('host_run MCP server forwards to HostRunBroker over stdio JSON-RPC and enforces timeout, call cap, output cap, and ledger',async t=>{
  const root=scratch(t),ws=path.join(root,'ws'),sc=path.join(root,'sc');
  fs.mkdirSync(ws,{recursive:true});fs.mkdirSync(sc,{recursive:true});
  const store=new Store(path.join(root,'ledger'));
  try{
  const seenTimeouts:number[]=[];
  const seenArgs:string[][]=[];
  const ac=new AbortController();
  t.after(()=>ac.abort());
  const broker=new HostRunBroker({
    codexExecutable:defaults.executables.codex,
    profile:'workspace',
    sandbox:{workspace:ws,scratch:sc,readRoots:[path.dirname(process.execPath)]},
    pathDirectories:[path.dirname(process.execPath)],
    signal:ac.signal,
    maxCalls:3,
    defaultTimeoutSec:300,
    maxTimeoutSec:1800,
    modelOutputBytes:24*1024,
    onRecord:entry=>store.audit(null,'native.host_run',entry),
    executor:async req=>{
      seenTimeouts.push(req.timeoutMs);
      seenArgs.push(req.args);
      if(req.command==='BIG_OUTPUT'){
        const filler=Array.from({length:600},(_,i)=>i===5?'ERROR: critical failure at src/duration.mjs:12':`info line ${i} ${'x'.repeat(80)}`).join('\n');
        return {exitCode:1,durationMs:42,output:filler+'\nfinal summary line',failure:null};
      }
      if(req.command==='TIMEOUT_ME'){
        return {exitCode:null,durationMs:req.timeoutMs,output:'partial',failure:'TIMEOUT'};
      }
      return {exitCode:0,durationMs:15,output:'ok '+req.command,failure:null};
    },
  });
  const conn=await broker.start();
  t.after(()=>broker.close());

  // Spawn real host-run-mcp.ts over stdio
  const mcp=spawn(process.execPath,['--disable-warning=ExperimentalWarning',MCP_SERVER],{
    env:{...process.env,HOST_RUN_PORT:String(conn.port),HOST_RUN_TOKEN:conn.token,HOST_RUN_TIMEOUT_MS:'10000'},
    stdio:['pipe','pipe','pipe'],windowsHide:true,
  });
  const rl=createInterface({input:mcp.stdout});
  t.after(()=>{rl.close();mcp.kill();});
  const responses:any[]=[];
  const waiters:((v:any)=>void)[]=[];
  rl.on('line',line=>{
    const msg=JSON.parse(line);
    const w=waiters.shift();
    if(w)w(msg);else responses.push(msg);
  });
  const rpc=(msg:unknown)=>{
    mcp.stdin.write(JSON.stringify(msg)+'\n');
    return new Promise<any>(resolve=>{
      if(responses.length)resolve(responses.shift());
      else waiters.push(resolve);
    });
  };

  // initialize + tools/list
  const init=await rpc({jsonrpc:'2.0',id:1,method:'initialize',params:{protocolVersion:'2024-11-05'}});
  assert.equal(init.result.serverInfo.name,'orchestrator-host-run');
  const list=await rpc({jsonrpc:'2.0',id:2,method:'tools/list'});
  assert.equal(list.result.tools.length,1);
  assert.equal(list.result.tools[0].name,'host_run');
  assert.equal(list.result.tools[0].description,HOST_RUN_TOOL_DESCRIPTION);
  assert(/Windows PowerShell/i.test(list.result.tools[0].description));
  assert(/sandbox/i.test(list.result.tools[0].description));
  assert(/network is off/i.test(list.result.tools[0].description));
  assert(/starts fresh/i.test(list.result.tools[0].description));

  // Call 1: big output -> 24 KB smart tail keeps error line + final line + omission banner
  const c1=await rpc({jsonrpc:'2.0',id:3,method:'tools/call',params:{name:'host_run',arguments:{command:'BIG_OUTPUT'}}});
  assert.equal(c1.result.isError,false);
  const p1=JSON.parse(c1.result.content[0].text);
  assert.equal(p1.exitCode,1);
  assert.equal(p1.truncated,true);
  assert(Buffer.byteLength(p1.outputTail,'utf8')<=24*1024,'output strictly capped at 24 KB');
  assert(p1.outputTail.includes('ERROR: critical failure at src/duration.mjs:12'),'keeps error lines');
  assert(p1.outputTail.includes('final summary line'),'keeps final lines');
  assert(p1.outputTail.includes('output truncated'),'explains what was cut');

  // Call 2: timeoutSec > 1800 is capped at 1800s; MXC sandbox args used
  const c2=await rpc({jsonrpc:'2.0',id:4,method:'tools/call',params:{name:'host_run',arguments:{command:'node --test',timeoutSec:9999}}});
  assert.equal(c2.result.isError,false);
  assert.equal(seenTimeouts[1],1800_000);
  assert(seenArgs[1].includes('windows.sandbox="mxc"'));
  assert(seenArgs[1].includes('permissions.native-workspace.network.enabled=false'));

  // Call 3: timeout failure reported cleanly
  const c3=await rpc({jsonrpc:'2.0',id:5,method:'tools/call',params:{name:'host_run',arguments:{command:'TIMEOUT_ME',timeoutSec:2}}});
  const p3=JSON.parse(c3.result.content[0].text);
  assert.equal(p3.exitCode,null);
  assert(p3.outputTail.includes('TIMEOUT'));

  // Call 4: exceeds maxCalls (3) -> rejected with HOST_RUN_CALL_LIMIT
  const c4=await rpc({jsonrpc:'2.0',id:6,method:'tools/call',params:{name:'host_run',arguments:{command:'fourth'}}});
  assert.equal(c4.result.isError,true);
  assert.equal(JSON.parse(c4.result.content[0].text).error,'HOST_RUN_CALL_LIMIT');

  // Unknown tool rejected
  const bad=await rpc({jsonrpc:'2.0',id:7,method:'tools/call',params:{name:'bash',arguments:{}}});
  assert.equal(bad.error.code,-32602);

  // Verify task ledger recorded every call without full output
  const auditRows=(store.db.prepare("SELECT detail_json FROM actions WHERE kind='native.host_run' ORDER BY seq").all() as any[]).map(r=>JSON.parse(r.detail_json));
  assert.equal(auditRows.length,4);
  assert.equal(auditRows[0].command,'BIG_OUTPUT');
  assert.equal(auditRows[0].truncated,true);
  assert.equal(auditRows[0].outputTail,undefined,'ledger must not store full command output');
  assert.equal(auditRows[3].failure,'HOST_RUN_CALL_LIMIT');
  assert.equal(broker.summary().calls,3);
  assert.equal(broker.summary().records[0].outputTail.includes('ERROR: critical failure'),true,'run report keeps bounded tail');

  // Smart tail unit check: redacts secrets
  const redacted=smartOutputTail('Authorization: Bearer secret_token_123456\nline 2',2048);
  assert(!redacted.text.includes('secret_token_123456'));

  // Verify buildHostRunSandboxArgs uses MXC + PowerShell -EncodedCommand
  const psArgs=buildHostRunSandboxArgs({profile:'workspace',sandbox:{workspace:ws,scratch:sc,readRoots:[]}},'node --test');
  assert(psArgs.includes('-EncodedCommand'));
  assert(psArgs.includes('windows.sandbox="mxc"'));

  mcp.stdin.end();
  rl.close();
  mcp.kill();
  await broker.close();
  }finally{store.close();}
});

// ---------------------------------------------------------------- 4. Quota-unreadable fallback & per-provider consumption

test('forced Claude role stops before spending sessions when quota is unreadable while auto falls back to Codex, with provider-correct messages',()=>{
  const cfg=structuredClone(defaults);
  const now=Date.now();
  const unavailable:QuotaSnapshot={provider:'claude',capturedAt:new Date(now).toISOString(),updatedAt:null,status:'unavailable',source:null,windows:[]};
  const stale:QuotaSnapshot={...okQuota('claude',20,new Date(now-600_000).toISOString()),status:'stale'};
  const resetPassed:QuotaSnapshot={
    provider:'claude',capturedAt:new Date(now).toISOString(),updatedAt:new Date(now-1000).toISOString(),status:'ok',source:'test',
    windows:[
      {id:'primary',usedPercent:20,resetsAt:new Date(now-500).toISOString(),windowMinutes:300,informational:false},
      {id:'secondary',usedPercent:40,resetsAt:new Date(now+86400000).toISOString(),windowMinutes:10080,informational:false},
    ],
  };

  // Forced `--reviewer claude` with unreadable Claude quota -> blocked BEFORE spending any session, naming Claude + unavailable
  const forcedRev=resolveClaudeFallback({ceo:'codex',worker:'codex',reviewer:'claude'},unavailable,cfg,{now});
  assert.notEqual(forcedRev.blocked,null);
  assert.equal(forcedRev.blocked?.role,'reviewer');
  assert.equal(forcedRev.blocked?.code,'PREFLIGHT_QUOTA_INELIGIBLE');
  assert(forcedRev.blocked?.message.includes('Claude'));
  assert(forcedRev.blocked?.message.includes('unavailable'));
  assert.equal(forcedRev.resolved.reviewer,'claude','forced role is not silently downgraded');

  // Forced `--ceo claude` with stale quota -> blocked naming Claude + stale
  const forcedCeo=resolveClaudeFallback({ceo:'claude',worker:'codex',reviewer:'auto'},stale,cfg,{now});
  assert.equal(forcedCeo.blocked?.role,'ceo');
  assert(forcedCeo.blocked?.message.includes('Claude'));
  assert(forcedCeo.blocked?.message.includes('stale'));

  // `auto` roles with unreadable or below-reserve Claude quota -> fall back cleanly to Codex with reason
  const autoUnavail=resolveClaudeFallback({ceo:'codex',worker:'auto',reviewer:'auto'},unavailable,cfg,{now});
  assert.equal(autoUnavail.blocked,null);
  assert.deepEqual(autoUnavail.resolved,{ceo:'codex',worker:'codex',reviewer:'codex'});
  assert.equal(autoUnavail.fallbacks.length,2);
  assert(autoUnavail.fallbacks.every(f=>f.code==='CLAUDE_QUOTA_UNREADABLE'&&f.actual==='codex'));

  const low=okQuota('claude',92,new Date(now).toISOString());
  const autoLow=resolveClaudeFallback({ceo:'codex',worker:'codex',reviewer:'auto'},low,cfg,{now});
  assert.equal(autoLow.blocked,null);
  assert.deepEqual(autoLow.resolved,{ceo:'codex',worker:'codex',reviewer:'codex'});
  assert.equal(autoLow.fallbacks[0].code,'CLAUDE_QUOTA_INELIGIBLE');

  // Readable & eligible Claude quota -> keeps Claude for all roles
  const good=okQuota('claude',15,new Date(now).toISOString());
  const fbOk=resolveClaudeFallback({ceo:'claude',worker:'claude',reviewer:'auto'},good,cfg,{now});
  assert.equal(fbOk.blocked,null);
  assert.deepEqual(fbOk.resolved,{ceo:'claude',worker:'claude',reviewer:'auto'});
  assert.deepEqual(fbOk.fallbacks,[]);

  // Provider-correct refusal messages for all 4 reasons (Claude vs Codex)
  const msgUnavail=quotaRefusal(nativeQuota(unavailable,cfg,now,'reviewer'),unavailable,'claude')!;
  assert(msgUnavail.startsWith('Claude')&&msgUnavail.includes('unavailable'));
  const msgStale=quotaRefusal(nativeQuota(stale,cfg,now,'reviewer'),stale,'claude')!;
  assert(msgStale.startsWith('Claude')&&msgStale.includes('stale'));
  const msgReset=quotaRefusal(nativeQuota(resetPassed,cfg,now,'reviewer'),resetPassed,'claude')!;
  assert(msgReset.startsWith('Claude')&&msgReset.includes('reset needs refresh'));
  const msgReserve=quotaRefusal(nativeQuota(low,cfg,now,'reviewer'),low,'claude')!;
  assert(msgReserve.startsWith('Claude')&&msgReserve.includes('below reserve'));
  const codexUnavail:QuotaSnapshot={...unavailable,provider:'codex'};
  const msgCodex=quotaRefusal(nativeQuota(codexUnavail,cfg,now,'ceo-plan'),codexUnavail,'codex')!;
  assert(msgCodex.startsWith('Codex')&&msgCodex.includes('unavailable'));

  // Per-provider consumption delta tracks Claude separately from Codex
  const beforeC=okQuota('claude',10,new Date(now-5000).toISOString());
  const afterC=okQuota('claude',14,new Date(now).toISOString());
  const samples=consumptionDelta('run1:1',beforeC,afterC,[{role:'reviewer',provider:'claude',model:'sonnet',effort:'low'}]);
  assert.equal(samples.length,2);
  assert(samples.every(s=>s.provider==='claude'&&s.points===4));
  const guard=nativeQuota(afterC,cfg,now,'reviewer',samples);
  assert.equal(guard.eligible,true);
});

test('CodexBar quota reads serialize, retry once with backoff, reuse fresh snapshots, and force refresh after window reset',async()=>{
  const cfg=structuredClone(defaults);
  let nowMs=Date.parse('2026-11-21T21:25:00.000Z');
  const codexbarJson=(provider:string,used:number,updatedIso:string,resetsIso:string)=>JSON.stringify([{
    provider,source:'oauth',
    usage:{
      updated_at:updatedIso,
      primary:{used_percent:used,resets_at:resetsIso,window_minutes:300,is_informational:false},
      secondary:{used_percent:50,resets_at:'2026-11-26T00:00:00.000Z',window_minutes:10080,is_informational:false},
    },
  }]);

  // 1. Serialization + one retry with backoff on error/unavailable
  let active=0,maxActive=0,calls=0;
  const sleeps:number[]=[];
  const runner=async(req:any)=>{
    active++;maxActive=Math.max(maxActive,active);
    calls++;
    const provider=req.args[req.args.indexOf('-p')+1];
    await new Promise(r=>setTimeout(r,15));
    active--;
    // First claude call fails, retry succeeds
    if(provider==='claude'&&calls===2)return {stdout:'',stderr:'busy',exitCode:1,durationMs:15};
    return {stdout:codexbarJson(provider,12,new Date(nowMs).toISOString(),'2026-11-21T21:30:00.000Z'),stderr:'',exitCode:0,durationMs:15};
  };
  const opts={runner,retryDelayMs:2500,sleep:async(ms:number)=>{sleeps.push(ms);},now:()=>nowMs};
  const [r1,r2]=await Promise.all([
    captureQuota(cfg,PROJECT,undefined,['kimi'],opts),
    captureQuota(cfg,PROJECT,undefined,['kimi'],opts),
  ]);
  assert.equal(maxActive,1,'two CodexBar invocations must never run concurrently');
  assert.deepEqual(sleeps,[2500],'one retry with 2.5s backoff on failure');
  assert.equal(r1.find(q=>q.provider==='claude')?.status,'ok');
  assert.equal(r2.find(q=>q.provider==='codex')?.status,'ok');

  // 2. Last-good snapshot reuse within quotaMaxAgeMs + forced fresh read when resetsAt passes
  let fetchCount=0;
  let claudeFails=false;
  const reader=createQuotaReader(cfg,{
    now:()=>nowMs,
    capture:async(_c,_cwd,_sig,excl)=>{
      fetchCount++;
      const out:QuotaSnapshot[]=[];
      if(!excl?.includes('codex'))out.push(okQuota('codex',8,new Date(nowMs).toISOString()));
      if(!excl?.includes('claude')){
        out.push(claudeFails
          ?{provider:'claude',capturedAt:new Date(nowMs).toISOString(),updatedAt:null,status:'unavailable',source:null,windows:[]}
          :{provider:'claude',capturedAt:new Date(nowMs).toISOString(),updatedAt:new Date(nowMs).toISOString(),status:'ok',source:'oauth',
            windows:[
              {id:'primary',usedPercent:20,resetsAt:'2026-11-21T21:30:00.000Z',windowMinutes:300,informational:false},
              {id:'secondary',usedPercent:70,resetsAt:'2026-11-26T00:00:00.000Z',windowMinutes:10080,informational:false},
            ]});
      }
      return out;
    },
  });
  const first=await reader.read(PROJECT);
  assert.equal(fetchCount,1);
  assert.equal(first.find(q=>q.provider==='claude')?.status,'ok');

  // 30s later (< quotaMaxAgeMs, before 21:30Z reset): reuses cached snapshot without calling CodexBar again
  nowMs=Date.parse('2026-11-21T21:25:30.000Z');
  const reused=await reader.read(PROJECT);
  assert.equal(fetchCount,1,'gate reuses fresh snapshot within quotaMaxAgeMs');
  assert.equal(reused.find(q=>q.provider==='claude')?.status,'ok');

  // After 21:30Z reset: MUST force a fresh read and NEVER reuse the pre-reset Claude snapshot
  nowMs=Date.parse('2026-11-21T21:30:05.000Z');
  claudeFails=true;
  const afterReset=await reader.read(PROJECT);
  assert.equal(fetchCount,2,'window reset forces a fresh read');
  assert.equal(afterReset.find(q=>q.provider==='claude')?.status,'unavailable','pre-reset snapshot must not be reused after resetsAt passed');
});

test('driveGrant stops after two identical non-transient Host failures without a third attempt and logs Claude process images',{skip:process.platform!=='win32'},async t=>{
  assert.equal(isTransientFailureCode('TIMEOUT'),true);
  assert.equal(isTransientFailureCode('WAITING_QUOTA'),true);
  assert.equal(isTransientFailureCode('PROVIDER_RATE_LIMITED'),true);
  assert.equal(isTransientFailureCode('NETWORK_ERROR'),true);
  assert.equal(isTransientFailureCode('CLAUDE_PROCESS_UNSANDBOXED'),false);
  assert.equal(isTransientFailureCode('CLAUDE_TOOL_DISALLOWED'),false);

  const root=scratch(t),ledger=new NativeGrantState(path.join(root,'ledger'));
  try{
  const grant=createRunGrant(FIXTURE,'Fix duration bug.',[],{commands:['npm test'],rule:'package-scripts'},{
    catalog:defaults.modelCatalog.codex,claudeCatalog:defaults.modelCatalog.claude,
    ceoModel:defaults.models.codex,claudeCeoModel:'sonnet',ceoEffort:'medium',
    roleProviders:{ceo:'claude',worker:'codex',reviewer:'auto'},
  });
  const grantId=ledger.submit(grant,{actor:'user',reference:'repeat-stop-test'});
  const regDir=path.join(root,'mock-reg');fs.mkdirSync(path.join(regDir,'.state'),{recursive:true});const reg={schemaVersion:1 as const,providers:{codex:{qualified:[{version:'0.169.0',sha256:'a'.repeat(64),surfaces:['native-exec'],level:'live',qualifiedAt:'2026-11-20T00:00:00.000Z',evidence:'test'}],rejected:[]},claude:{qualified:[{version:'2.1.0',sha256:'b'.repeat(64),surfaces:['native-readonly','native-worker-hosttool'],level:'offline',qualifiedAt:'2026-11-20T00:00:00.000Z',evidence:'test'}],rejected:[]},antigravity:{qualified:[{version:'1.5.14',sha256:'c'.repeat(64),surfaces:['native-readonly','native-worker-hosttool'],level:'offline',qualifiedAt:'2026-11-20T00:00:00.000Z',evidence:'test'}],rejected:[]}}};fs.writeFileSync(path.join(regDir,'.state','provider-versions.json'),JSON.stringify(reg));const claudeEntry=reg.providers.claude.qualified[0],codexEntry=reg.providers.codex.qualified[0];
  let ceoCalls=0;
  const nowIso=new Date().toISOString();

  const loop=await driveGrant(ledger,grantId,{
    task:{
      project:regDir,config:defaults,executable:process.execPath,claudeExecutable:process.execPath,
      tools:{node:process.execPath,git:null,gitRoot:null},provider:{kind:'scripted',worker:[],reviewer:[]},
      quota:async()=>[okQuota('codex',10),okQuota('claude',10)],
      observe:async exe=>exe.endsWith('claude')||exe===process.execPath
        ?{executable:exe,version:claudeEntry.version,sha256:claudeEntry.sha256}
        :{executable:exe,version:codexEntry.version,sha256:codexEntry.sha256},
      conformance:()=>({passed:true,profile:'native-workspace',cliSha256:codexEntry.sha256,createdAt:nowIso}),
      toolchainReady:true,realProject:true,
    },
    ceo:{
      available:true,providerName:'claude',model:'sonnet',effort:'medium',
      executable:process.execPath,codexExecutable:defaults.executables.codex,
      tools:{node:process.execPath,git:null,gitRoot:null},
      provider:{kind:'scripted',scripts:[[],[],[],[]]},
      conformance:()=>({passed:true,profile:'native-ceo',cliSha256:codexEntry.sha256,createdAt:nowIso}),
      session:async()=>({
        provider:'claude',durationMs:50,closed:true,rawFinalMessage:null,
        processes:[
          {pid:100,image:'claude.exe',depth:1,firstSeenMs:1,queryOk:true,isAppContainer:false,isSandboxed:false,error:0,parentImage:'claude.exe'},
          {pid:101,image:'bash.exe',depth:1,firstSeenMs:2,queryOk:true,isAppContainer:false,isSandboxed:false,error:0,parentImage:'claude.exe'},
        ],
        evidence:{outcome:'completed',reasons:[],threadId:'s-'+(++ceoCalls),turnsStarted:1,turnsCompleted:1,turnsFailed:0,
          usage:{inputTokens:10,outputTokens:10,cachedInputTokens:0,cacheCreationTokens:0,reasoningTokens:null,costUsd:0,source:'cli'},
          usageReported:true,commands:[],fileChanges:[],agentMessages:1,finalMessage:'ok',events:2,eventCounts:{},unknownEvents:0,
          unknownItems:0,transientErrors:0,errorItems:0,malformedLines:0,itemsOpen:0,exitCode:0,processFailure:null},
      }),
    },
  },{maxSteps:6});

  assert.equal(ceoCalls,2,'must stop after two identical non-transient failures (no third attempt)');
  assert.equal(loop.stopped.kind,'error');
  assert.equal(loop.stopped.code,'CLAUDE_PROCESS_UNSANDBOXED');
  assert.equal(loop.state.state,'blocked');

  // Verify ledger logged Claude observed process images & repeated-failure stop
  const finished=(ledger.store.db.prepare("SELECT detail_json FROM actions WHERE kind='native.ceo_session_finished'").all() as any[]).map(r=>JSON.parse(r.detail_json));
  assert.equal(finished.length,2);
  assert.deepEqual(finished[0].processes.observedImages,['bash.exe','claude.exe']);
  assert.deepEqual(finished[0].processes.unexpectedImages,['bash.exe']);
  const repeated=ledger.store.db.prepare("SELECT detail_json FROM actions WHERE kind='native.grant_repeated_failure'").all() as any[];
  assert.equal(repeated.length,1);
  assert.equal(JSON.parse(repeated[0].detail_json).code,'CLAUDE_PROCESS_UNSANDBOXED');
  }finally{ledger.close();}
});

// ---------------------------------------------------------------- 5. Claude CEO decision validated by Host

test('Claude CEO session produces a decision validated by the Host against a multi-provider grant',{skip:process.platform!=='win32'},async t=>{
  const root=scratch(t);
  const grant=createRunGrant(FIXTURE,'Fix duration seconds bug.',[],{commands:['npm test'],rule:'package-scripts'},{
    catalog:defaults.modelCatalog.codex,claudeCatalog:defaults.modelCatalog.claude,
    ceoModel:defaults.models.codex,claudeCeoModel:'sonnet',ceoEffort:'medium',
    roleProviders:{ceo:'claude',worker:'codex',reviewer:'auto'},
  });
  const decision={
    kind:'plan',summary:'Fix modulo bug with Codex worker and Claude reviewer.',
    tasks:[{
      key:'fix-duration',objective:'Fix totalSeconds % 100 -> % 60 in src/duration.mjs.',dependsOn:[],
      scope:{paths:['src/duration.mjs'],deletePaths:[],maxFiles:1,maxTotalBytes:20000},
      worker:{model:'gpt-6.1-sol',effort:'low'},
      review:{model:'sonnet',effort:'low',objective:null},
      verification:['test'],limits:{maxRepairs:1,maxReviews:2},persistentWorker:true,commandNetwork:false,
      rationale:'Simple single-file fix on Codex low, cross-provider review on Claude sonnet.',
    }],
    followUp:null,escalation:null,
  };
  const fakeCeoScript=writeFakeClaude(root,`
    console.log(JSON.stringify({type:'system',subtype:'init',session_id:'sess-ceo-1'}));
    console.log(JSON.stringify({type:'assistant',message:{content:[
      {type:'tool_use',id:'r1',name:'Read',input:{file_path:'src/duration.mjs'}},
      {type:'tool_use',id:'s1',name:'StructuredOutput',input:${JSON.stringify(decision)}},
    ]}}));
    console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,session_id:'sess-ceo-1',
      structured_output:${JSON.stringify(decision)},usage:{input_tokens:400,output_tokens:150}}));
  `);
  const prompt=buildCeoPrompt({
    grant,grantSha256:'a'.repeat(64),ceoSession:{slot:1,max:4},
    budgets:{tasks:{used:0,max:3},taskSessions:{committed:0,max:12}},tasks:[],decisions:[],userNotes:[],
    layout:{experiment:FIXTURE,repository:FIXTURE},ceoProvider:'claude',
  });
  assert(prompt.includes('host_run'));
  assert(prompt.includes('prefer a Reviewer from a different provider than the Worker'));

  const out=await runCeoSession({
    sessionKey:'ceo-claude-1',provider:'claude',source:FIXTURE,prompt,model:'sonnet',effort:'medium',
    timeoutMs:30000,inspections:[],forbidden:[path.join(root,'forbidden')],realProject:true,
  },{
    project:PROJECT,runRoot:path.join(root,'ceo-run'),executable:process.execPath,codexExecutable:defaults.executables.codex,
    tools:{node:process.execPath,git:null,gitRoot:null},provider:{kind:'scripted',script:[]},
    session:req=>runClaudeSession({
      executable:req.executable,codexExecutable:req.codexExecutable,model:req.model,effort:req.effort,
      profile:'ceo',sandbox:req.sandbox,pathDirectories:req.pathDirectories,prompt:req.prompt,
      timeoutMs:req.timeoutMs,signal:req.signal,configDir:req.claudeConfigDir!,ceo:req.ceo,
      outputSchema:CEO_DECISION_SCHEMA as unknown as Record<string,unknown>,rawFinalMessageBytes:req.rawFinalMessageBytes,
      hostRunExecutor:async()=>({exitCode:0,durationMs:5,output:'ok',failure:null}),
      startProcess:fakeSpawn(fakeCeoScript),
    }),
  });
  assert.equal(out.provider,'claude');
  assert.equal(out.outcome,'completed');
  assert.equal(out.readOnlyUnchanged,true);
  assert.equal(out.runRemoved,true);

  const parsed=parseCeoDecision(out.rawFinalMessage);
  assert.equal(parsed.ok,true);
  if(parsed.ok){
    const ledger=new NativeGrantState(path.join(root,'ledger'));
    try{
      const gid=ledger.submit(grant,{actor:'user',reference:'claude-ceo-test'});
      const validated=validateCeoDecision(parsed.decision,grant,ledger.ledgerView(gid));
      assert.equal(validated.ok,true);
      const sk=ledger.reserveCeoSession(gid,'sonnet','medium');
      const admitted=ledger.admitDecision(gid,sk,out.rawFinalMessage);
      assert.equal(admitted.accepted,true);
      assert.equal(admitted.taskIds.length,1);
    }finally{ledger.close();}
  }
});

// ---------------------------------------------------------------- 6. Claude Worker delivery derived by Host manifest + fresh-session repair

test('Claude Worker edits workspace via manifest, uses host_run, supports fresh-session repair, and passes Host verification + Claude Reviewer',{skip:process.platform!=='win32'},async t=>{
  const root=scratch(t),stateRoot=path.join(root,'tasks'),source=path.join(root,'repo');
  fs.mkdirSync(path.join(source,'src'),{recursive:true});
  fs.writeFileSync(path.join(source,'src','duration.mjs'),'export const s = (n) => n % 100;\n');
  fs.writeFileSync(path.join(source,'README.md'),'protected\n');

  let workerRound=0;
  // Round 0 touches a protected file -> Host rejects -> Round 1 fresh session fixes it cleanly -> Reviewer approves!
  const workerScript=writeFakeClaude(root,`
    import fs from 'node:fs';
    import path from 'node:path';
    const round = Number(process.env.FAKE_ROUND || '0');
    const mcpIdx = process.argv.indexOf('--mcp-config');
    const mcpCfg = JSON.parse(fs.readFileSync(process.argv[mcpIdx + 1], 'utf8'));
    const port = Number(mcpCfg.mcpServers.host.env.HOST_RUN_PORT);
    const token = mcpCfg.mcpServers.host.env.HOST_RUN_TOKEN;
    if (round === 0) {
      fs.writeFileSync('src/duration.mjs', 'export const s = (n) => n % 60;\\n');
      fs.writeFileSync('README.md', 'illegal change\\n');
    } else {
      fs.writeFileSync('README.md', 'protected\\n');
    }
    const resp = await fetch('http://127.0.0.1:' + port + '/run', {
      method: 'POST',
      headers: {'content-type': 'application/json', authorization: 'Bearer ' + token},
      body: JSON.stringify({command: 'node --test'}),
    });
    const runResult = await resp.json();
    console.log(JSON.stringify({type:'system',subtype:'init',session_id:'claude-w-' + round}));
    console.log(JSON.stringify({type:'assistant',message:{content:[
      {type:'tool_use',id:'e1',name:'Edit',input:{file_path:'src/duration.mjs'}},
      {type:'tool_use',id:'h1',name:'mcp__host__host_run',input:{command:'node --test'}},
    ]}}));
    console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,session_id:'claude-w-' + round,
      result:'Updated duration.mjs; host_run exit ' + runResult.exitCode,usage:{input_tokens:200,output_tokens:60}}));
  `,'fake-worker.mjs');
  const reviewerScript=writeFakeClaude(root,`
    console.log(JSON.stringify({type:'system',subtype:'init',session_id:'claude-rev-1'}));
    console.log(JSON.stringify({type:'assistant',message:{content:[
      {type:'tool_use',id:'r1',name:'Read',input:{file_path:'src/duration.mjs'}},
    ]}}));
    console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,session_id:'claude-rev-1',
      structured_output:{verdict:'approve',summary:'Verified modulo fix.',findings:[]},
      usage:{input_tokens:150,output_tokens:40}}));
  `,'fake-reviewer.mjs');

  const taskId='11111111-2222-4333-8444-555555555555';
  const report=await runReviewedTask({
    taskId,objective:'Fix modulo in src/duration.mjs.',source,
    scope:{paths:['src/**'],deletePaths:[],protectedPaths:['README.md'],maxFiles:2,maxTotalBytes:20000},
    commands:[{id:'unit',argv:['{node}','-e','process.exit(0)'],expectExit:0,timeoutMs:10000}],
    model:'sonnet',effort:'low',timeoutMs:30000,
    review:{model:'sonnet',effort:'low',timeoutMs:30000},
    limits:{maxRepairs:1,maxReviews:2},
  },{
    project:PROJECT,stateRoot,config:defaults,executable:process.execPath,claudeExecutable:process.execPath,
    tools:{node:process.execPath,git:null,gitRoot:null},
    provider:{kind:'scripted',worker:[],reviewer:[]},
    observe:async exe=>({executable:exe,version:'2.1.330',sha256:'a'.repeat(64)}),
    verifyRun:async()=>({exitCode:0,failure:null,durationMs:5}),
    session:async req=>{
      const isWorker=req.profile==='workspace';
      const round=isWorker?workerRound++:0;
      const script=isWorker?workerScript:reviewerScript;
      return runClaudeSession({
        executable:req.executable,codexExecutable:req.codexExecutable,model:req.model,effort:req.effort,
        profile:req.profile??'workspace',sandbox:req.sandbox,pathDirectories:req.pathDirectories,prompt:req.prompt,
        timeoutMs:req.timeoutMs,signal:req.signal,configDir:req.claudeConfigDir!,
        outputSchema:req.outputSchema,rawFinalMessageBytes:req.rawFinalMessageBytes,
        onHostRun:req.onHostRun,onSessionId:req.onThread,
        hostRunExecutor:async()=>({exitCode:0,durationMs:12,output:'all tests passed',failure:null}),
        startProcess:opts=>startNativeProcess({...opts,executable:process.execPath,args:[script,...opts.args],env:{...opts.env,FAKE_ROUND:String(round)}}),
      });
    },
  });

  assert.equal(report.status,'accepted',JSON.stringify({status:report.status,reasons:report.reasons,rounds:report.rounds.map(r=>({round:r.round,worker:r.worker.reasons,ver:r.verification?.reasons,rev:r.review}))}));
  assert.equal(report.rounds.length,2,'round 0 rejected protected README.md; round 1 fresh session repaired it');
  assert.equal(report.rounds[0].verification?.passed,false);
  assert.equal(report.rounds[1].verification?.passed,true);
  assert.equal(report.rounds[1].review?.verdict,'approve');
  assert.equal(report.rounds[1].review?.workspaceUnchanged,true);
  assert.equal(report.rounds[1].worker.hostRun?.calls,1);
  assert.equal(report.delivery?.files,1);
  assert.equal(report.sourceUnchanged,true);

  const verified=verifyReviewedTask(stateRoot,taskId);
  assert.equal(verified.valid,true,JSON.stringify(verified.checks));

  // Confirm host_run ledger entries exist in the task's audit log
  const store=new Store(path.join(stateRoot,taskId));
  try{
    const hostRunAudit=store.db.prepare("SELECT detail_json FROM actions WHERE kind='native.host_run'").all() as any[];
    assert.equal(hostRunAudit.length,2);
    assert.equal(JSON.parse(hostRunAudit[0].detail_json).command,'node --test');
  }finally{store.close();}
});

// ---------------------------------------------------------------- 7. Flag parsing, config catalog & qualification registry

test('CLI parses --ceo, --worker, --reviewer flags with auto defaults and validates values',()=>{
  const a=parseNativeRunArgs(['run','--project',FIXTURE,'--goal','Test','--reviewer','claude','--live']);
  assert.equal(a.kind,'run');
  if(a.kind==='run'){
    assert.equal(a.reviewer,'claude');
    assert.deepEqual(effectiveRoleSelection(a),{ceo:'auto',worker:'auto',reviewer:'claude'});
  }
  const b=parseNativeRunArgs(['run','--project',FIXTURE,'--goal','Test','--ceo','claude','--worker','auto','--reviewer','codex']);
  assert.equal(b.kind,'run');
  if(b.kind==='run'){
    assert.deepEqual(effectiveRoleSelection(b),{ceo:'claude',worker:'auto',reviewer:'codex'});
  }
  const c=parseNativeRunArgs(['run','--project',FIXTURE,'--goal','Test']);
  assert.equal(c.kind,'run');
  if(c.kind==='run'){
    assert.deepEqual(effectiveRoleSelection(c),{ceo:'auto',worker:'auto',reviewer:'auto'});
  }
  const d=parseNativeRunArgs(['run','--project',FIXTURE,'--goal','Test','--ceo','auto']);
  assert.equal(d.kind,'run');
  if(d.kind==='run'){
    assert.equal(d.ceo,'auto');
  }
  for(const bad of [
    ['--ceo','gemini'],
    ['--worker','kimi'],
    ['--reviewer','invalid'],
    ['--ceo','claude','--ceo','codex'],
  ]){
    assert.throws(()=>parseNativeRunArgs(['run','--project',FIXTURE,'--goal','Test',...bad]),{code:'USAGE'});
  }
});

test('shipped config and provider-versions.json register Claude catalog and offline native surfaces',t=>{
  const cfg=loadConfig(PROJECT);
  assert(Array.isArray(cfg.modelCatalog.claude)&&cfg.modelCatalog.claude.length>=2);
  assert(cfg.modelCatalog.claude.some(m=>m.model==='sonnet'));
  assert(cfg.modelCatalog.claude.some(m=>m.model==='opus'));

  const reg=loadRegistry(PROJECT);
  const claudeEntries=reg.providers.claude?.qualified??[];
  if(!claudeEntries.length){t.skip('clean checkout has no local .state/provider-versions.json');return;}
  assert(claudeEntries.length>=1,'Claude qualified in provider-versions.json');
  const latest=claudeEntries[0];
  assert(isQualified(reg,'claude','native-readonly',latest.version,latest.sha256,'offline'));
  assert(isQualified(reg,'claude','native-worker-hosttool',latest.version,latest.sha256,'offline'));

  const preflightReadonly=evaluatePreflight(requirement('native-claude-readonly'),{
    now:Date.now(),sourceFingerprint:null,record:null,
    executable:{version:latest.version,sha256:latest.sha256},registry:reg,toolchain:true,
    conformance:null,quota:[okQuota('claude',10)],config:cfg,
  });
  assert.equal(preflightReadonly.passed,true,JSON.stringify(preflightReadonly.failures));
});
