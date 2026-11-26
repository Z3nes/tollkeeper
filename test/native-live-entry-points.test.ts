// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {PROJECT} from '../src/config.ts';

/**
 * Static inventory of every place that can construct a live provider for a native session.
 * A new one fails this test until it is classified here with the guard that keeps it closed or gated.
 */
const files=(dir:string):string[]=>fs.readdirSync(path.join(PROJECT,dir),{withFileTypes:true}).flatMap(e=>e.isDirectory()?files(path.join(dir,e.name)):/\.(ts|mjs)$/.test(e.name)?[path.join(dir,e.name).replaceAll('\\','/')]:[]);
const LIVE=/kind:'live'/;
const CLASSIFIED:Record<string,string>={
  'src/native/session.ts':'library: session mode type; callers decide',
  'src/native/pipeline.ts':'library: live session runner gated by qualification',
  'src/native/review-pipeline.ts':'library: live review/repair runner gated by qualification',
  'src/native/ceo.ts':'runCeoSession refuses live (CAPABILITY_NOT_IMPLEMENTED) unless given a live ticket bound to the grant',
  'src/native/grant-loop.ts':'driveGrant and runGrantCeoStep refuse live (CAPABILITY_NOT_IMPLEMENTED) unless every role is live under a live ticket bound to the grant',
  'src/native/live-ticket.ts':'live tickets are issued only from preflight passes, once per pass, bound to one grant',
  'src/native/n5-live-acceptance.ts':'grant helper library',
  'scripts/native-run.ts':'normal native CLI: explicit --live and a native-run preflight pass bound to a fresh grant in a Host Job Object',
};

test('every native live entry point is classified, and nothing new can construct a live provider unnoticed',()=>{
  const found=[...files('src'),...files('scripts')].filter(f=>LIVE.test(fs.readFileSync(path.join(PROJECT,f),'utf8'))).sort();
  assert.deepEqual(found,Object.keys(CLASSIFIED).sort());
});

test('grant entry points require a live ticket and production gates are registered',async()=>{
  const loop=fs.readFileSync(path.join(PROJECT,'src/native/grant-loop.ts'),'utf8'),runner=fs.readFileSync(path.join(PROJECT,'src/native/grant-runner.ts'),'utf8'),ceo=fs.readFileSync(path.join(PROJECT,'src/native/ceo.ts'),'utf8');
  for(const [name,text] of [['grant-loop',loop],['grant-runner',runner],['ceo',ceo]] as const)assert(text.includes("CAPABILITY_NOT_IMPLEMENTED"),name);
  assert(loop.indexOf('gatedInvoke(state.store,null,ceoReq')>0&&loop.indexOf('gatedInvoke(state.store,null,ceoReq')<loop.indexOf('reserveCeoSession('));
  assert(runner.indexOf("requirement('native-production-task')")>0&&runner.indexOf("SET state='running'")>0);
  const {PREFLIGHT_REQUIREMENTS}=await import('../src/native/preflight.ts');
  assert.deepEqual(Object.keys(PREFLIGHT_REQUIREMENTS).sort(),[
    'n5-live-acceptance',
    'native-antigravity-claude-ceo',
    'native-antigravity-claude-readonly',
    'native-antigravity-claude-worker',
    'native-antigravity-gemini-ceo',
    'native-antigravity-gemini-readonly',
    'native-antigravity-gemini-worker',
    'native-ceo-session',
    'native-claude-ceo',
    'native-claude-readonly',
    'native-claude-worker',
    'native-codex-smoke',
    'native-codex-smoke-ceo',
    'native-codex-smoke-task',
    'native-production-task',
    'native-run',
  ]);
  assert.equal(PREFLIGHT_REQUIREMENTS['native-ceo-session'].record,null,'production steps do not require the full test suite');
});

test('normal native CLI has a single live ticket ingress',()=>{
  const all=[...files('src'),...files('scripts')],text=(f:string)=>fs.readFileSync(path.join(PROJECT,f),'utf8');
  const callers=(needle:string)=>all.filter(f=>text(f).includes(needle)).sort();
  assert.deepEqual(callers('issueNativeRunTicket('),['scripts/native-run.ts','src/native/live-ticket.ts']);
});
