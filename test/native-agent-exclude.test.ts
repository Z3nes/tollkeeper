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
import sharp from 'sharp';
import {createHash} from 'node:crypto';
import {buildRunManifest,copyRunProject,copyRunProjectWithStandIns,createRunGrant} from '../src/native/run-project.ts';
import {assertAgentVisible,isAgentExcluded} from '../src/native/agent-exclude.ts';
import {HostRunBroker} from '../src/native/host-run.ts';
import {verifyWorkspace} from '../src/native/verification.ts';
import {SCRATCH_DIRECTORIES} from '../src/native/sandbox-profile.ts';

test('the agent copy and host_run expose no private inputs while Host verification can import them',async t=>{
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'agent-exclude-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const source=path.join(root,'original'),workspace=path.join(root,'workspace'),scratch=path.join(root,'scratch');
  const privacy={patterns:['src/assets/hero-portrait*','**/*portrait*.txt'],privateInputs:path.join(root,'private-inputs')};
  const secret='src/assets/hero-portrait.mjs',privateContents='export default "fixture-private-data";';
  fs.mkdirSync(path.join(source,'src/assets'),{recursive:true});
  fs.writeFileSync(path.join(source,secret),privateContents);
  fs.writeFileSync(path.join(source,'root-portrait.txt'),'image');
  fs.writeFileSync(path.join(source,'build.mjs'),`import value from './${secret}'; if (!value) process.exitCode=1;`);
  const {manifest,files}=copyRunProject(source,workspace,'npm',privacy);
  assert.deepEqual(files,['build.mjs']);
  assert.equal(isAgentExcluded('src/ASSETS/hero-portrait.mjs',privacy.patterns),true);
  for(const dir of SCRATCH_DIRECTORIES)fs.mkdirSync(path.join(scratch,dir),{recursive:true});
  const signal=AbortSignal.timeout(10000);
  const sandbox={workspace,scratch,readRoots:[]};
  const broker=new HostRunBroker({codexExecutable:process.execPath,profile:'workspace',sandbox,pathDirectories:[],signal,
    executor:async ({cwd,command})=>{
      assert.equal(cwd,workspace);
      const output=command.startsWith('Get-ChildItem')?fs.readdirSync(path.join(cwd,'src/assets')).join('\n'):'';
      if(command.startsWith('type'))assert.equal(fs.existsSync(path.join(cwd,secret)),false);
      return {output,durationMs:0,exitCode:command.startsWith('type')?1:0,failure:null};
    }});
  try{
    assert.equal((await broker.execute({command:'Get-ChildItem src/assets'})).outputTail,'');
    assert.equal((await broker.execute({command:'type '+secret})).exitCode,1);
  }finally{await broker.close();}
  const options={workspace,baseline:manifest,executable:process.execPath,sandbox,pathDirectories:[],signal,realProject:true,
    baselineOnly:true,privacy,spec:{scope:{paths:['**'],deletePaths:['**'],maxFiles:10,maxTotalBytes:10000},
      commands:[{id:'build',argv:[process.execPath,'build.mjs'],expectExit:0,timeoutMs:5000}]}};
  const result=await verifyWorkspace({...options,run:async (command,verificationWorkspace)=>{
    assert.notEqual(verificationWorkspace,workspace);
    assert.equal(fs.readFileSync(path.join(verificationWorkspace,secret),'utf8'),privateContents);
    const r=spawnSync(command.argv[0],command.argv.slice(1),{cwd:verificationWorkspace,timeout:5000,stdio:'ignore'});
    return {exitCode:r.status,failure:null,durationMs:0,outputTail:privateContents};
  }});
  assert.equal(result.passed,true);
  assert(!JSON.stringify(result).includes('fixture-private-data'));
  assertAgentVisible(workspace,privacy.patterns);
  assert(!fs.readdirSync(root).some(name=>name.startsWith('verify-private-')));
  fs.writeFileSync(path.join(workspace,secret),'agent-created');
  await assert.rejects(verifyWorkspace(options),{code:'AGENT_EXCLUDED_PATH'});
});

test('an agent resolves a large PNG import and cold Host AVIF verification uses only the original',async t=>{
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'agent-asset-build-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const source=path.join(root,'original'),workspace=path.join(root,'agent'),scratch=path.join(root,'scratch');
  const asset='src/assets/hero-portrait.png';
  const privacy={patterns:['src/assets/*portrait*'],privateInputs:path.join(root,'private-inputs')};
  const digest=(file:string)=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  fs.mkdirSync(path.join(source,'src/assets'),{recursive:true});
  // Generate a non-grey 4 MP asset that exercises the same sharp PNG→AVIF operations as the Astro import.
  const width=1600,height=2500,channels=4;
  const pixels=Buffer.alloc(width*height*channels);
  let random=17;
  for(let i=0;i<pixels.length;i+=4){
    random=(Math.imul(random,1664525)+1013904223)>>>0;
    pixels[i]=random>>>24; pixels[i+1]=40; pixels[i+2]=150; pixels[i+3]=i%13?255:64;
  }
  await sharp(pixels,{raw:{width,height,channels}}).png().toFile(path.join(source,asset));
  const originalSha=digest(path.join(source,asset));
  fs.writeFileSync(path.join(source,'load-image.mjs'),[
    "import {registerHooks} from 'node:module';",
    "import {fileURLToPath} from 'node:url';",
    "registerHooks({load(url,context,next){if(!url.endsWith('.png'))return next(url,context);",
    "return {shortCircuit:true,format:'module',source:'export default '+JSON.stringify(fileURLToPath(url))};}});",
  ].join('\n'));
  fs.writeFileSync(path.join(source,'build.mjs'),[
    "import fs from 'node:fs';",
    "import {createHash} from 'node:crypto';",
    'import sharp from '+JSON.stringify(import.meta.resolve('sharp'))+';',
    "import hero from './src/assets/hero-portrait.png';",
    "if(createHash('sha256').update(fs.readFileSync(hero)).digest('hex')!==process.argv[2])throw Error('unexpected image');",
    "if(fs.existsSync('node_modules/.astro/stale'))throw Error('stale cache');",
    "await sharp(hero).resize(640).avif({effort:2}).toBuffer();",
  ].join('\n'));
  const {standIns}=await copyRunProjectWithStandIns(source,workspace,'npm',privacy);
  assert.deepEqual(standIns,[{path:asset,sha256:digest(path.join(workspace,asset))}]);
  const standInSha=standIns[0].sha256;
  assert.notEqual(standInSha,originalSha);
  const {width:placeholderWidth,height:placeholderHeight,hasAlpha,format}=await sharp(path.join(workspace,asset)).metadata();
  assert.deepEqual({placeholderWidth,placeholderHeight,hasAlpha,format},{placeholderWidth:width,placeholderHeight:height,hasAlpha:true,format:'png'});
  const build=(cwd:string,hash:string)=>spawnSync(process.execPath,['--import','./load-image.mjs','build.mjs',hash],
    {cwd,timeout:30000,encoding:'utf8',env:{...process.env,GIT_CONFIG_GLOBAL:'NUL',GIT_CONFIG_NOSYSTEM:'1'}});
  for(const dir of SCRATCH_DIRECTORIES)fs.mkdirSync(path.join(scratch,dir),{recursive:true});
  const signal=AbortSignal.timeout(60000);
  const broker=new HostRunBroker({codexExecutable:process.execPath,profile:'workspace',sandbox:{workspace,scratch,readRoots:[]},
    pathDirectories:[],signal,executor:async ({cwd,command})=>{
      assert.equal(command,'npm run build');
      const result=build(cwd,standInSha);
      return {exitCode:result.status,failure:null,output:result.stderr,durationMs:10};
    }});
  try{
    const agentBuild=await broker.execute({command:'npm run build'});
    assert.equal(agentBuild.exitCode,0,agentBuild.outputTail);
  }finally{await broker.close();}
  fs.mkdirSync(path.join(workspace,'node_modules/example'),{recursive:true});
  fs.writeFileSync(path.join(workspace,'node_modules/example/index.js'),'export {};');
  const options={workspace,baseline:buildRunManifest(workspace),executable:process.execPath,sandbox:{workspace,scratch,readRoots:[]},
    pathDirectories:[],signal,realProject:true,privacy:{...privacy,standIns},
    spec:{scope:{paths:['**'],deletePaths:['**'],maxFiles:10,maxTotalBytes:10000},
      commands:[{id:'build',argv:[process.execPath,'build.mjs'],expectExit:0,timeoutMs:16000}]}};
  fs.mkdirSync(path.join(workspace,'node_modules/.astro'),{recursive:true});
  fs.writeFileSync(path.join(workspace,'node_modules/.astro/stale'),'stale');
  const {passed,changes,reasons}=await verifyWorkspace({...options,baselineOnly:true,run:async (_command,cwd)=>{
    assert.equal(path.dirname(path.dirname(cwd)),root);
    assert.notEqual(cwd,workspace);
    const originalBuild=build(cwd,originalSha);
    assert.equal(originalBuild.status,0,originalBuild.stderr);
    return {exitCode:originalBuild.status,failure:null,durationMs:10};
  }});
  assert.equal(passed,true,JSON.stringify(reasons));
  assert.deepEqual(changes.accepted,[]);
  fs.appendFileSync(path.join(workspace,'build.mjs'),'\n// delivery change\n');
  const delivery=await verifyWorkspace({...options, run:async (_command,cwd)=>{
    const result=build(cwd,originalSha);
    assert.equal(result.status,0,result.stderr);
    return {exitCode:result.status,failure:null,durationMs:10};
  }});
  assert.equal(delivery.passed,true);
  assert.deepEqual(delivery.changes.accepted.map(change=>change.path),['build.mjs']);
  assert.equal(digest(path.join(workspace,asset)),standInSha);
  const timeout=await verifyWorkspace({...options,run:async ()=>({
    exitCode:1,failure:'TIMEOUT',durationMs:16000,
    outputTail:'[build] Building static entrypoints...\ngenerating optimized images\nSYNTHETIC-PRIVATE-OUTPUT',
  })});
  assert.deepEqual(timeout.reasons,['HOST_BUILD_TIMEOUT']);
  assert.equal(timeout.commands[0].failure,'HOST_BUILD_TIMEOUT');
  assert.match(timeout.commands[0].outputTail??'',/Statik girişler.*\nGörseller optimize/);
  assert(!JSON.stringify(timeout).includes('SYNTHETIC-PRIVATE-OUTPUT'));

  const placeholder=path.join(workspace,asset),saved=fs.readFileSync(placeholder);
  fs.copyFileSync(path.join(source,asset),placeholder);
  await assert.rejects(verifyWorkspace(options),{code:'AGENT_EXCLUDED_PATH'});
  fs.writeFileSync(placeholder,saved);
  fs.renameSync(placeholder,path.join(workspace,'moved.png'));
  await assert.rejects(verifyWorkspace(options),{code:'AGENT_EXCLUDED_PATH'});
  fs.unlinkSync(path.join(workspace,'moved.png'));
  await assert.rejects(verifyWorkspace(options),{code:'AGENT_EXCLUDED_PATH'});
  const grant=createRunGrant(workspace,'Build the project',[],{rule:'explicit',commands:['npm run build'],buildTimeoutMs:16000});
  assert.equal(grant.commands[0].timeoutMs,16000);
});

test('raster stand-ins retain the extension, dimensions and alpha using only neutral grey pixels',async t=>{
  const root=fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()),'stand-in-formats-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const source=path.join(root,'source'),workspace=path.join(root,'workspace');
  const privacy={patterns:['images/**'],privateInputs:path.join(root,'private-inputs')};
  fs.mkdirSync(path.join(source,'images'),{recursive:true});
  for(const [ext,codec,alpha] of [
    ['png','png',true],['jpg','jpeg',false],['jpeg','jpeg',false],
    ['webp','webp',true],['avif','avif',true],['gif','gif',true],
  ] as const){
    const name=path.join('images',ext+'.'+ext);
    await sharp({create:{width:13,height:17,channels:alpha?4:3,background:{r:208,g:20,b:60,alpha:0.75}}})
      .toFormat(codec).toFile(path.join(source,name));
  }
  const {standIns}=await copyRunProjectWithStandIns(source,workspace,'npm',privacy);
  assert.equal(standIns.length,6);
  for(const entry of standIns){
    const file=path.join(workspace,entry.path);
    const {hasAlpha,width,height,mediaType}=await sharp(file).metadata();
    assert.deepEqual({hasAlpha,width,height,mediaType},await sharp(path.join(source,entry.path)).metadata()
      .then(({hasAlpha,width,height,mediaType})=>({hasAlpha,width,height,mediaType})));
    const {data,info}=await sharp(file).raw().toBuffer({resolveWithObject:true});
    assert(Math.max(...data.subarray(0,3))-Math.min(...data.subarray(0,3))<=2);
    assert(data[0]>120&&data[0]<136);
    for(let i=info.channels;i<data.length;i+=info.channels)assert(data.subarray(i,i+info.channels).equals(data.subarray(0,info.channels)));
  }
});
