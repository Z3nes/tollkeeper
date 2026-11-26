// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import test from 'node:test';
import assert from 'node:assert/strict';
import {SafeError} from '../src/security.ts';
import {NATIVE_DISABLED_FEATURES,nativeExecArgs} from '../src/native/codex-exec.ts';
import {NativeEventCollector} from '../src/native/exec-events.ts';
import {workspaceSettings} from '../src/native/sandbox-profile.ts';
import {assessProcesses,sessionEnvironment} from '../src/native/session.ts';
import type {ProcessObservation} from '../src/native/session.ts';
import {REQUIRED_SCENARIOS,rehearsalPassed} from '../src/native/exec-rehearsal.ts';

const WS='D:\\runs\\t\\workspace',spec=()=>({workspace:WS,scratch:'D:\\runs\\t\\scratch',readRoots:['C:\\Program Files\\nodejs']});
const request=(over:Partial<Parameters<typeof nativeExecArgs>[0]>={})=>({model:'gpt-6.1-sol',effort:'low' as const,workspace:WS,sandboxSettings:workspaceSettings(spec()),ephemeral:true,...over});
const code=(c:string)=>(e:unknown)=>e instanceof SafeError&&e.code===c;

// Event shapes below are the ones observed from the real CLI (docs/N1.3-EXEC-PROTOCOL.md), with synthetic values.
const T='01a1da7d-1a3d-7dc3-b35e-2bfa84db4329';
const thread=JSON.stringify({type:'thread.started',thread_id:T}),turn=JSON.stringify({type:'turn.started'});
const usage={input_tokens:400,cached_input_tokens:10,cache_write_input_tokens:0,output_tokens:80,reasoning_output_tokens:5};
const done=JSON.stringify({type:'turn.completed',usage});
const command=(id:string,phase:'started'|'completed',exit:number|null=null,output='')=>JSON.stringify({type:'item.'+phase,item:{id,type:'command_execution',command:'"powershell.exe" -Command \'node --test\'',aggregated_output:output,exit_code:exit,status:phase==='started'?'in_progress':exit===0?'completed':'failed'}});
const change=(id:string,phase:'started'|'completed',file:string,status:string,kind='update')=>JSON.stringify({type:'item.'+phase,item:{id,type:'file_change',changes:[{path:file,kind}],status}});
const message=(id:string,text:string)=>JSON.stringify({type:'item.completed',item:{id,type:'agent_message',text}});
const collect=(lines:string[],exit:number|null=0,failure:string|null=null)=>{const c=new NativeEventCollector(WS);for(const l of lines)c.line(l);return c.finish(exit,failure);};
const full=[thread,turn,command('item_1','started'),command('item_1','completed',1,'x'.repeat(50)),change('item_2','started',WS+'\\src\\duration.mjs','in_progress'),change('item_2','completed',WS+'\\src\\duration.mjs','completed'),
  command('item_3','started'),command('item_3','completed',0),message('item_4','Fixed the modulo. Bearer abcdefghijklmnop'),done];

test('native exec arguments keep the coding tools and the verified sandbox, and load nothing from the user',()=>{
  const args=nativeExecArgs(request());
  assert.deepEqual(args.slice(0,2),['--no-daemon','exec']);assert.equal(args.at(-1),'-');
  for(const flag of ['--json','--skip-git-repo-check','--ignore-user-config','--ignore-rules','--strict-config','--ephemeral'])assert(args.includes(flag),flag);
  assert.deepEqual(args.slice(args.indexOf('--cd'),args.indexOf('--cd')+2),['--cd',WS]);assert.deepEqual(args.slice(args.indexOf('--model'),args.indexOf('--model')+2),['--model','gpt-6.1-sol']);
  const settings=args.flatMap((a,i)=>a==='-c'?[args[i+1]]:[]);
  for(const s of ['windows.sandbox="mxc"','approval_policy="never"','default_permissions="native-workspace"','permissions.native-workspace.network.enabled=false','model_reasoning_effort="low"','web_search="disabled"','forced_login_method="chatgpt"','mcp_servers={}','project_doc_max_bytes=0'])assert(settings.includes(s),s);
  assert(!settings.some(s=>s.startsWith('openai_base_url')),'a live session never points at another provider');
  const disabled=args.flatMap((a,i)=>a==='--disable'?[args[i+1]]:[]);
  assert.deepEqual(disabled,[...NATIVE_DISABLED_FEATURES]);
  for(const coding of ['shell_tool','unified_exec','apply_patch_freeform','code_mode','code_mode_host','view_image'])assert(!(disabled as string[]).includes(coding),coding+' must stay available to the Worker');
  assert(!args.includes('--dangerously-bypass-approvals-and-sandbox')&&!args.some(a=>/danger|bypass|full-access/i.test(a)));
});

test('native exec arguments refuse a weakened sandbox, an unsupported effort and invalid resume or provider values',()=>{
  const settings=workspaceSettings(spec());
  for(const mutated of [settings.filter(s=>s!=='windows.sandbox="mxc"'),settings.map(s=>s.replace('network.enabled=false','network.enabled=true')),settings.map(s=>s.replace('":root" = "deny"','":root" = "write"')),
    settings.map(s=>s.replace('approval_policy="never"','approval_policy="on-request"')),[...settings,'sandbox_mode="danger-full-access"'],[]])
    assert.throws(()=>nativeExecArgs(request({sandboxSettings:mutated})),code('SANDBOX_BACKEND_REQUIRED'));
  assert.throws(()=>nativeExecArgs(request({effort:'turbo' as any})),code('EFFORT_UNSUPPORTED'));assert.throws(()=>nativeExecArgs(request({model:'not-a-model'})),SafeError);
  assert.throws(()=>nativeExecArgs(request({workspace:'relative'})),code('PATH_DENIED'));
  assert.throws(()=>nativeExecArgs(request({resumeThreadId:T})),code('RESUME_INVALID'),'an ephemeral session cannot be resumed');
  assert.throws(()=>nativeExecArgs(request({ephemeral:false,resumeThreadId:'x; rm -rf'})),code('RESUME_INVALID'));
  assert.throws(()=>nativeExecArgs(request({loopbackProviderPort:70000})),code('PROVIDER_INVALID'));
  const resume=nativeExecArgs(request({ephemeral:false,resumeThreadId:T}));
  assert.deepEqual(resume.slice(1,4),['exec','resume',T]);assert(!resume.includes('--cd')&&!resume.includes('--color')&&!resume.includes('--ephemeral'));
  const rehearsal=nativeExecArgs(request({loopbackProviderPort:4567})),rs=rehearsal.flatMap((a,i)=>a==='-c'?[rehearsal[i+1]]:[]);
  assert(rs.includes('openai_base_url="http://127.0.0.1:4567/v1"')&&!rs.some(s=>s.startsWith('forced_login_method')));
});

test('a live session keeps the CLI login but gives tools only the fixed PATH and the session scratch',()=>{
  const previous=process.env.N2_SECRET_FOR_TEST;process.env.N2_SECRET_FOR_TEST='must-not-leak';
  try{
    const live=sessionEnvironment({sandbox:spec(),pathDirectories:['C:\\Program Files\\nodejs'],mode:{kind:'live'}});
    assert(!JSON.stringify(live).includes('must-not-leak'));
    assert.equal(live.PATH!.split(';').length,2);assert(live.PATH!.toLowerCase().includes('system32'));
    assert(String(live.TEMP).toLowerCase().startsWith('d:\\runs\\t\\scratch\\'));assert.equal(live.NODE_OPTIONS,'--preserve-symlinks --preserve-symlinks-main');
    assert.equal(live.CODEX_HOME,undefined,'the CLI finds its own login home');assert.notEqual(String(live.USERPROFILE??live.userprofile??'').toLowerCase().startsWith('d:\\runs\\t\\scratch'),true);
    const rehearsal=sessionEnvironment({sandbox:spec(),pathDirectories:[],mode:{kind:'rehearsal',port:1,cliHome:'D:\\runs\\t\\scratch\\codex-home'}});
    assert.equal(rehearsal.CODEX_HOME,'D:\\runs\\t\\scratch\\codex-home');assert(String(rehearsal.USERPROFILE).toLowerCase().startsWith('d:\\runs\\t\\scratch\\'));
  }finally{if(previous===undefined)delete process.env.N2_SECRET_FOR_TEST;else process.env.N2_SECRET_FOR_TEST=previous;}
});

test('process observations accept only sandboxed tools, the CLI\'s own helpers and the CLI\'s own Git',()=>{
  const p=(image:string,sandboxed:boolean,parentImage='codex.exe',queryOk=true):ProcessObservation=>({image,depth:1,firstSeenMs:1,queryOk,isAppContainer:sandboxed,isSandboxed:sandboxed,error:0,parentImage});
  assert.deepEqual(assessProcesses([p('codex.exe',false),p('conhost.exe',false),p('codex-code-mode-host.exe',false),p('git.exe',false),p('git.exe',false,'git.exe'),p('powershell.exe',true,'codex.exe'),p('node.exe',true,'powershell.exe'),p('cmd.exe',true,'x',false)]),
    {observed:8,sandboxed:2,hostSide:5,unread:1,unexpectedUnsandboxed:[]});
  assert.deepEqual(assessProcesses([p('powershell.exe',false)]).unexpectedUnsandboxed,['powershell.exe']);
  assert.deepEqual(assessProcesses([p('git.exe',false,'powershell.exe')]).unexpectedUnsandboxed,['git.exe'],'Git started through a shell must be sandboxed');
  assert.deepEqual(assessProcesses([p('NODE.EXE',false),p('node.exe',false)]).unexpectedUnsandboxed,['node.exe']);
  assert.deepEqual(assessProcesses([{...p('node.exe',false),isSandboxed:true}]).unexpectedUnsandboxed,['node.exe'],'both token flags are required');
});

test('a complete observed lifecycle is the only thing that counts as completed',()=>{
  const e=collect(full);
  assert.deepEqual({outcome:e.outcome,reasons:e.reasons,thread:e.threadId,started:e.turnsStarted,completed:e.turnsCompleted,open:e.itemsOpen},{outcome:'completed',reasons:[],thread:T,started:1,completed:1,open:0});
  assert.deepEqual(e.usage,{inputTokens:400,outputTokens:80,cachedInputTokens:10,reasoningTokens:5,cacheCreationTokens:null,costUsd:null,source:'cli'});assert.equal(e.usageReported,true);
  assert.deepEqual(e.commands.map(c=>[c.exitCode,c.status,c.completed,c.outputBytes]),[[1,'failed',true,50],[0,'completed',true,0]]);
  assert.match(e.commands[0].commandSha256,/^[a-f0-9]{64}$/);assert(!JSON.stringify(e).includes('node --test')&&!JSON.stringify(e).includes('xxxxx'),'no command text or output is retained');
  assert.deepEqual(e.fileChanges,[{id:'item_2',status:'completed',completed:true,changes:[{path:'src/duration.mjs',kind:'update'}],outsideWorkspace:0}]);
  assert.equal(e.agentMessages,1);assert.equal(e.finalMessage,'Fixed the modulo. Bearer [REDACTED]');
});

test('missing, truncated and failed endings are never completed',()=>{
  const outcome=(lines:string[],exit:number|null=0,failure:string|null=null)=>{const e=collect(lines,exit,failure);return [e.outcome,...e.reasons].join(' ');};
  assert.equal(outcome([]),'incomplete NO_THREAD NO_TURN');
  assert.equal(outcome(full.slice(0,-1)),'incomplete TURN_NOT_ENDED','exit 0 without turn.completed');
  assert.equal(outcome(full.slice(0,3).concat(done)),'incomplete ITEMS_OPEN','a command that never reported completion');
  assert.equal(outcome(full,1),'incomplete EXIT_NONZERO');assert.equal(outcome(full,null),'incomplete EXIT_NONZERO');
  assert.equal(outcome([thread,turn,JSON.stringify({type:'turn.completed'})]),'incomplete USAGE_MISSING');
  assert.equal(outcome([thread,turn,JSON.stringify({type:'error',message:'x'}),JSON.stringify({type:'turn.failed',error:{message:'x'}})],1),'failed TURN_FAILED EXIT_NONZERO');
  assert.equal(outcome([thread,turn,JSON.stringify({type:'turn.failed',error:{}})],0),'failed TURN_FAILED','a failed turn is a failure even with exit 0');
  assert.equal(outcome([thread,turn,command('item_1','started')],null,'CANCELLED'),'interrupted CANCELLED TURN_NOT_ENDED ITEMS_OPEN EXIT_NONZERO');
  assert.equal(outcome([thread,turn],null,'TIMEOUT'),'interrupted TIMEOUT TURN_NOT_ENDED EXIT_NONZERO');
  assert.equal(outcome(full,0,'OUTPUT_LIMIT'),'incomplete OUTPUT_LIMIT','a host stop for any other reason is not success either');
  assert.equal(outcome([thread,turn,full[2].slice(0,40)],0),'incomplete TURN_NOT_ENDED','a line cut mid-JSON is counted, not parsed');
});

test('transient notices, unknown events and unknown items are counted without deciding the outcome',()=>{
  const noisy=[thread,JSON.stringify({type:'account/rateLimits/updated',data:1}),turn,JSON.stringify({type:'error',message:'Reconnecting... 2/5'}),JSON.stringify({type:'error',message:'Reconnecting... 3/5'}),
    JSON.stringify({type:'item.completed',item:{id:'item_0',type:'error',message:'Falling back'}}),JSON.stringify({type:'item.started',item:{id:'item_9',type:'future_item_kind'}}),JSON.stringify({type:'item.completed',item:{id:'item_9',type:'future_item_kind'}}),
    'not json at all','{"no":"type"}','[1,2]',JSON.stringify({type:'item.completed',item:{type:'agent_message'}}),'   ',...full.slice(2)];
  const e=collect(noisy);
  assert.equal(e.outcome,'completed');assert.deepEqual({unknownEvents:e.unknownEvents,unknownItems:e.unknownItems,transient:e.transientErrors,errorItems:e.errorItems,malformed:e.malformedLines},{unknownEvents:1,unknownItems:1,transient:2,errorItems:1,malformed:4});
  assert.equal(e.eventCounts.unknown,1);assert(!Object.keys(e.eventCounts).some(k=>k.includes('rateLimits')),'unknown event names are not copied');
});

test('file changes reported outside the workspace are counted as such and never listed as workspace paths',()=>{
  const e=collect([thread,turn,JSON.stringify({type:'item.completed',item:{id:'i1',type:'file_change',status:'completed',changes:[{path:'D:\\elsewhere\\x.txt',kind:'add'},{path:WS+'\\..\\sibling\\y.txt',kind:'add'},{path:WS,kind:'add'},
    {path:WS+'\\src\\ok.mjs',kind:'add'},{path:'src/relative.mjs',kind:'weird kind!'},{kind:'add'},null]}}),done]);
  assert.deepEqual(e.fileChanges[0].changes,[{path:'src/ok.mjs',kind:'add'},{path:'src/relative.mjs',kind:'unknown'}]);assert.equal(e.fileChanges[0].outsideWorkspace,3);
});

test('streams that break the contract stop the session and can never complete afterwards',()=>{
  const broken=(lines:string[],expected:string)=>{const c=new NativeEventCollector(WS);assert.throws(()=>{for(const l of lines)c.line(l);},code(expected),expected);
    c.line(done);const e=c.finish(0,null);assert.notEqual(e.outcome,'completed');assert(e.reasons.includes(expected));};
  broken([turn],'EVENT_BEFORE_THREAD');broken([JSON.stringify({type:'thread.started',thread_id:'x y'})],'THREAD_ID_INVALID');broken([JSON.stringify({type:'thread.started'})],'THREAD_ID_INVALID');
  broken([thread,JSON.stringify({type:'thread.started',thread_id:'01a1da7d-0000-7dc3-b35e-2bfa84db4329'})],'THREAD_ID_CHANGED');
  broken([thread,command('i1','started')],'ITEM_BEFORE_TURN');broken([thread,done],'TURN_END_WITHOUT_START');broken([thread,turn,done,done],'TURN_END_WITHOUT_START');
  broken([thread,turn,command('i1','started'),change('i1','completed','a','completed')],'ITEM_TYPE_CHANGED');
  broken([thread,turn,command('i1','completed',0),command('i1','completed',0)],'ITEM_AFTER_COMPLETION');
  broken([thread,turn,...Array.from({length:70},()=>'garbage')],'MALFORMED_STREAM');
  assert.doesNotThrow(()=>collect([thread,thread,turn,done]),'the same thread announced twice is not a new identity');
});

test('the rehearsal verdict needs every scenario with every check true and an untouched host',()=>{
  const scenario=(id:string,ok=true)=>({id,passed:ok,checks:{a:ok} as Record<string,boolean>,outcome:'x',reasons:[],exitCode:0,durationMs:1,providerRequests:1,events:{},commands:[],fileChanges:[],processes:null});
  const report=()=>({cli:{version:'1.0.0',sha256:'a',observedSha256:'a' as string|null},scenarios:REQUIRED_SCENARIOS.map(id=>scenario(id)),sourceFixtureUnchanged:true,history:{files:1,unchanged:true},fixtureRemoved:true,blockers:[] as string[]});
  assert.equal(rehearsalPassed(report()),true);
  const fails=(mutate:(r:ReturnType<typeof report>)=>void)=>{const r=report();mutate(r);assert.equal(rehearsalPassed(r),false);};
  for(const id of REQUIRED_SCENARIOS){fails(r=>{r.scenarios=r.scenarios.filter(s=>s.id!==id);});fails(r=>{r.scenarios=r.scenarios.map(s=>s.id===id?scenario(id,false):s);});fails(r=>{r.scenarios=r.scenarios.map(s=>s.id===id?{...s,checks:{}}:s);});}
  fails(r=>{r.cli.observedSha256='b';});fails(r=>{r.cli.observedSha256=null;});fails(r=>{r.sourceFixtureUnchanged=false;});fails(r=>{r.history.unchanged=false;});fails(r=>{r.fixtureRemoved=false;});fails(r=>{r.blockers=['X'];});
});
