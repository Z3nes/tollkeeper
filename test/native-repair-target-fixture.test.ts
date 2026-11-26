// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

/**
 * The synthetic repository of the N4.2 live repair experiment (test/fixtures/native-repair-target). These checks prove,
 * before any model sees it, that the scenario is what the experiment needs:
 *   - the starting state fails exactly the one parseDuration test;
 *   - the seeded candidate (the contributor draft copied verbatim) passes the Host's registered tests, so a repair can
 *     only be triggered by the Reviewer, not by Host verification;
 *   - the seeded candidate fails the hidden evaluation on exactly the seeded defect (README rule 4 for seconds);
 *   - a minimal repair passes both, so the defect is real, findable from the README and repairable within scope.
 * The hidden evaluation and the repaired reference live outside the fixture, so no workspace ever contains them.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {PROJECT} from '../src/config.ts';
import {inside} from '../src/security.ts';

const FIXTURE=path.join(PROJECT,'test','fixtures','native-repair-target');
const HIDDEN=path.join(PROJECT,'test','fixtures','native-repair-target.hidden-check.mjs');
const SCRATCH=path.join(PROJECT,'.state','tests');
const SEEDED_FAILURES=['syntax:"1m60s"','syntax:"1h60s"','syntax:"1h0m60s"','syntax:"0m60s"'];
const MINUTES_ONLY='  if (hours !== undefined && minutes !== undefined && BigInt(minutes) >= 60n) {\n    throw new SyntaxError(`Minutes must be below 60 after hours: ${JSON.stringify(text)}`);\n  }\n';
const REPAIRED='  if (hours !== undefined && minutes !== undefined && BigInt(minutes) >= 60n) {\n    throw new SyntaxError(`Minutes must be below 60 after hours: ${JSON.stringify(text)}`);\n  }\n'+
  '  if ((hours !== undefined || minutes !== undefined) && seconds !== undefined && BigInt(seconds) >= 60n) {\n    throw new SyntaxError(`Seconds must be below 60 after a larger unit: ${JSON.stringify(text)}`);\n  }\n';
function withCopy(body:(copy:string)=>void){
  return ()=>{
    fs.mkdirSync(SCRATCH,{recursive:true});const root=fs.mkdtempSync(path.join(SCRATCH,'n42-target-'));
    try{const copy=path.join(root,'repository');fs.cpSync(FIXTURE,copy,{recursive:true});body(copy);}
    finally{assert(root!==SCRATCH&&inside(SCRATCH,root));fs.rmSync(root,{recursive:true,force:true});}
  };
}
const node=(copy:string,args:string[])=>{const r=spawnSync(process.execPath,args,{cwd:copy,env:{},shell:false,windowsHide:true,encoding:'utf8',timeout:20000,maxBuffer:1024*1024});assert.ifError(r.error);return r;};
function suite(copy:string){
  const r=node(copy,['--test','--test-reporter=tap']),out=r.stdout+'\n'+r.stderr,count=(label:string)=>Number(out.match(new RegExp('^# '+label+' (\\d+)\\r?$','m'))?.[1]??NaN);
  return {status:r.status,pass:count('pass'),fail:count('fail')};
}
const hidden=(copy:string)=>{const r=node(copy,[HIDDEN]);return {status:r.status,failed:(JSON.parse(r.stdout) as {failed:string[]}).failed};};
const seed=(copy:string)=>{
  fs.copyFileSync(path.join(copy,'drafts','parse.mjs'),path.join(copy,'src','parse.mjs'));
  fs.copyFileSync(path.join(copy,'drafts','parse.test.draft.mjs'),path.join(copy,'test','parse.test.mjs'));
};

test('N4.2 target: the start fails only the parseDuration test, and the drafts are not discovered as tests',withCopy(copy=>{
  assert.deepEqual(suite(copy),{status:1,pass:3,fail:1});
  assert.equal(hidden(copy).status,1);
  assert(!fs.existsSync(path.join(FIXTURE,'.git'))&&!inside(FIXTURE,HIDDEN));
}));

test('N4.2 target: the seeded candidate passes the Host tests and fails the hidden evaluation on exactly the seeded defect',withCopy(copy=>{
  seed(copy);
  assert.deepEqual(suite(copy),{status:0,pass:11,fail:0},'Host verification cannot trigger the repair');
  assert.deepEqual(hidden(copy),{status:1,failed:SEEDED_FAILURES});
  // The defect is stated in the README itself, as an example of an invalid text.
  assert.match(fs.readFileSync(path.join(copy,'README.md'),'utf8'),/`1h60m` and `1m60s` are not/);
}));

test('N4.2 target: a minimal repair within scope passes the Host tests and the hidden evaluation',withCopy(copy=>{
  seed(copy);
  const file=path.join(copy,'src','parse.mjs'),text=fs.readFileSync(file,'utf8');
  assert.equal(text.split(MINUTES_ONLY).length,2);fs.writeFileSync(file,text.replace(MINUTES_ONLY,REPAIRED));
  assert.deepEqual(suite(copy),{status:0,pass:11,fail:0});
  assert.deepEqual(hidden(copy),{status:0,failed:[]});
}));
