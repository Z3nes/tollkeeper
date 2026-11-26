// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

/**
 * The synthetic repository of the N4 live acceptance (test/fixtures/native-review-target). These checks prove that the
 * task is well-posed before a model sees it: the starting state fails exactly the one parseDuration test, and a reference
 * solution that follows the README passes every rule. The reference lives here, outside the fixture, so the Worker's
 * workspace (a copy of the fixture) never contains it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import {PROJECT} from '../src/config.ts';
import {inside} from '../src/security.ts';

const FIXTURE=path.join(PROJECT,'test','fixtures','native-review-target');
const SCRATCH=path.join(PROJECT,'.state','tests');
const REFERENCE=`export function parseDuration(text) {
  if (typeof text !== 'string') throw new TypeError('Expected a string.');
  const match = /^(?:(\\d+)h)?(?:(\\d+)m)?(?:(\\d+)s)?$/.exec(text);
  if (text === '' || !match) throw new SyntaxError('Invalid duration text.');
  let total = 0n, first = true;
  for (const [digits, unit] of [[match[1], 3600n], [match[2], 60n], [match[3], 1n]]) {
    if (digits === undefined) continue;
    const value = BigInt(digits);
    if (!first && value >= 60n) throw new SyntaxError('A component after a larger unit must be below 60.');
    first = false;
    total += value * unit;
  }
  if (total > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('Duration exceeds Number.MAX_SAFE_INTEGER seconds.');
  return Number(total);
}
`;
function withCopy(body:(copy:string)=>Promise<void>|void){
  return async()=>{
    fs.mkdirSync(SCRATCH,{recursive:true});const root=fs.mkdtempSync(path.join(SCRATCH,'n4-target-'));
    try{const copy=path.join(root,'repository');fs.cpSync(FIXTURE,copy,{recursive:true});await body(copy);}
    finally{assert(root!==SCRATCH&&inside(SCRATCH,root));fs.rmSync(root,{recursive:true,force:true});}
  };
}
function runTests(copy:string){
  const r=spawnSync(process.execPath,['--test','--test-reporter=tap'],{cwd:copy,env:{},shell:false,windowsHide:true,encoding:'utf8',timeout:20000,maxBuffer:1024*1024});
  assert.ifError(r.error);
  const out=r.stdout+'\n'+r.stderr,count=(label:string)=>Number(out.match(new RegExp('^# '+label+' (\\d+)\\r?$','m'))?.[1]??NaN);
  return {status:r.status,pass:count('pass'),fail:count('fail')};
}

test('N4 target: only the parseDuration test fails at the start, and formatDuration is already correct',withCopy(copy=>{
  assert.deepEqual(runTests(copy),{status:1,pass:3,fail:1});
  assert(!fs.existsSync(path.join(FIXTURE,'.git'))&&!fs.existsSync(path.join(FIXTURE,'node_modules')));
}));

test('N4 target: a reference solution that follows the README passes the suite and every rule',withCopy(async copy=>{
  fs.writeFileSync(path.join(copy,'src','parse.mjs'),REFERENCE);
  assert.deepEqual(runTests(copy),{status:0,pass:4,fail:0});
  const {parseDuration,formatDuration}=await import(pathToFileURL(path.join(copy,'src','index.mjs')).href) as {parseDuration:(t:unknown)=>number;formatDuration:(n:number)=>string};
  for(const [text,seconds] of [['1h30m',5400],['30m15s',1815],['2h5s',7205],['05m',300],['1h59m',7140],['90m',5400],['0s',0],['45s',45],['9007199254740991s',9007199254740991]] as const)
    assert.equal(parseDuration(text),seconds,text);
  for(const text of ['30m1h','1m1m','1H','1h 30m',' 1h','+1h','-1h','1.5h','1h60m','1m60s','','h','1','1h30','1x','１h'])assert.throws(()=>parseDuration(text),SyntaxError,JSON.stringify(text));
  for(const value of [null,undefined,5400,['1h'],{}])assert.throws(()=>parseDuration(value),TypeError);
  // Above the safe range, including totals that Number arithmetic would round to an in-range value.
  for(const text of ['9007199254740992s','2501999792984h','99999999999999999999s','2501999792983h59m52s'])assert.throws(()=>parseDuration(text),RangeError,text);
  for(const n of [0,1,59,60,61,3599,3600,3605,5400,86399,86400,123456789,Number.MAX_SAFE_INTEGER])assert.equal(parseDuration(formatDuration(n)),n,String(n));
}));
