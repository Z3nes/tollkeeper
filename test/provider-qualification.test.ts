// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {PROJECT,defaults,loadConfig} from '../src/config.ts';
import {SafeError} from '../src/security.ts';
import {capabilities} from '../src/routing.ts';
import {inspectNative,registryAcceptance} from '../src/adapters/native.ts';
import {QUALIFIERS,antigravityQualifier,claudeQualifier,codexQualifier,qualifyProvider} from '../src/providers/qualification.ts';
import type {QualifyOptions} from '../src/providers/qualification.ts';
import {npmLatest} from '../src/providers/release-sources.ts';
import {SURFACES,decideDispatch,isQualified,loadRegistry,localInstallations,recordQualification,recordRejection,resolveProvider,revokeVersion} from '../src/providers/versions.ts';
import type {ProcessRequest,ProcessResult} from '../src/process.ts';

const EXEC_HELP=['--strict-config','--ignore-user-config','--ignore-rules','--ephemeral','--skip-git-repo-check','--json','--color <COLOR>','-m, --model <MODEL>','-C, --cd <DIR>','--output-schema <FILE>','-c, --config <key=value>','--enable <FEATURE>','--disable <FEATURE>'];
const TOP_HELP=['exec','sandbox','app-server','debug','login'].map(c=>'  '+c+'   description').join('\n');
const catalog=()=>({models:Object.entries(capabilities.codex.models).map(([slug,m])=>({slug,supported_reasoning_levels:m.efforts.map(effort=>({effort}))})).concat([{slug:'brand-new-model',supported_reasoning_levels:[{effort:'low'}]}])});
interface Fake {version?:string;execHelp?:string[];topHelp?:string;catalog?:unknown;startup?:QualifyOptions['startup'];sandboxPassed?:boolean;onCheck?:()=>void;workspacePassed?:boolean;rehearsalPassed?:boolean;noToolchain?:boolean;}
function world(fake:Fake={}){
  fs.mkdirSync(path.join(PROJECT,'.state','tests'),{recursive:true});
  const project=fs.mkdtempSync(path.join(PROJECT,'.state','tests','qualify-')),executable=path.join(project,'fake-cli.exe');
  fs.writeFileSync(executable,'fake-binary-1');
  const calls:string[][]=[];
  const runner=async(req:ProcessRequest):Promise<ProcessResult>=>{
    calls.push(req.args);const ok=(stdout:string)=>({stdout,stderr:'',exitCode:0,durationMs:1});
    if(req.args.includes('--version'))return ok('codex-cli '+(fake.version??'9.1.0'));
    if(req.args.includes('exec')&&req.args.includes('--help')){fake.onCheck?.();return ok('Options:\n'+(fake.execHelp??EXEC_HELP).map(f=>'      '+f).join('\n'));}
    if(req.args.includes('models'))return ok(JSON.stringify(fake.catalog??catalog()));
    if(req.args[0]==='--help')return ok('Commands:\n'+(fake.topHelp??TOP_HELP)+'\n'+['--print','--model','--effort','--settings','--output-format','--json-schema','--disable-slash-commands','--print-timeout',
      '--safe-mode','--restricted','--no-chrome','--no-session-persistence','--tools','--allowedTools','--disallowedTools','--strict-mcp-config','--mcp-config','--setting-sources','--permission-mode','--permission-prompts','--session-id','--verbose','--system-prompt','--add-dir','--append-system-prompt'].map(f=>'  '+f).join('\n'));
    return {stdout:'',stderr:'',exitCode:1,durationMs:1};
  };
  const options=(qualifier=codexQualifier,extra:Partial<QualifyOptions>={}):QualifyOptions=>({project,config:structuredClone(defaults),qualifier,executable,runner,now:new Date('2026-12-01T00:00:00.000Z'),
    startup:fake.startup??(async()=>({supported:true as const,inferenceRequests:0 as const,toolsExposed:0 as const,transportRetries:'provider-default' as const})),
    sandbox:(async()=>({report:{passed:fake.sandboxPassed??true,observedBackend:'mxc',probes:Array.from({length:12},()=>({passed:fake.sandboxPassed??true})),blockers:fake.sandboxPassed===false?['R0_PROBE_FAILED:read-outside']:[],history:{unchanged:true},run:'qualification-reports/sandbox/run-x'},path:'x'})) as unknown as QualifyOptions['sandbox'],
    toolchain:async()=>fake.noToolchain?null:{node:'C:\\n\\node.exe',git:'C:\\g\\cmd\\git.exe',gitRoot:'C:\\g',npmCommand:'npm',tsc:null,tscRoot:null},
    workspaceSandbox:(async()=>({report:{passed:fake.workspacePassed??true,blockers:fake.workspacePassed===false?['SANDBOX_PROBE_FAILED:write-outside']:[],witnesses:[{passed:true}],probes:[{passed:fake.workspacePassed??true}],observedBackend:'mxc',run:'r'},path:'x'})) as unknown as QualifyOptions['workspaceSandbox'],
    execRehearsal:(async()=>({report:{passed:fake.rehearsalPassed??true,blockers:fake.rehearsalPassed===false?['REHEARSAL_SCENARIO_FAILED:denials']:[],scenarios:[{passed:fake.rehearsalPassed??true}],run:'r'},path:'x'})) as unknown as QualifyOptions['execRehearsal'],...extra});
  return {project,executable,calls,options,clean:()=>fs.rmSync(project,{recursive:true,force:true})};
}
const run=async(fake:Fake,body:(w:ReturnType<typeof world>)=>Promise<void>)=>{const w=world(fake);try{await body(w);}finally{w.clean();}};
const A='a'.repeat(64),B='b'.repeat(64);

test('a Codex binary that passes every model-free check is recorded for the tool-less and native surfaces, at offline level only',()=>run({},async w=>{
  const report=await qualifyProvider(w.options());
  assert.equal(report.outcome,'qualified');assert.deepEqual(report.checks.map(c=>[c.id,c.passed]),[['identity',true],['cli-surface',true],['model-catalog',true],['toolless-startup',true],['sandbox-baseline',true],['workspace-sandbox',true],['exec-rehearsal',true]]);
  assert.deepEqual(report.surfaces.filter(s=>s.qualified).map(s=>s.surface),['toolless-exec','native-exec']);
  assert.match(report.surfaces.find(s=>s.surface==='r0-dynamic-tools')!.reason!,/historical/);
  assert.deepEqual({m:report.modelCalls,q:report.quotaPolls,n:report.networkRequests,level:report.level},{m:0,q:0,n:0,level:'offline'});
  const entry=loadRegistry(w.project).providers.codex!.qualified[0];
  assert.deepEqual({version:entry.version,sha256:entry.sha256,surfaces:entry.surfaces,level:entry.level,evidence:entry.evidence},{version:'9.1.0',sha256:report.sha256,surfaces:['toolless-exec','native-exec'],level:'offline',evidence:report.reportFile});
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(w.project,report.reportFile!),'utf8')).checks,report.checks);
  assert(isQualified(loadRegistry(w.project),'codex','toolless-exec','9.1.0',report.sha256!)&&isQualified(loadRegistry(w.project),'codex','native-exec','9.1.0',report.sha256!)&&!isQualified(loadRegistry(w.project),'codex','r0-dynamic-tools','9.1.0',report.sha256!));
  assert(!isQualified(loadRegistry(w.project),'codex','native-exec','9.1.0',report.sha256!,'live'),'a model-free run never makes the native surface live-proven');
  assert(!isQualified(loadRegistry(w.project),'codex','toolless-exec','9.1.0',report.sha256!,'live'),'offline qualification is not live proof');
  assert.deepEqual(w.calls.filter(a=>a.some(x=>/^(login|logout|update|mcp)$/.test(x))),[],'no login, update or configuration command is ever run');
  assert(!fs.existsSync(path.join(w.project,'.cache'))||fs.readdirSync(path.join(w.project,'.cache')).length===0,'scratch is removed');
  assert.equal(report.checks.find(c=>c.id==='model-catalog')!.detail.unroutedModels,1,'new models are counted, not auto-enabled');
}));

test('a newer version number alone qualifies nothing: each failed required check rejects the binary by name',async()=>{
  const rejected=(fake:Fake,check:string,code:string)=>run({version:'99.0.0',...fake},async w=>{
    const report=await qualifyProvider(w.options());
    assert.equal(report.outcome,'rejected');assert.deepEqual(report.surfaces.filter(s=>s.qualified),[]);
    assert.equal(report.checks.find(c=>c.id===check)!.code,code);
    const registry=loadRegistry(w.project).providers.codex!;
    assert.deepEqual(registry.qualified,[]);assert.equal(registry.rejected[0].version,'99.0.0');assert(registry.rejected[0].reason.includes(check+':'+code));
    const d=decideDispatch({provider:'codex',surface:'toolless-exec',registry:loadRegistry(w.project),candidates:[{executable:w.executable,version:'99.0.0',sha256:report.sha256}],update:null,policy:'auto-qualified',now:0,freshnessMs:1});
    assert.deepEqual({action:d.action,reason:d.reason,pending:d.pending},{action:'blocked',reason:'VERSION_REJECTED',pending:null});
  });
  await rejected({execHelp:EXEC_HELP.filter(f=>!f.startsWith('--ignore-user-config'))},'cli-surface','CAPABILITY_MISSING');
  await rejected({execHelp:EXEC_HELP.map(f=>f.replace('--json','--json-lines'))},'cli-surface','CAPABILITY_MISSING');
  await rejected({topHelp:TOP_HELP.replace('sandbox','sandboxed')},'cli-surface','CAPABILITY_MISSING');
  await rejected({catalog:{models:catalog().models.filter(m=>m.slug!=='gpt-6.1-sol')}},'model-catalog','CATALOG_INCOMPATIBLE');
  await rejected({catalog:{models:catalog().models.map(m=>({...m,supported_reasoning_levels:[{effort:'low'}]}))}},'model-catalog','CATALOG_INCOMPATIBLE');
  await rejected({catalog:'not a catalog'},'model-catalog','CATALOG_UNREADABLE');
  // A failed tool-less startup withholds only the tool-less surface: the native surface does not depend on an empty tool list.
  for(const [startup,expected] of [[async()=>{throw new SafeError('CLI_TOOL_ISOLATION_UNSUPPORTED','x');},'CLI_TOOL_ISOLATION_UNSUPPORTED'],[async()=>{throw new Error('raw text must not leak');},'CHECK_ERROR']] as const)
    await run({version:'99.0.0',startup:startup as QualifyOptions['startup']},async w=>{
      const report=await qualifyProvider(w.options());
      assert.equal(report.checks.find(c=>c.id==='toolless-startup')!.code,expected);assert(!JSON.stringify(report).includes('raw text'));
      assert.deepEqual(report.surfaces.filter(s=>s.qualified).map(s=>s.surface),['native-exec']);
      const d=decideDispatch({provider:'codex',surface:'toolless-exec',registry:loadRegistry(w.project),candidates:[{executable:w.executable,version:'99.0.0',sha256:report.sha256}],update:null,policy:'auto-qualified',now:0,freshnessMs:1});
      assert.deepEqual({action:d.action,reason:d.reason},{action:'blocked',reason:'SURFACE_NOT_QUALIFIED'});
    });
});

test('an advisory sandbox failure is reported but does not block the surface that executes no commands',()=>run({sandboxPassed:false},async w=>{
  const report=await qualifyProvider(w.options()),sandbox=report.checks.find(c=>c.id==='sandbox-baseline')!;
  assert.deepEqual({passed:sandbox.passed,code:sandbox.code,probesPassed:sandbox.detail.probesPassed},{passed:false,code:'R0_PROBE_FAILED',probesPassed:0});
  assert.equal(report.outcome,'qualified');assert.deepEqual(loadRegistry(w.project).providers.codex!.qualified[0].surfaces,['toolless-exec','native-exec']);
}));

test('the native surface is withheld when its sandbox or protocol check fails, without affecting the tool-less surface',async()=>{
  for(const [fake,check,codeName] of [[{workspacePassed:false},'workspace-sandbox','SANDBOX_PROBE_FAILED'],[{rehearsalPassed:false},'exec-rehearsal','REHEARSAL_SCENARIO_FAILED'],[{noToolchain:true},'exec-rehearsal','TOOLCHAIN_UNAVAILABLE']] as const)await run(fake,async w=>{
    const report=await qualifyProvider(w.options());
    assert.equal(report.checks.find(c=>c.id===check)!.code,codeName);assert.equal(report.outcome,'qualified');
    assert.deepEqual(loadRegistry(w.project).providers.codex!.qualified[0].surfaces,['toolless-exec']);
    assert.match(report.surfaces.find(s=>s.surface==='native-exec')!.reason!,new RegExp('failed checks: .*'+check));
  });
});

test('a dry run, a missing executable and a binary replaced mid-run record nothing',async()=>{
  await run({},async w=>{
    const dry=await qualifyProvider(w.options(codexQualifier,{record:false}));
    assert.deepEqual({outcome:dry.outcome,updated:dry.registryUpdated,file:dry.reportFile},{outcome:'qualified',updated:false,file:null});
    assert(!fs.existsSync(path.join(w.project,'.state','provider-versions.json'))&&!fs.existsSync(path.join(w.project,'qualification-reports')));
    const missing=await qualifyProvider(w.options(codexQualifier,{executable:path.join(w.project,'absent.exe')}));
    assert.deepEqual({outcome:missing.outcome,code:missing.checks[0].code,updated:missing.registryUpdated},{outcome:'inconclusive',code:'EXECUTABLE_UNAVAILABLE',updated:false});
    assert(!fs.existsSync(path.join(w.project,'.state','provider-versions.json')));
  });
  let swapped=false;const holder:{w?:ReturnType<typeof world>}={};
  await run({onCheck:()=>{if(!swapped){swapped=true;fs.writeFileSync(holder.w!.executable,'self-updated-binary');}}},async w=>{
    holder.w=w;const report=await qualifyProvider(w.options());
    assert.equal(report.outcome,'inconclusive');assert.equal(report.checks.at(-1)!.code,'EXECUTABLE_CHANGED_DURING_QUALIFICATION');
    assert(!fs.existsSync(path.join(w.project,'.state','provider-versions.json')),'checks ran against bytes that no longer exist');
  });
});

test('Claude and Antigravity qualify offline for native-readonly and native-worker-hosttool while native-exec stays Codex-only',async()=>{
  await run({},async w=>{
    const report=await qualifyProvider(w.options(claudeQualifier));
    assert.equal(report.outcome,'qualified');assert.equal(report.cliVersion,'9.1.0');assert(report.checks.every(c=>c.passed));
    assert.deepEqual(report.surfaces.filter(s=>s.qualified).map(s=>s.surface),['native-readonly','native-worker-hosttool']);
    assert.equal(report.surfaces.find(s=>s.surface==='native-exec')!.qualified,false);
    assert.equal(report.registryUpdated,true);
    assert(isQualified(loadRegistry(w.project),'claude','native-readonly','9.1.0',report.sha256!,'offline'));
    assert(isQualified(loadRegistry(w.project),'claude','native-worker-hosttool','9.1.0',report.sha256!,'offline'));
    assert(!isQualified(loadRegistry(w.project),'claude','native-exec','9.1.0',report.sha256!,'offline'));
  });
  await run({},async w=>{
    const report=await qualifyProvider(w.options(antigravityQualifier));
    assert.equal(report.outcome,'qualified');assert.equal(report.cliVersion,'9.1.0');assert(report.checks.every(c=>c.passed));
    assert.deepEqual(report.surfaces.filter(s=>s.qualified).map(s=>s.surface),['native-readonly','native-worker-hosttool']);
    assert.equal(report.surfaces.find(s=>s.surface==='native-exec')!.qualified,false);
    assert.equal(report.registryUpdated,true);
    assert(isQualified(loadRegistry(w.project),'antigravity','native-readonly','9.1.0',report.sha256!,'offline'));
    assert(isQualified(loadRegistry(w.project),'antigravity','native-worker-hosttool','9.1.0',report.sha256!,'offline'));
    assert(!isQualified(loadRegistry(w.project),'antigravity','native-exec','9.1.0',report.sha256!,'offline'));
  });
  for(const q of Object.values(QUALIFIERS))assert.deepEqual(Object.keys(q.surfaces).sort(),[...SURFACES].sort(),'every provider states every surface explicitly');
  assert.deepEqual(Object.values(QUALIFIERS).filter(q=>'requires' in q.surfaces['native-exec']).map(q=>q.provider),['codex'],'only Codex has a demonstrated sandbox and protocol for the native surface');
});

test('registry writes keep revocations, never merge levels and never turn a qualified binary into a rejection',()=>run({},async w=>{
  const record=(surfaces:any,level:any='offline',sha=A)=>recordQualification(w.project,'codex',{version:'1.0.0',sha256:sha,surfaces,level,qualifiedAt:'2026-12-01T00:00:00.000Z',evidence:'e'});
  recordRejection(w.project,'codex',{version:'1.0.0',sha256:A,rejectedAt:'2026-12-01T00:00:00.000Z',reason:'first attempt'});
  record(['toolless-exec']);
  assert.deepEqual(loadRegistry(w.project).providers.codex!.rejected,[],'a later successful qualification clears the rejection of the same bytes');
  record(['toolless-exec']);assert.equal(loadRegistry(w.project).providers.codex!.qualified.length,1,'idempotent');
  assert.throws(()=>record(['native-exec'],'live'),(e:unknown)=>e instanceof SafeError&&e.code==='VERSION_LEVEL_CONFLICT');
  recordRejection(w.project,'codex',{version:'1.0.0',sha256:A,rejectedAt:'2026-12-02T00:00:00.000Z',reason:'later failure'});
  assert.deepEqual(loadRegistry(w.project).providers.codex!.rejected,[]);
  record(['toolless-exec'],'offline',B);
  assert.equal(revokeVersion(w.project,'codex','1.0.0','regression','2026-12-03T00:00:00.000Z'),2,'every recorded binary of that version');
  assert(!isQualified(loadRegistry(w.project),'codex','toolless-exec','1.0.0',A));
  assert.throws(()=>record(['toolless-exec']),(e:unknown)=>e instanceof SafeError&&e.code==='VERSION_REVOKED');
  assert.throws(()=>revokeVersion(w.project,'codex','1.0.0','again','2026-12-04T00:00:00.000Z'),(e:unknown)=>e instanceof SafeError&&e.code==='VERSION_NOT_FOUND');
  assert.throws(()=>record([]),SafeError);
  assert.deepEqual(fs.readdirSync(w.project).filter(f=>f.endsWith('.tmp')),[]);
}));

test('project-local installs are discovered from manifests and the newest qualified one is selected, with fallback',()=>run({},async w=>{
  const install=(dir:string,manifest:unknown,content?:string)=>{const d=path.join(w.project,'.tools','codex',dir);fs.mkdirSync(path.join(d,'bin'),{recursive:true});
    fs.writeFileSync(path.join(d,'install.json'),typeof manifest==='string'?manifest:JSON.stringify(manifest));if(content)fs.writeFileSync(path.join(d,'bin','codex.exe'),content);};
  install('1.0.0',{executable:'bin/codex.exe'},'binary-1.0.0');install('1.2.0',{executable:'bin/codex.exe'},'binary-1.2.0');
  install('escape',{executable:'../1.0.0/bin/codex.exe'});install('absolute',{executable:w.executable});install('script',{executable:'bin/run.cmd'});install('broken','{nope');install('bad name!',{executable:'bin/codex.exe'});
  const found=localInstallations(w.project,'codex');
  assert.deepEqual(found.map(p=>path.relative(w.project,p).replaceAll('\\','/')),['.tools/codex/1.0.0/bin/codex.exe','.tools/codex/1.2.0/bin/codex.exe']);
  assert.deepEqual(localInstallations(w.project,'claude'),[]);
  const runner=async(req:ProcessRequest):Promise<ProcessResult>=>({stdout:'codex-cli '+(req.executable.includes('1.2.0')?'1.2.0':req.executable.includes('1.0.0')?'1.0.0':'1.3.0'),stderr:'',exitCode:0,durationMs:1});
  const resolve=()=>resolveProvider({project:w.project,provider:'codex',surface:'toolless-exec',configured:w.executable,scratch:w.project,policy:'auto-qualified',freshnessMs:86400000,now:0,runner});
  const first=await resolve();
  assert.equal(first.candidates.length,3);assert.deepEqual({action:first.action,reason:first.reason,pending:first.pending},{action:'blocked',reason:'VERSION_UNQUALIFIED',pending:{kind:'qualify-installed',version:'1.3.0'}});
  for(const c of first.candidates.filter(c=>c.version!=='1.3.0'))recordQualification(w.project,'codex',{version:c.version!,sha256:c.sha256!,surfaces:['toolless-exec'],level:'offline',qualifiedAt:'2026-12-01T00:00:00.000Z',evidence:'e'});
  const second=await resolve();
  assert.deepEqual({action:second.action,version:second.version},{action:'start',version:'1.2.0'},'the self-updated global 1.3.0 is not used; the qualified local install is');
  assert(second.executable!.endsWith('.tools/codex/1.2.0/bin/codex.exe'));assert.deepEqual(second.notices,[{code:'unqualified-version-installed',version:'1.3.0'}]);
  revokeVersion(w.project,'codex','1.2.0','regression','2026-12-02T00:00:00.000Z');
  assert.equal((await resolve()).version,'1.0.0','rollback to the previous qualified install');
  fs.writeFileSync(path.join(w.project,'.tools','codex','1.0.0','bin','codex.exe'),'tampered');
  const tampered=await resolve();assert.deepEqual({action:tampered.action,reason:tampered.reason},{action:'blocked',reason:'HASH_MISMATCH'});
}));

test('the tool-less adapter accepts the legacy pin or a registry-qualified binary, and nothing else',async()=>{
  const cwd=()=>{fs.mkdirSync(path.join(PROJECT,'.state','tests'),{recursive:true});return fs.mkdtempSync(path.join(PROJECT,'.state','tests','accept-'));};
  const runner=(version:string)=>async(req:ProcessRequest):Promise<ProcessResult>=>({stdout:req.args[0]==='--version'?'codex-cli '+version:'Logged in using ChatGPT',stderr:'',exitCode:0,durationMs:1});
  const dirs:string[]=[];const fresh=()=>{const d=cwd();dirs.push(d);return d;};
  try{
    const asked:unknown[][]=[];
    const pinned=await inspectNative(defaults,'codex',fresh(),undefined,runner(capabilities.codex.cliVersion),async(...a)=>{asked.push(a);return false;});
    assert.deepEqual({supported:pinned.supported,qualification:pinned.qualification},{supported:true,qualification:'legacy-pin'});assert.equal(asked.length,0);
    const registered=await inspectNative(defaults,'codex',fresh(),undefined,runner('7.7.7'),async(...a)=>{asked.push(a);return true;});
    assert.deepEqual({supported:registered.supported,qualification:registered.qualification,subscription:registered.subscription},{supported:true,qualification:'registry',subscription:true});
    assert.deepEqual(asked,[['codex',defaults.executables.codex,'7.7.7']]);
    const refused=await inspectNative(defaults,'codex',fresh(),undefined,runner('7.7.7'),async()=>false);
    assert.deepEqual({supported:refused.supported,qualification:refused.qualification,subscription:refused.subscription},{supported:false,qualification:null,subscription:false});
    assert.equal(await registryAcceptance('codex',path.join(PROJECT,'no-such-binary.exe'),'7.7.7'),false,'an unreadable binary is a refusal, not an error');
  }finally{for(const d of dirs)fs.rmSync(d,{recursive:true,force:true});}
});

test('the npm release source returns only what the registry document states and fails closed',async()=>{
  const fake=(status:number,body:unknown)=>(async(url:string|URL|Request)=>{assert.equal(String(url),'https://registry.npmjs.org/@openai%2fcodex/latest');return new Response(JSON.stringify(body),{status});}) as typeof fetch;
  const signal=AbortSignal.timeout(1000);
  assert.equal(await npmLatest('@openai/codex',fake(200,{version:'0.169.0'}))(signal),'0.169.0');
  await assert.rejects(npmLatest('@openai/codex',fake(404,{}))(signal));await assert.rejects(npmLatest('@openai/codex',fake(200,{version:7}))(signal));
  assert.throws(()=>npmLatest('../evil'));assert.throws(()=>npmLatest('https://example.com/x'));
});

test('version-management configuration defaults to auto-qualified with a 24 hour freshness interval and is validated',()=>{
  assert.deepEqual(loadConfig(PROJECT).providerVersions,{policy:'auto-qualified',freshnessHours:24});
  fs.mkdirSync(path.join(PROJECT,'.state','tests'),{recursive:true});const dir=fs.mkdtempSync(path.join(PROJECT,'.state','tests','config-'));
  try{
    const write=(providerVersions:unknown)=>fs.writeFileSync(path.join(dir,'tollkeeper.config.json'),JSON.stringify({...JSON.parse(fs.readFileSync(path.join(PROJECT,'tollkeeper.config.example.json'),'utf8')),providerVersions}));
    write({policy:'frozen'});assert.deepEqual(loadConfig(dir).providerVersions,{policy:'frozen',freshnessHours:24});
    for(const bad of [{policy:'always-latest'},{freshnessHours:0},{freshnessHours:'daily'}]){write(bad);assert.throws(()=>loadConfig(dir),(e:unknown)=>e instanceof SafeError&&e.code==='CONFIG_INVALID');}
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
