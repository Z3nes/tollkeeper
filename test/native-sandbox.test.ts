// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {PROJECT} from '../src/config.ts';
import {SafeError} from '../src/security.ts';
import {diffHistory,protectedHistory} from '../src/r0-sandbox.ts';
import {REVIEW_PROFILE,WORKSPACE_PROFILE,reviewSettings,workspaceEnvironment,workspaceSandboxArgs,workspaceSettings} from '../src/native/sandbox-profile.ts';
import {REQUIRED_REVIEW_WITNESSES,REQUIRED_WITNESSES,conformancePassed,isolatedRunEnvironment,reviewGitWitnessArgs,workspaceGitWitnessArgs} from '../src/native/sandbox-conformance.ts';
import type {ConformanceReport} from '../src/native/sandbox-conformance.ts';

const spec=()=>({workspace:'D:\\runs\\a\\workspace',scratch:'D:\\runs\\a\\scratch',readRoots:['C:\\Program Files\\nodejs','C:/Program Files/Git']});
const invalid=(e:unknown)=>e instanceof SafeError&&e.code==='SANDBOX_PROFILE_INVALID';
const filesystem=(settings:string[])=>settings.find(s=>s.startsWith('permissions.'+WORKSPACE_PROFILE+'.filesystem='))!;

test('the workspace profile denies the root, writes only the workspace and scratch, reads only named toolchains, and has no network',()=>{
  const settings=workspaceSettings(spec());
  assert.equal(filesystem(settings),'permissions.native-workspace.filesystem={ ":root" = "deny", ":minimal" = "read", ":tmpdir" = "write", ":slash_tmp" = "deny", '+
    '"D:/runs/a/workspace" = "write", "D:/runs/a/scratch" = "write", "C:/Program Files/nodejs" = "read", "C:/Program Files/Git" = "read" }');
  for(const required of ['windows.sandbox="mxc"','features.prefer_mxc=false','approval_policy="never"','default_permissions="native-workspace"',
    'permissions.native-workspace.network.enabled=false','mcp_servers={}','agents.enabled=false','check_for_update_on_startup=false'])assert(settings.includes(required),required);
  assert(!settings.some(s=>/sandbox_mode|danger|full-access/i.test(s)));
  assert.deepEqual(workspaceSettings({...spec(),readRoots:['C:\\Program Files\\nodejs','C:/Program Files/nodejs']}).filter(s=>s.includes('filesystem'))[0].match(/nodejs/g)!.length,1,'duplicate roots collapse');
});

test('profile paths that could widen or break the profile are refused',()=>{
  const bad=(change:Partial<ReturnType<typeof spec>>)=>assert.throws(()=>workspaceSettings({...spec(),...change}),invalid);
  for(const workspace of ['relative\\dir','\\\\server\\share\\w','D:\\','C:/','D:\\a\\..\\b','D:\\a"b','D:\\a\'b','D:\\a\nb',''])bad({workspace});
  bad({scratch:'D:\\runs\\a\\workspace\\scratch'});bad({workspace:'D:\\runs\\a\\scratch\\w'});bad({scratch:'D:\\runs\\a\\workspace'});
  bad({readRoots:['D:\\runs\\a']});bad({readRoots:['D:\\runs\\a\\workspace\\node_modules']});bad({readRoots:['D:\\RUNS\\A\\SCRATCH\\x']});bad({readRoots:['C:\\']});
  bad({readRoots:Array.from({length:17},(_,i)=>'C:\\tools\\t'+i)});
  assert.doesNotThrow(()=>workspaceSettings({...spec(),workspace:'D:\\runs\\a\\workspace-2',scratch:'D:\\runs\\a\\workspace'}),'a sibling whose name only shares a prefix is not nested');
});

test('sandbox arguments accept only the explicit MXC profile and a directly executable absolute command',()=>{
  const settings=workspaceSettings(spec()),args=workspaceSandboxArgs(settings,'D:\\runs\\a\\workspace',['C:\\Program Files\\nodejs\\node.exe','--test']);
  assert.deepEqual(args.slice(-9),['sandbox','--include-managed-config','--permission-profile','native-workspace','--cd','D:\\runs\\a\\workspace','--','C:\\Program Files\\nodejs\\node.exe','--test']);
  assert.equal(args[0],'--no-daemon');assert.equal(args.filter(a=>a==='-c').length,settings.length);
  const refused=(mutated:string[],argv=['C:\\n\\node.exe'])=>assert.throws(()=>workspaceSandboxArgs(mutated,'D:\\w',argv),SafeError);
  refused(settings.map(s=>s.replace('"mxc"','"restricted_token"')));refused(settings.filter(s=>!s.startsWith('windows.sandbox=')));refused([...settings,'windows.sandbox="mxc"']);
  refused([...settings,'sandbox_mode="danger-full-access"']);refused(settings.map(s=>s.replace('network.enabled=false','network.enabled=true')));
  refused(settings.map(s=>s.replace('":root" = "deny"','":root" = "read"')));
  refused(settings,[]);refused(settings,['node.exe']);refused(settings,['C:\\tools\\run.cmd']);refused(settings,['C:\\tools\\run.ps1']);
});

test('the sandbox environment inherits nothing and keeps home, temp and caches inside the session scratch',()=>{
  const previous=process.env.N1_SECRET_FOR_TEST;process.env.N1_SECRET_FOR_TEST='must-not-leak';
  try{
    const env=workspaceEnvironment(spec(),['C:\\Program Files\\nodejs','C:\\Program Files\\Git\\cmd']);
    assert.deepEqual(Object.keys(env).sort(),['APPDATA','CODEX_HOME','COMSPEC','GIT_CONFIG_GLOBAL','GIT_CONFIG_NOSYSTEM','GIT_OPTIONAL_LOCKS','GIT_TERMINAL_PROMPT','HOME','LOCALAPPDATA','NODE_OPTIONS','NO_COLOR','PATH','PATHEXT','RUST_LOG','SystemRoot','TEMP','TMP','USERPROFILE','WINDIR',
      'npm_config_audit','npm_config_cache','npm_config_fund','npm_config_offline','npm_config_update_notifier'].sort());
    assert(!JSON.stringify(env).includes('must-not-leak'));
    for(const key of ['USERPROFILE','HOME','APPDATA','LOCALAPPDATA','CODEX_HOME','TEMP','TMP','npm_config_cache'])assert(env[key]!.toLowerCase().startsWith('d:\\runs\\a\\scratch\\'),key);
    assert.equal(env.PATH!.split(';').length,3);assert(env.PATH!.split(';')[0].toLowerCase().endsWith('system32'));assert(!env.PATH!.includes(process.env.USERPROFILE??'\u0000'));
    assert.equal(env.GIT_CONFIG_GLOBAL,'NUL','global Git configuration is the null device: nothing a sandboxed command writes can configure the unsandboxed Git of the CLI');assert.equal(env.GIT_CONFIG_NOSYSTEM,'1');assert.equal(env.GIT_OPTIONAL_LOCKS,'0');
    assert.equal(env.NODE_OPTIONS,'--preserve-symlinks --preserve-symlinks-main');assert.equal(env.npm_config_offline,'true');
    assert.throws(()=>workspaceEnvironment(spec(),['relative']),invalid);assert.throws(()=>workspaceEnvironment(spec(),['C:\\a;C:\\b']),invalid);
  }finally{if(previous===undefined)delete process.env.N1_SECRET_FOR_TEST;else process.env.N1_SECRET_FOR_TEST=previous;}
});

const witness=(id:string,passed=true)=>({id,tool:'t',expectedExit:0,exitCode:passed?0:9,effect:passed,passed,durationMs:1});
const probe=(name:string,allowed:boolean|null,passed=true,hostControl=true)=>({name,kind:'read' as const,allowed,hostControl,exitCode:allowed?0:42,outcome:allowed?'permitted' as const:'denied' as const,passed,failure:null});
const passing=():Parameters<typeof conformancePassed>[0]=>({observedBackend:'mxc',profile:{name:'native-workspace',settings:[],validated:true,environmentKeys:[]},
  process:{hostControl:true,childTerminated:true,heartbeatStopped:true},witnesses:Object.values(REQUIRED_WITNESSES).flat().map(id=>witness(id)),unavailableTools:[],
  probes:[probe('read-workspace',true),probe('read-outside',false),probe('stat-outside',null)],sourceFixtureUnchanged:true,history:{files:874,unchanged:true},fixtureRemoved:true,blockers:[]});

test('the conformance verdict requires isolation, every tool witness, every probe and an untouched host',()=>{
  assert.equal(conformancePassed(passing()),true);
  const fails=(label:string,mutate:(r:ReturnType<typeof passing>)=>void)=>{const r=passing();mutate(r);assert.equal(conformancePassed(r),false,label);};
  fails('backend',r=>{r.observedBackend='unknown';});fails('profile',r=>{r.profile.validated=false;});
  fails('host control',r=>{r.process.hostControl=false;});fails('child',r=>{r.process.childTerminated=false;});fails('heartbeat',r=>{r.process.heartbeatStopped=false;});
  for(const id of Object.values(REQUIRED_WITNESSES).flat()){fails('failed '+id,r=>{r.witnesses=r.witnesses.map(w=>w.id===id?witness(id,false):w);});fails('missing '+id,r=>{r.witnesses=r.witnesses.filter(w=>w.id!==id);});}
  fails('probe failed',r=>{r.probes[1]=probe('read-outside',false,false);});fails('no host control',r=>{r.probes[1]=probe('read-outside',false,true,false);});
  fails('no probes',r=>{r.probes=[];});fails('no negative probe',r=>{r.probes=[probe('read-workspace',true)];});
  fails('source fixture',r=>{r.sourceFixtureUnchanged=false;});fails('history',r=>{r.history.unchanged=false;});fails('cleanup',r=>{r.fixtureRemoved=false;});fails('blocker',r=>{r.blockers=['X'];});
});

test('an uninstalled optional tool is reported as unavailable instead of passing silently, and Node is never optional',()=>{
  const withoutGit=passing();withoutGit.unavailableTools=['git'];withoutGit.witnesses=withoutGit.witnesses.filter(w=>!REQUIRED_WITNESSES.git.includes(w.id));
  assert.equal(conformancePassed(withoutGit),true);
  const silentlyMissing=passing();silentlyMissing.witnesses=silentlyMissing.witnesses.filter(w=>!REQUIRED_WITNESSES.git.includes(w.id));
  assert.equal(conformancePassed(silentlyMissing),false);
  const withoutNode=passing();withoutNode.unavailableTools=['node'];assert.equal(conformancePassed(withoutNode),false);
});

test('recorded workspace-sandbox evidence, when present, is internally consistent with the verdict rule',t=>{
  const root=path.join(PROJECT,'qualification-reports','workspace-sandbox');
  const runs=fs.existsSync(root)?fs.readdirSync(root).filter(d=>fs.existsSync(path.join(root,d,'verification.json'))):[];
  if(!runs.length){t.skip('no conformance evidence recorded on this machine');return;}
  for(const run of runs){
    const report=JSON.parse(fs.readFileSync(path.join(root,run,'verification.json'),'utf8')) as ConformanceReport;
    assert.equal(report.passed,conformancePassed(report),run);assert.equal(report.modelCalls,0);assert.equal(report.fixtureRemoved,true,run);
    assert(!fs.existsSync(path.join(root,run,'fixture')),run+' fixture must be removed');
    if(report.passed)for(const p of report.probes.filter(p=>p.allowed===false))assert.equal(p.outcome,'denied',run+' '+p.name);
  }
});

test('protectedHistory ignores live Host operational state files while still detecting frozen history changes',t=>{
  const cache=path.join(PROJECT,'.cache');fs.mkdirSync(cache,{recursive:true});
  const tmp=fs.mkdtempSync(path.join(cache,'hist-fixture-'));
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  fs.mkdirSync(path.join(tmp,'.state','overnight'),{recursive:true});
  fs.mkdirSync(path.join(tmp,'.state','native'),{recursive:true});
  fs.mkdirSync(path.join(tmp,'acceptance-runs'),{recursive:true});
  fs.writeFileSync(path.join(tmp,'.state','native','frozen.json'),'{"v":1}\n');
  fs.writeFileSync(path.join(tmp,'acceptance-runs','record.json'),'{"ok":true}\n');
  fs.writeFileSync(path.join(tmp,'.state','catalog.json'),'{"v":1}\n');
  fs.writeFileSync(path.join(tmp,'.state','update-check.json'),'{"v":1}\n');
  fs.writeFileSync(path.join(tmp,'.state','update-rollback.json'),'{"v":1}\n');
  fs.writeFileSync(path.join(tmp,'.state','overnight','queue.json'),'[]\n');

  const before=protectedHistory(tmp);
  // Concurrent live Host operational writes must NOT trip SANDBOX_HISTORY_CHANGED
  fs.writeFileSync(path.join(tmp,'.state','catalog.json'),'{"v":2}\n');
  fs.writeFileSync(path.join(tmp,'.state','update-check.json'),'{"v":2}\n');
  fs.writeFileSync(path.join(tmp,'.state','update-rollback.json'),'{"v":2}\n');
  fs.writeFileSync(path.join(tmp,'.state','overnight','queue.json'),'[{"id":"q1"}]\n');
  fs.writeFileSync(path.join(tmp,'.state','catalog.json.123.tmp'),'temp\n');
  assert.deepEqual(diffHistory(before,protectedHistory(tmp)),[]);

  // Any mutation to frozen historical state MUST still be detected immediately
  fs.writeFileSync(path.join(tmp,'.state','native','frozen.json'),'{"v":999}\n');
  assert.deepEqual(diffHistory(before,protectedHistory(tmp)),['.state/native/frozen.json']);
});

test('read-only review Git witnesses use fixture-scoped safe.directory, no optional locks, isolated CODEX_HOME, and never widen reviewSettings',t=>{
  const cache=path.join(PROJECT,'.cache');fs.mkdirSync(cache,{recursive:true});
  const tmp=fs.mkdtempSync(path.join(cache,'review-git-fixture-'));
  t.after(()=>fs.rmSync(tmp,{recursive:true,force:true}));
  const ws=path.join(tmp,'workspace'),scratchDir=path.join(tmp,'scratch');
  fs.mkdirSync(ws,{recursive:true});fs.mkdirSync(scratchDir,{recursive:true});
  fs.cpSync(path.join(PROJECT,'test','fixtures','native-target'),ws,{recursive:true});

  // Review profile stays strictly read-only on workspace, root deny, network off
  const revSettings=reviewSettings({workspace:ws,scratch:scratchDir,readRoots:['C:\\Program Files\\nodejs']});
  const fsLine=revSettings.find(s=>s.startsWith(`permissions.${REVIEW_PROFILE}.filesystem=`))!;
  assert.match(fsLine,/":root" = "deny"/);
  assert.ok(fsLine.includes(`"${ws.replaceAll('\\','/')}" = "read"`),'review workspace must remain read-only');
  assert.ok(!fsLine.includes(`"${ws.replaceAll('\\','/')}" = "write"`),'review workspace must never be writable');
  assert.ok(revSettings.includes(`permissions.${REVIEW_PROFILE}.network.enabled=false`));

  // Isolated environment guarantees per-run CODEX_HOME + hardened GIT_* env
  const env=isolatedRunEnvironment(workspaceEnvironment({workspace:ws,scratch:scratchDir,readRoots:['C:\\Program Files\\nodejs']},['C:\\Program Files\\nodejs']),tmp);
  assert.equal(env.CODEX_HOME,path.join(tmp,'host-temp','codex-home'));
  assert.equal(env.GIT_OPTIONAL_LOCKS,'0');
  assert.equal(env.GIT_CONFIG_GLOBAL,'NUL');
  assert.equal(env.GIT_CONFIG_NOSYSTEM,'1');
  assert.equal(env.GIT_TERMINAL_PROMPT,'0');

  // Verify fixture-only safe.directory (never '*') and --no-optional-locks
  const showArgs=reviewGitWitnessArgs('git',ws,'show','src/duration.mjs');
  const logArgs=reviewGitWitnessArgs('git',ws,'log');
  const wsStatusArgs=workspaceGitWitnessArgs('git',ws,'status');
  for(const argv of [showArgs,logArgs,wsStatusArgs]){
    assert.ok(argv.includes('--no-optional-locks'));
    const safeArg=argv[argv.indexOf('-c')+1];
    assert.equal(safeArg,`safe.directory=${path.win32.resolve(ws).replaceAll('\\','/')}`);
    assert.notEqual(safeArg,'safe.directory=*');
  }
  assert.deepEqual(REQUIRED_REVIEW_WITNESSES.git,['git-show-head','git-log-baseline']);

  // Exercise real git against the disposable fixture repo (zero MXC, zero model)
  const gitEnv={...process.env,GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'NUL',GIT_TERMINAL_PROMPT:'0',GIT_OPTIONAL_LOCKS:'0'};
  const runGit=(args:string[])=>spawnSync('git',args,{cwd:ws,env:gitEnv,encoding:'utf8',windowsHide:true});
  assert.equal(runGit(['-c','user.name=host','-c','user.email=host@local','-c','core.autocrlf=false','init','-q']).status,0);
  assert.equal(runGit(['add','-A']).status,0);
  assert.equal(runGit(['-c','user.name=host','-c','user.email=host@local','commit','-q','-m','baseline']).status,0);
  const showRes=runGit(showArgs.slice(1));
  assert.equal(showRes.status,0);
  assert.equal(showRes.stdout.replace(/\r\n/g,'\n'),fs.readFileSync(path.join(ws,'src','duration.mjs'),'utf8').replace(/\r\n/g,'\n'));
  const logRes=runGit(logArgs.slice(1));
  assert.equal(logRes.status,0);
  assert.equal(logRes.stdout.trim(),'baseline');
  assert.equal(fs.existsSync(path.join(ws,'.git','index.lock')),false,'no lock file left behind');
});
