// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {setActiveLocale} from '../src/i18n/index.ts';
test.before(()=>setActiveLocale('tr'));
test.after(()=>setActiveLocale('en'));
import {assessChanges} from '../src/native/changes.ts';
import {HostRunBroker} from '../src/native/host-run.ts';
import {removeTree} from '../src/native/manifest.ts';
import {projectOutput,runProjectCommand,UE5_DIAGNOSTIC} from '../src/native/project-output.ts';
import {prepareRunProject} from '../src/native/project-preparation.ts';
import {buildRunManifest,cleanRunOutputs,copyRunProject,createRunGrant,parseNativeRunArgs,selectRunVerification} from '../src/native/run-project.ts';
import {workspaceEnvironment,workspaceSettings} from '../src/native/sandbox-profile.ts';
import {detectProjectProfile,engineSourceDirectory,resolveUe5Project,UE5_BUILD_TIMEOUT_MS,ue5BuildCmdArgs,ue5BuildCommand,ue5ReadRoots} from '../src/native/ue5.ts';
import type {Ue5Discovery} from '../src/native/ue5.ts';
import {resolveVerificationCommands,verifyWorkspace} from '../src/native/verification.ts';

function temp(t:Pick<test.TestContext,'after'>):string {
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'ue5 profile '));
  t.after(()=>removeTree(root));
  return root;
}

function put(root:string,name:string,content='fixture'):string {
  const file=path.join(root,name);
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,content);
  return file;
}

function fakeEngine(root:string) {
  fs.mkdirSync(path.join(root,'Engine','Source'),{recursive:true});
  put(root,'Engine/Build/Build.version','{"MajorVersion":5,"MinorVersion":7,"PatchVersion":4}');
  put(root,'Engine/Config/Windows/Windows_SDK.json',JSON.stringify({
    MainVersion:'10.0.22621.0',
    MinimumVisualCppVersion:'14.38.33130',
    PreferredVisualCppVersions:['14.44.35207-14.44.99999'],
    BannedVisualCppVersions:['14.44.0-14.44.35210'],
  }));
  return put(root,'Engine/Build/BatchFiles/Build.bat',[
    '@echo off',
    'if not "%~1"=="RotValleyEditor" exit /b 10',
    'if not "%~2"=="Win64" exit /b 11',
    'if not "%~3"=="Development" exit /b 12',
    'if not "%~nx4"=="RotValley.uproject" exit /b 13',
    'if not exist "%~4" exit /b 16',
    'if not "%~5"=="-WaitMutex" exit /b 14',
    'if not "%~6"=="-NoHotReload" exit /b 15',
    'echo fixture-build-ok',
    'exit /b 0',
  ].join('\r\n')+'\r\n');
}

function fakeSetup(root:string) {
  const copy=path.join(root,'Project Copy'),original=path.join(root,'Original Project');
  put(copy,'RotValley.uproject','{"EngineAssociation":"5.7"}');
  put(copy,'Source/RotValley/Example.cpp');
  const engine=path.join(root,'Launcher Engine'),override=path.join(root,'Override Engine');
  fakeEngine(engine);fakeEngine(override);
  const programData=path.join(root,'Program Data'),vs=path.join(root,'Visual Studio'),sdk=path.join(root,'Windows SDK');
  put(programData,'Epic/UnrealEngineLauncher/LauncherInstalled.dat',JSON.stringify({InstallationList:[{AppName:'UE_5.7',InstallLocation:engine}]}));
  for(const family of ['14.38.33130','14.44.35207','14.45.10001']){
    for(const exe of ['cl.exe','link.exe'])put(vs,'VC/Tools/MSVC/'+family+'/bin/Hostx64/x64/'+exe);
  }
  for(const version of ['10.0.22621.0','10.0.26100.0']){
    for(const file of ['Include/{v}/um/windows.h','Include/{v}/ucrt/corecrt.h','Lib/{v}/um/x64/kernel32.lib','Lib/{v}/ucrt/x64/ucrt.lib','bin/{v}/x64/rc.exe']){
      put(sdk,file.replace('{v}',version));
    }
  }
  const discovery:Ue5Discovery={
    programData,
    registry:(key,value,view)=>value==='KitsRoot10'&&view===32?sdk:undefined,
    vswhere:()=>JSON.stringify([{installationPath:vs,installationVersion:'17.14.37314.3',isComplete:true}]),
    compilerVersion:file=>file.includes('14.44.35207')?'14.44.35227.0':file.includes('14.45.10001')?'14.45.10001.0':'14.38.33145.0',
  };
  return {copy,original,engine,override,discovery,sdk};
}

test('selects UE5 for one root descriptor and allows profile override',t=>{
  const root=temp(t);
  put(root,'package.json');
  put(root,'Source/Child.uproject');
  assert.equal(detectProjectProfile(root),'npm');
  put(root,'First.uproject');
  assert.equal(detectProjectProfile(root),'ue5');
  assert.equal(detectProjectProfile(root,'npm'),'npm');
  put(root,'Second.UPROJECT');
  assert.equal(detectProjectProfile(root),'npm');
  assert.equal(detectProjectProfile(root,'ue5'),'ue5');
  const parsed=parseNativeRunArgs(['run','--project',root,'--profile','ue5','--baseline-only']);
  assert.ok(parsed.kind==='run'&&parsed.profile==='ue5'&&parsed.baselineOnly);
  assert.throws(()=>parseNativeRunArgs(['run','--project',root,'--profile','java','--baseline-only']),/npm veya ue5/);
});

test('copies UE5 sources, target instructions and both plugin types without generated files or assets',t=>{
  const root=temp(t),original=path.join(root,'Original'),copy=path.join(root,'Copy');
  const kept=['AGENTS.md','Game.uproject','Source/Game/Game.cpp','Config/DefaultEngine.ini','Plugins/Code/Code.uplugin',
    'Plugins/Code/Source/Module.cpp','Plugins/Code/Config/DefaultCode.ini','Plugins/Binary/Binary.uplugin','Plugins/Binary/Binaries/Win64/Module.dll'];
  const skipped=['Content/map.umap','Binaries/x.dll','Intermediate/cache','Saved/config','DerivedDataCache/cache','.vs/cache','.git/HEAD',
    'Game.sln','assets/image.png','Design/notes','Docs/manual','Tools/script','Plugins/Code/Binaries/Win64/Old.dll',
    'Plugins/Code/Content/Blueprint.uasset','Plugins/Binary/Intermediate/cache','Plugins/Code/README.md'];
  for(const name of [...kept,...skipped])put(original,name);
  const {files,stats}=copyRunProject(original,copy,'ue5');
  assert.deepEqual([...files].sort(),kept.sort());
  assert.equal(stats.skipped.total,skipped.length);
  assert.ok(stats.skipped.profilePaths?.includes('Plugins/Code/Binaries'));
  assert.ok(stats.skipped.profilePaths?.includes('Content'));
  for(const file of ['Binaries/editor.dll','Intermediate/cache','Saved/UnrealBuildTool/BuildConfiguration.xml',
    'Plugins/Code/Binaries/Win64/Worker.dll','Plugins/Binary/Intermediate/cache'])put(copy,file);
  assert.deepEqual(buildRunManifest(copy,'ue5').files.map(file=>file.path).sort(),kept);
  cleanRunOutputs(copy,'ue5');
  assert.ok(!fs.existsSync(path.join(copy,'Plugins/Code/Binaries')));
  assert.ok(!fs.existsSync(path.join(copy,'Plugins/Binary/Intermediate')));
  assert.ok(fs.existsSync(path.join(copy,'Plugins/Binary/Binaries/Win64/Module.dll')));
  assert.ok(fs.existsSync(path.join(original,'Plugins/Code/Binaries/Win64/Old.dll')));
});

test('resolves explicit engine roots, registry views and launcher records with UE SDK preferences',t=>{
  const {copy,original,engine,override,discovery}=fakeSetup(temp(t));
  const launcher=resolveUe5Project(copy,original,undefined,discovery);
  assert.equal(launcher.engineSource,'launcher');
  assert.equal(launcher.engineRoot,engine);
  assert.equal(launcher.engineVersion,'5.7.4');
  assert.equal(launcher.msvcFamily,'14.44.35207');
  assert.equal(launcher.msvcVersion,'14.44.35227');
  assert.equal(launcher.sdkVersion,'10.0.22621.0');
  const registry={...discovery,registry:(key:string,value:string,view:32|64)=>
    key.endsWith('Unreal Engine\\5.7')&&value==='InstalledDirectory'&&view===32?override:discovery.registry(key,value,view)};
  assert.equal(resolveUe5Project(copy,original,undefined,registry).engineSource,'registry');
  assert.equal(resolveUe5Project(copy,original,[override],registry).engineSource,'config');
  fs.unlinkSync(path.join(override,'Engine/Build/BatchFiles/Build.bat'));
  assert.equal(resolveUe5Project(copy,original,[override],registry).engineRoot,engine);
  assert.throws(()=>resolveUe5Project(copy,original,[],{...discovery,programData:undefined}),/Build.bat bulunamadı/);
  assert.throws(()=>resolveUe5Project(copy,original,[],{...discovery,vswhere:()=> '[]'}),/MSVC x64/);
  assert.throws(()=>resolveUe5Project(copy,original,[],{...discovery,registry:()=>undefined}),/Windows SDK x64/);
});

test('registers an editor build with space-safe arguments and a Source-only grant',{skip:process.platform!=='win32'},t=>{
  const {copy,original,override,discovery}=fakeSetup(temp(t));
  const ue5=resolveUe5Project(copy,original,[override],discovery);
  const verification=selectRunVerification(copy,[],undefined,ue5);
  assert.throws(()=>selectRunVerification(copy,[],'other-command',ue5),/Build.bat/);
  const grant=createRunGrant(copy,'Edit one C++ file',[],verification);
  assert.deepEqual(grant.scope.paths,['Source/**']);
  const baseline=buildRunManifest(copy,'ue5');
  for(const name of ['Source/RotValley/Example.cpp','Config/DefaultEngine.ini','Source/RotValley/RotValley.Build.cs',
    'Source/RotValleyEditor.Target.cs','RotValley.uproject','Plugins/Sample/Sample.uplugin','Content/map.umap','Outside.cpp']){
    put(copy,name,'changed');
  }
  const changes=assessChanges(baseline.files,buildRunManifest(copy,'ue5').files,grant.scope);
  assert.deepEqual(changes.accepted.map(change=>change.path),['Source/RotValley/Example.cpp']);
  assert.equal(changes.rejected.length,7);
  assert.equal(changes.rejected.filter(change=>change.reason==='protected-path').length,6);
  const [command]=resolveVerificationCommands(grant.commands,{node:process.execPath,git:null});
  assert.equal(command.timeoutMs,UE5_BUILD_TIMEOUT_MS);
  const cmdText=ue5BuildCommand(ue5,copy);
  assert.match(cmdText,/^cmd\.exe \/d \/s \/c /);
  assert.ok(cmdText.includes('"'+path.join(copy,'RotValley.uproject')+'" -WaitMutex -NoHotReload'));
  assert.ok(!cmdText.includes('-CompilerVersion')&&!cmdText.includes('-WindowsSDKVersion'));
  assert.ok(!command.argv.some(arg=>arg.includes('-CompilerVersion')||arg.includes('-WindowsSDKVersion')));
  const fakeBuild=spawnSync(command.argv[0],command.argv.slice(1),{cwd:copy,encoding:'utf8',env:{...process.env,UE5_BUILD_TEMP:copy}});
  assert.equal(fakeBuild.status,0,fakeBuild.stderr);
  assert.match(fakeBuild.stdout,/fixture-build-ok/);
});

test('direct cmd.exe Build.bat spawn preserves spaces, dotted versions and captures stderr',{skip:process.platform!=='win32'},async t=>{
  const root=temp(t),{copy,original,override,discovery}=fakeSetup(root);
  const ue5=resolveUe5Project(copy,original,[override],discovery);
  put(override,'Engine/Build/BatchFiles/Build.bat',[
    '@echo off',
    'echo ARGS=%*',
    'echo stdout-line',
    'echo Unhandled exception. System.InvalidOperationException: boom at C:\\Users\\Secret\\app.cs:line 9 1>&2',
    'exit /b 1',
  ].join('\r\n')+'\r\n');
  const cachePath=path.join(root,'Run Temp v1.2.3','XmlConfigCache.bin');
  const args=ue5BuildCmdArgs(ue5,copy,['-NoEngineChanges','-XmlConfigCache='+cachePath,'-ExampleVersion=14.44.35207']);
  const comspec=process.env.COMSPEC??path.join(process.env.SystemRoot??'C:\\Windows','System32','cmd.exe');
  const result=await runProjectCommand({executable:comspec,args,cwd:engineSourceDirectory(ue5),
    env:{SystemRoot:process.env.SystemRoot??'C:\\Windows',WINDIR:process.env.WINDIR??'C:\\Windows',COMSPEC:comspec,PATH:path.join(process.env.SystemRoot??'C:\\Windows','System32')},
    signal:AbortSignal.timeout(10_000),timeoutMs:10_000,windowsVerbatimArguments:true},UE5_DIAGNOSTIC);
  assert.equal(result.exitCode,1);
  assert.ok(result.outputTail.includes('Project Copy\\RotValley.uproject"'),result.outputTail);
  assert.ok(result.outputTail.includes('"-XmlConfigCache=')&&result.outputTail.includes('Run Temp v1.2.3\\XmlConfigCache.bin"'),result.outputTail);
  assert.ok(result.outputTail.includes('-ExampleVersion=14.44.35207'),result.outputTail);
  assert.ok(!result.outputTail.includes('-ExampleVersion=14 .44.35207'),result.outputTail);
  assert.ok(result.outputTail.includes('stdout-line'),result.outputTail);
  assert.ok(result.outputTail.includes('System.InvalidOperationException: boom'),result.outputTail);
});

test('runs one baseline without installation and confines UE5 outputs and sandbox roots',{skip:process.platform!=='win32'},async t=>{
  const root=temp(t),{copy,original,override,discovery}=fakeSetup(root);
  const ue5=resolveUe5Project(copy,original,[override],discovery),scratch=path.join(root,'Run Temp');
  const sandbox={workspace:copy,scratch,readRoots:ue5ReadRoots(ue5),ue5:true};
  const grant=createRunGrant(copy,'Build the baseline',[],selectRunVerification(copy,[],undefined,ue5));
  const settings=workspaceSettings(sandbox).join('\n'),env=workspaceEnvironment(sandbox,[]);
  for(const dir of sandbox.readRoots)assert.ok(settings.includes('"'+dir.replaceAll('\\','/')+'" = "read"'));
  assert.match(settings,/network.enabled=false/);
  assert.ok(!settings.includes(original.replaceAll('\\','/')));
  assert.equal(env.DOTNET_CLI_HOME,path.join(scratch,'home'));
  assert.equal(env.UE5_BUILD_TEMP,path.join(scratch,'temp'));
  const broker=new HostRunBroker({codexExecutable:'unused',profile:'workspace',sandbox,pathDirectories:[],signal:AbortSignal.timeout(5000),
    executor:async request=>{
      assert.equal(request.timeoutMs,UE5_BUILD_TIMEOUT_MS);
      assert.ok(request.args.includes('permissions.native-workspace.network.enabled=false'));
      assert.ok(request.args.some(arg=>arg.includes(ue5.engineRoot.replaceAll('\\','/')+'" = "read"')));
      assert.equal(request.env.UE5_BUILD_TEMP,env.UE5_BUILD_TEMP);
      return {exitCode:0,output:'fixture build',durationMs:1,failure:null};
    }});
  assert.equal((await broker.execute({command:'Write-Output "fixture build"',timeoutSec:2700})).exitCode,0);
  const initial=buildRunManifest(copy,'ue5');
  let builds=0;
  const preparation=await prepareRunProject(copy,initial,null,false,{
    install:()=>{throw new Error('UE5 must skip package installation');},
    verify:baseline=>verifyWorkspace({workspace:copy,baseline,sandbox,executable:'unused',pathDirectories:[],realProject:true,baselineOnly:true,
      spec:{scope:grant.scope,commands:resolveVerificationCommands(grant.commands,{node:process.execPath,git:null})},
      signal:AbortSignal.timeout(5000),run:async()=>{
        builds++;
        put(copy,'Intermediate/generated');
        put(copy,'Binaries/Win64/Test.dll');
        put(copy,'Saved/UnrealBuildTool/BuildConfiguration.xml');
        return {exitCode:0,failure:null,durationMs:1};
      }}),
  });
  assert.equal(builds,1);
  assert.equal(preparation.dependency,null);
  assert.equal(preparation.baseline?.passed,true);
  assert.equal(preparation.blocked,null);
  assert.ok(!fs.existsSync(path.join(copy,'Binaries')));
  assert.deepEqual(buildRunManifest(copy,'ue5').files,initial.files);
});

test('UE output tail retains early UHT, MSVC and linker failures after later build output',()=>{
  const output=projectOutput([], '', UE5_DIAGNOSTIC);
  output.accept('stdout',Buffer.from('Header.h(10): Error: Missing GENERATED_BODY\n'));
  output.accept('stderr',Buffer.from('Example.cpp(1): error C2065: undeclared\nLINK : fatal error LNK1120: unresolved\n'));
  output.accept('stdout',Buffer.from('Progress: '+'.'.repeat(300)+'\n'.repeat(1)));
  output.accept('stdout',Buffer.from(('Compile '+'.'.repeat(300)+'\n').repeat(150)+'Build failed\n'));
  const tail=output.finish();
  for(const diagnostic of ['Error: Missing GENERATED_BODY','error C2065','error LNK1120','Build failed'])assert.ok(tail.includes(diagnostic));
  assert.ok(Buffer.byteLength(tail)<=16*1024);
  assert.ok(tail.split('\n').length<=80);
});
