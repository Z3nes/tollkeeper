// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {setActiveLocale} from '../src/i18n/index.ts';
test.before(()=>setActiveLocale('tr'));
test.after(()=>setActiveLocale('en'));
import {defaults} from '../src/config.ts';
import {buildAntigravitySettings} from '../src/native/antigravity-session.ts';
import {allowedToolsForRole} from '../src/native/claude-session.ts';
import {removeTree} from '../src/native/manifest.ts';
import {projectOutput,UE5_DIAGNOSTIC} from '../src/native/project-output.ts';
import {parseDirectoryProbe} from '../src/native/ue5-mxc.ts';
import {isUe5DirectoryDenial,scanUe5Source,ue5SanitizeOutputLine} from '../src/native/ue5-host-policy.ts';
import {buildRunManifest,parseNativeRunArgs} from '../src/native/run-project.ts';
import {ue5HostBuildArgs,ue5HostBuildEnvironment} from '../src/native/ue5-host-build.ts';
import {decodeExitCode,extractExceptionLines,formatUe5DiagnoseSummary,runUe5DiagnoseVariants} from '../src/native/ue5-diagnose.ts';
import {verifyWorkspace} from '../src/native/verification.ts';
import type {Ue5Project} from '../src/native/ue5.ts';

const engineRoot='D:\\EpicLibrary\\UE_5.7';
const denial="UnauthorizedAccessException: Access to the path '"+engineRoot+"\\Engine\\Source' is denied.\n"+
  'at System.Environment.set_CurrentDirectoryCore(String value)\nat UnrealBuildTool.UnrealBuildTool.Main(String[] args)';

test('directory probe parses individual Windows access results in order',()=>{
  assert.deepEqual(parseDirectoryProbe('DIR 0 0 0 0 0 5 5\r\nDIR 1 0 0 0 0 0 0\r\n',['read','write']),[
    {directory:'read',list:0,traverse:0,synchronize:0,combined:0,changeDirectory:5,trailingSlash:5},
    {directory:'write',list:0,traverse:0,synchronize:0,combined:0,changeDirectory:0,trailingSlash:0},
  ]);
  assert.throws(()=>parseDirectoryProbe('DIR 1 0 0 0 0 5 5',['read']));
  assert.equal(isUe5DirectoryDenial(denial,engineRoot),true);
  assert.equal(isUe5DirectoryDenial(denial.replace('Engine\\Source','Engine\\Plugins'),engineRoot),false);
  assert.equal(isUe5DirectoryDenial(denial.split('\n')[0],engineRoot),false);
});

test('Host mode is opt-in and removes provider host_run',()=>{
  assert.equal(defaults.ue5?.hostBuild,false);
  const args=['run','--project','C:\\Project With Spaces','--baseline-only'];
  const normal=parseNativeRunArgs(args),host=parseNativeRunArgs([...args,'--ue5-host-build']);
  assert.ok(normal.kind==='run'&&normal.ue5HostBuild===undefined);
  assert.ok(host.kind==='run'&&host.ue5HostBuild===true);
  assert.ok(allowedToolsForRole('workspace',false,true).every(tool=>!tool.includes('host_run')));
  assert.match(JSON.stringify(buildAntigravitySettings('workspace',true)),/mcp\(\*\)/);
});

test('Host include checks reject external and dynamic operands and permit ordinary UE includes',()=>{
  const source='D:\\Copy With Spaces\\Source',file=source+'\\Game\\Actor.cpp',allowed=[engineRoot+'\\Engine\\Source'];
  const scan=(line:string)=>scanUe5Source(line,file,source,allowed);
  for(const input of [
    '#include "C:\\private\\Secret.h"',
    '#include "C:Secret.h"',
    '#include <\\\\server\\share\\Secret.h>',
    '#include "/outside/Secret.h"',
    '#include "../../Config/Secret.h"',
    '#\\\ninclude /* comment */ <..\\..\\outside.h>',
    '%:include <C:/outside/header.h>',
    '#import "C:/outside/type.tlb"',
    '#pragma include_alias("Ok.h", "../../Outside.h")',
    '#include HEADER_MACRO',
    '#pragma comment(linker, "/PDB:C:/outside/p.pdb")',
    '#include "CON"',
  ])assert.notEqual(scan(input),null,input);
  for(const input of ['#include "CoreMinimal.h"','#include <Windows/AllowWindowsPlatformTypes.h>','#include "../Common/Public.h"',
    '#pragma include_alias(<Old.h>, <New.h>)','/* #include "C:/private/a.h" */',
    '// #include "C:/private/a.h"'])assert.equal(scan(input),null,input);
});

test('Host diagnostics replace external paths with <dış-yol> and never drop exception lines',()=>{
  const sanitize=ue5SanitizeOutputLine(['D:\\Copy With Spaces',engineRoot,'C:\\Program Files\\SDK']);
  for(const line of ['D:\\Copy With Spaces\\Source\\Foo.cpp(2): error C1000',
    'fatal error in D:\\EpicLibrary\\UE_5.7\\Engine\\Source\\Some.h',
    'C:\\Program Files\\SDK\\Include\\Win.h(10): error C1111','Build failed',
    'cmd.exe /d /s /c build'])assert.equal(sanitize(line),line,line);
  assert.equal(sanitize('D:\\Copy With Spaces\\A.cpp: read C:\\Users\\User\\private.txt'),
    'D:\\Copy With Spaces\\A.cpp: read <dış-yol>');
  assert.equal(sanitize('D:\\Copy With Spaces evil\\secret.txt'),'<dış-yol>');
  assert.equal(sanitize('C:\\Program Files\\SDK2\\private.txt'),'<dış-yol>');
  assert.equal(sanitize('error at \\\\fileserver\\share\\outside.txt'),'error at <dış-yol>');
  assert.equal(sanitize('error at /outside/A.cpp'),'error at <dış-yol>');
  assert.equal(sanitize('error at \\users\\A.cpp'),'error at <dış-yol>');
  assert.equal(sanitize('D:\\Copy With Spaces\\Source\\..\\..\\private.txt'),'<dış-yol>');
  assert.equal(sanitize('error at C:secret.txt'),'error at <dış-yol>');
  const capture=projectOutput([], '', UE5_DIAGNOSTIC, sanitize);
  capture.accept('stderr',Buffer.from(
    "Unhandled exception. System.IO.FileNotFoundException: Could not load 'C:\\Projects\\MyGame\\secret.dll'.\n"+
    '   at StartupHook.Initialize() in C:\\Projects\\tollkeeper\\scripts\\ue5-build-state.cs:line 17\n'));
  const tail=capture.finish();
  assert.match(tail,/Unhandled exception\. System\.IO\.FileNotFoundException: Could not load '<dış-yol>'\./);
  assert.match(tail,/at StartupHook\.Initialize\(\) in <dış-yol>:line 17/);
  assert.ok(!tail.includes('MyGame')&&!tail.includes('tollkeeper'));
});

test('verification only retries the fixed UE build after the matching MXC failure',{skip:process.platform!=='win32'},async t=>{
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'ue5 host policy '));
  t.after(()=>removeTree(root));
  const workspace=path.join(root,'workspace'),scratch=path.join(root,'scratch');
  fs.mkdirSync(path.join(workspace,'Source'),{recursive:true});fs.mkdirSync(scratch);
  const cpp=path.join(workspace,'Source','Fixture.cpp'),rules=path.join(workspace,'Source','Fixture.Build.cs');
  fs.writeFileSync(cpp,'void before();');
  fs.writeFileSync(rules,'trusted rules');
  const baseline=buildRunManifest(workspace,'ue5');
  const project={engineRoot,msvcRoot:'C:\\MSVC\\14.44',sdkRoot:'C:\\SDK',sdkVersion:'10.0.22621.0'} as Ue5Project;
  let attempts=0,audited=0,engineError=true;
  const opts:Parameters<typeof verifyWorkspace>[0]={
    workspace,baseline,realProject:true,executable:'unused',pathDirectories:[],sandbox:{ue5:true,workspace,scratch,readRoots:[]},
    signal:AbortSignal.timeout(10000),
    spec:{scope:{paths:['**'],deletePaths:['**'],maxFiles:20,maxTotalBytes:100000},
      commands:[{id:'ue5-build',argv:[process.execPath],expectExit:0,timeoutMs:2700000}]},
    run:async()=>({exitCode:6,failure:'UE5_SANDBOX_BUILD_FAILED',durationMs:2,outputTail:engineError?denial:'Sandbox transport failed'}),
    ue5Host:{project,baseline,node:process.execPath,onStart:()=>{audited++;},run:async request=>{
      assert.equal(request.workspace,workspace);assert.equal(request.project,project);
      attempts++;
      return {exitCode:0,durationMs:4,failure:null,outputTail:'Build complete\nC:\\outside\\secret.txt'};
    }},
  };
  fs.writeFileSync(cpp,'#include "CoreMinimal.h"');
  assert.equal((await verifyWorkspace({...opts,ue5Host:undefined})).commands[0].mode,'sandbox');
  engineError=false;
  assert.equal((await verifyWorkspace(opts)).passed,false);
  engineError=true;
  fs.writeFileSync(rules,'modified rules');
  assert.ok((await verifyWorkspace(opts)).protectedFilesTouched.includes('Source/Fixture.Build.cs'));
  fs.writeFileSync(rules,'trusted rules');
  fs.writeFileSync(cpp,'#include "../secret.h"');
  assert.ok((await verifyWorkspace(opts)).reasons.includes('UE5_HOST_SOURCE_DENIED'));
  assert.equal(attempts,0);
  fs.writeFileSync(cpp,'#include "CoreMinimal.h"');
  const result=await verifyWorkspace(opts);
  assert.equal(result.passed,true);
  assert.equal(result.commands[0].mode,'host-build');
  assert.equal(result.commands[0].outputTail,'Build complete\n<dış-yol>');
  assert.equal(attempts,1);assert.equal(audited,1);
});

test('ue5HostBuildEnvironment keeps safe Windows vars, strips secrets and redirects temp/state',()=>{
  const env=ue5HostBuildEnvironment({
    SystemRoot:'C:\\Windows',
    ProgramFiles:'C:\\Program Files',
    'ProgramFiles(x86)':'C:\\Program Files (x86)',
    ProgramData:'C:\\ProgramData',
    PROCESSOR_ARCHITECTURE:'AMD64',
    OPENAI_API_KEY:'sk-secret',
    ANTHROPIC_API_KEY:'ant-secret',
    GITHUB_TOKEN:'ghp-secret',
    HTTP_PROXY:'http://user:pass@proxy',
    CUSTOM_SECRET:'top-secret',
  },'D:\\run\\project','D:\\run\\scratch');
  assert.equal(env.ProgramFiles,'C:\\Program Files');
  assert.equal(env['ProgramFiles(x86)'],'C:\\Program Files (x86)');
  assert.equal(env.ProgramData,'C:\\ProgramData');
  assert.equal(env.PROCESSOR_ARCHITECTURE,'AMD64');
  assert.equal(env.TEMP,'D:\\run\\scratch\\temp');
  assert.equal(env.LOCALAPPDATA,'D:\\run\\scratch\\localappdata');
  assert.equal(env.UE5_HOST_STATE,'D:\\run\\scratch\\ubt');
  assert.equal(env.DOTNET_STARTUP_HOOKS,undefined);
  assert.equal(env.NODE_OPTIONS,undefined);
  for(const key of ['OPENAI_API_KEY','ANTHROPIC_API_KEY','GITHUB_TOKEN','HTTP_PROXY','CUSTOM_SECRET']){
    assert.equal(env[key],undefined,key);
  }
});

test('ue5HostBuildArgs omits XmlConfigCache, NoEngineChanges and version flags while quoting spaced paths',()=>{
  const project={
    projectFile:'RotValley.uproject',association:'5.7',engineRoot,engineVersion:'5.7.4',
    buildBat:path.join(engineRoot,'Engine','Build','BatchFiles','Build.bat'),engineSource:'registry',
    compiler:'VisualStudio2022',vsVersion:'17.14',msvcFamily:'14.44.35207',msvcVersion:'14.44.35227',
    msvcRoot:'C:\\MSVC\\14.44',sdkRoot:'C:\\SDK',sdkVersion:'10.0.22621.0',
  } as Ue5Project;
  const args=ue5HostBuildArgs(project,'D:\\Runs\\Copy With Spaces');
  assert.deepEqual(args.slice(0,3),['/d','/s','/c']);
  const cmd=args[3];
  assert.ok(cmd.includes('"D:\\Runs\\Copy With Spaces\\RotValley.uproject"'));
  assert.ok(cmd.includes('-WaitMutex -NoHotReload -NoLog -NoXGE -NoUBA -NoFASTBuild -NoSNDBS -Compiler=VisualStudio2022'));
  for(const forbidden of ['-XmlConfigCache','-NoEngineChanges','-CompilerVersion','-WindowsSDKVersion']){
    assert.ok(!cmd.includes(forbidden),forbidden);
  }
});

test('ue5 diagnose CLI parses args, stops at first failure and bisects V3 environment',async t=>{
  assert.deepEqual(parseNativeRunArgs(['ue5','diagnose','--project','C:\\Unreal Projects\\RotValley']),
    {kind:'ue5',action:'diagnose',project:'C:\\Unreal Projects\\RotValley'});
  assert.throws(()=>parseNativeRunArgs(['ue5','unknown']),/diagnose/);
  assert.equal(decodeExitCode(3762504530),'0xE0434352 (CLR_UNHANDLED_EXCEPTION (.NET))');
  assert.deepEqual(extractExceptionLines('Running UBT\nUnhandled exception. System.Exception: boom\n   at Foo.Bar()').slice(0,2),
    ['Unhandled exception. System.Exception: boom','   at Foo.Bar()']);

  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'ue5-diag-'));
  t.after(()=>removeTree(root));
  const project={
    projectFile:'RotValley.uproject',association:'5.7',engineRoot,engineVersion:'5.7.4',
    buildBat:path.join(engineRoot,'Engine','Build','BatchFiles','Build.bat'),engineSource:'registry',
    compiler:'VisualStudio2022',vsVersion:'17.14',msvcFamily:'14.44.35207',msvcVersion:'14.44.35227',
    msvcRoot:'C:\\MSVC\\14.44',sdkRoot:'C:\\SDK',sdkVersion:'10.0.22621.0',
  } as Ue5Project;

  // 1) Stops at V2 failure without running V3 or bisect.
  const run1=path.join(root,'stop-at-v2');
  fs.mkdirSync(run1,{recursive:true});
  const seen1:string[]=[];
  const rep1=await runUe5DiagnoseVariants({
    project,copyDir:path.join(root,'copy'),runDir:run1,
    userEnv:{SystemRoot:'C:\\Windows',ProgramFiles:'C:\\Program Files'},
    hostEnv:{SystemRoot:'C:\\Windows'},
    signal:AbortSignal.timeout(5000),
    runner:async cmd=>{
      seen1.push(cmd.name);
      if(cmd.name==='V2')return {exitCode:3762504530,failure:null,durationMs:12,rawOutput:'Unhandled exception. Boom'};
      return {exitCode:0,failure:null,durationMs:5,rawOutput:'ok'};
    },
  });
  assert.deepEqual(seen1,['V1','V2']);
  assert.equal(rep1.firstFailure,'V2');
  assert.equal(rep1.bisect.length,0);
  assert.equal(rep1.variants[1].hresult,'0xE0434352 (CLR_UNHANDLED_EXCEPTION (.NET))');
  assert.ok(fs.readFileSync(rep1.variants[1].logFile,'utf8').includes('Unhandled exception. Boom'));

  // 2) V1..V2 pass, V3 fails -> bisects removed/changed/added env vars and identifies fixing variable.
  const run2=path.join(root,'bisect-v3');
  fs.mkdirSync(run2,{recursive:true});
  const rep2=await runUe5DiagnoseVariants({
    project,copyDir:path.join(root,'copy'),runDir:run2,
    userEnv:{SystemRoot:'C:\\Windows',ProgramData:'C:\\ProgramData',TEMP:'C:\\UserTemp'},
    hostEnv:{SystemRoot:'C:\\Windows',TEMP:'D:\\HostTemp',DOTNET_STARTUP_HOOKS:'D:\\hook.dll'},
    signal:AbortSignal.timeout(5000),
    runner:async cmd=>{
      assert.ok(!cmd.args.join(' ').includes('-XmlConfigCache')&&!cmd.args.join(' ').includes('-NoEngineChanges'));
      if(cmd.env.DOTNET_STARTUP_HOOKS)return {exitCode:3762504530,failure:null,durationMs:10,rawOutput:'',eventLog:'Application: dotnet.exe\nException Info: System.IO.FileNotFoundException'};
      return {exitCode:0,failure:null,durationMs:8,rawOutput:'ok'};
    },
  });
  assert.equal(rep2.firstFailure,'V3');
  assert.deepEqual(rep2.fixingVariables,['DOTNET_STARTUP_HOOKS']);
  assert.equal(rep2.bisect.length,3);
  assert.ok(rep2.variants[2].exceptionLines.some(line=>line.includes('FileNotFoundException')));
  const summary=formatUe5DiagnoseSummary(rep2).join('\n');
  assert.match(summary,/İLK HATA: V3/);
  assert.match(summary,/DOTNET_STARTUP_HOOKS/);
});
