// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import test from 'node:test';
import os from 'node:os';
import assert from 'node:assert/strict';
import {buildOutputDecoder} from '../src/native/build-output-encoding.ts';
import {projectOutput,runProjectCommand} from '../src/native/project-output.ts';

test('project output merges both streams and masks split secrets, headers, PEM and home paths',()=>{
  const capture=projectOutput([{BUILD_KEY:'demo.+(key)',DEPLOY_TOKEN:'split-value',OTHER_SECRET:'hidden'}],'C:\\Home\\Sample');
  capture.accept('stdout',Buffer.from('First\r'));
  capture.accept('stdout',Buffer.from('\nC:\\Home\\Sample\\site contains demo.+(key) and split-'));
  capture.accept('stderr',Buffer.from('Authorization: Basic demo-unlabelled\n'));
  capture.accept('stdout',Buffer.from('value plus hidden\nhttps://user:password@example.test/path\n'));
  capture.accept('stderr',Buffer.from('-----BEGIN PRIVATE KEY-----\nfake-base64-payload\n-----END PRIVATE KEY-----\n'));
  capture.accept('stdout',Buffer.from('C:/Home/Sample/site\nTOKEN="synthetic password"\nlast line'));
  const tail=capture.finish();
  for(const secret of ['demo.+(key)','split-value','hidden','demo-unlabelled','fake-base64','synthetic password','user:password','Sample'])
    assert(!tail.includes(secret),secret);
  assert(tail.startsWith('First\nAuthorization:'));
  assert.match(tail,/~\\site/);
  assert.match(tail,/~\/site/);
  assert(tail.endsWith('last line'));
});

test('project output retains at most 80 lines and 16 KiB and omits oversize lines whole',()=>{
  const tail=projectOutput([],'');
  tail.accept('stdout',Buffer.from(Array.from({length:100},(_,i)=>'line '+i+'\n').join('')));
  assert.equal(tail.finish().split('\n').length,80);
  assert(tail.finish().startsWith('line 20\n'));
  const bounded=projectOutput([],'');
  bounded.accept('stderr',Buffer.from('x'.repeat(17000)+'last of secret\n'));
  bounded.accept('stdout',Buffer.from(('ö'.repeat(510)+'\n').repeat(20)));
  assert(Buffer.byteLength(bounded.finish())<=16*1024);
  assert(!bounded.finish().includes('last of secret'));
});

test('the project command captures and redacts actual stdout and stderr at a nonzero exit',async()=>{
  const result=await runProjectCommand({executable:process.execPath,
    args:['-e','console.log("out "+process.env.FIXTURE_TOKEN);console.error("error détail");process.exitCode=7;'],
    cwd:process.cwd(),env:{SystemRoot:process.env.SystemRoot,FIXTURE_TOKEN:'fixture-redaction-token'},signal:AbortSignal.timeout(10000),timeoutMs:8000});
  assert.equal(result.exitCode,7);
  assert.equal(result.stdout,'');
  assert.match(result.outputTail,/out \[REDACTED\]/);
  assert.match(result.outputTail,/error détail/);
  assert(!result.outputTail.includes('fixture-redaction-token'));
});

test('UE5 output decodes split UTF-8 first and falls back to Turkish console encoding per line',()=>{
  let probes=0;
  const decode=buildOutputDecoder(()=>{
    probes++;
    const decoder=new TextDecoder('windows-1254');
    return bytes=>decoder.decode(bytes);
  });
  const capture=projectOutput([], '', undefined, undefined, decode);
  const unicode=Buffer.from('Çıktı: ölçü\n','utf8');
  capture.accept('stdout',unicode.subarray(0,1));
  capture.accept('stdout',unicode.subarray(1));
  assert.equal(probes,0);
  capture.accept('stderr',Buffer.from([0xdd,0xfe,0xf0,13]));
  capture.accept('stderr',Buffer.from([10]));
  capture.accept('stdout',Buffer.from('UTF-8: güncel'));
  assert.equal(capture.finish(),'Çıktı: ölçü\nİşğ\nUTF-8: güncel');
  assert.equal(probes,1);
});
