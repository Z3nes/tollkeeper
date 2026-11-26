// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {PROJECT,defaults,loadConfig} from '../src/config.ts';
import {evaluatePreflight,requirement} from '../src/native/preflight.ts';
import type {PreflightInputs} from '../src/native/preflight.ts';
import {removeTree} from '../src/native/manifest.ts';
import {runNativeDemo} from '../scripts/native-run.ts';
import {driveGrant} from '../src/native/grant-loop.ts';
import {NativeGrantState} from '../src/native/grant-runner.ts';
import {createRunGrant} from '../src/native/run-project.ts';
import {NativeEventCollector} from '../src/native/exec-events.ts';
import {spawnSync} from 'node:child_process';
import os from 'node:os';

test('native-run admits a qualified CLI and sufficient quota without a test record or plan authorization',()=>{
  const now=Date.now(),at=new Date(now).toISOString(),sha256='c'.repeat(64),version='0.169.0';
  const fact={passed:true,cliSha256:sha256,createdAt:at};
  const config=structuredClone(defaults);
  config.overnight.ceo_min_remaining_percent=15;
  const inputs:PreflightInputs={now,sourceFingerprint:null,record:null,executable:{version,sha256},
    registry:{schemaVersion:1,providers:{codex:{qualified:[{version,sha256,surfaces:['native-exec'],level:'live',qualifiedAt:at,evidence:'test'}],rejected:[]}}},
    toolchain:true,conformance:{...fact,profile:'native-ceo'},additionalConformance:{...fact,profile:'native-workspace'},config,
    quota:[{provider:'codex',capturedAt:at,updatedAt:at,status:'ok',source:'test',
      windows:[{id:'primary',usedPercent:5,resetsAt:null,windowMinutes:300,informational:false}]}]};
  const req=requirement('native-run');
  const decision=evaluatePreflight(req,inputs);
  assert.equal(decision.passed,true);
  assert.equal(decision.authorizationReference,null);
  assert(!decision.checks.some(check=>/record|source|evidence|authorization/.test(check.id)));
  assert.deepEqual(evaluatePreflight(req,{...inputs,executable:{version,sha256:'f'.repeat(64)}}).failures,
    ['PREFLIGHT_PROVIDER_UNQUALIFIED','PREFLIGHT_SANDBOX_UNVERIFIED']);
  assert.deepEqual(evaluatePreflight(req,{...inputs,executable:{version:'0.170.0',sha256}}).failures,['PREFLIGHT_PROVIDER_UNQUALIFIED']);
  const belowReserve=structuredClone(inputs);
  belowReserve.quota![0].windows[0].usedPercent=90;
  assert.deepEqual(evaluatePreflight(req,belowReserve).failures,['PREFLIGHT_QUOTA_INELIGIBLE']);
});

const hasCodexExe=(()=>{try{return fs.existsSync(loadConfig(PROJECT).executables.codex);}catch{return false;}})();
test('scripted native demo delivers a verified patch and leaves an existing Codex-named process alive',
  {timeout:180000,skip:process.platform!=='win32'||process.env.TOLLKEEPER_CI==='1'||process.env.TOLLKEEPER_SKIP_MXC==='1'||!hasCodexExe?'requires installed codex.exe and non-nested MXC sandbox':false},async()=>{
    const cache=path.join(PROJECT,'.cache');
    fs.mkdirSync(cache,{recursive:true});
    const scratch=fs.mkdtempSync(path.join(cache,'native-demo-test-'));
    const foreign=path.join(scratch,'codex.exe');
    fs.copyFileSync(process.execPath,foreign);
    // A plain Node process with the same image name. It has no provider, login or tool access.
    const child=spawn(foreign,['-e','setInterval(() => {}, 1000)'],{windowsHide:true,stdio:'ignore'});
    const closed=once(child,'exit');
    try{
      await once(child,'spawn');
      const {report,summary}=await runNativeDemo(false,AbortSignal.timeout(165000),path.join(scratch,'runs'));
      assert(report.passed,summary.join('\n'));
      assert.deepEqual(report.sessions.map(session=>session.role),['ceo','worker','reviewer','ceo']);
      assert.equal(report.reviewerVerdict,'approve');
      assert.equal(report.hostVerification.passed,true);
      assert.deepEqual(report.quota,{before:null,after:null});
      const identity=report.userCodex.before?.find(p=>p.pid===child.pid);
      assert(identity);
      assert.deepEqual(report.userCodex.after?.find(p=>p.pid===child.pid),identity);
      assert.equal(report.userCodex.unaffected,true);
      assert.equal(child.exitCode,null);
      assert.equal(report.job?.leftoverOwnProcesses,0);
      assert.match(fs.readFileSync(path.join(PROJECT,report.diffPath!),'utf8'),/^\+\s+seconds: totalSeconds % 60,/m);
    }finally{
      if(child.pid){child.kill();await closed;}
      removeTree(scratch);
    }
  });

test('scripted demo setup runs from an empty .state with project=PROJECT and resolves native-process-watch.ps1', async () => {
  const tmp = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'tk-demo-clean-'));
  let ledger: NativeGrantState | null = null;
  try {
    const source = path.join(tmp, 'target');
    fs.cpSync(path.join(PROJECT, 'test', 'fixtures', 'native-target'), source, { recursive: true });
    ledger = new NativeGrantState(path.join(tmp, 'ledger'));
    const grant = createRunGrant(source, 'Fix duration seconds bug.', [], { commands: ['node --test'], rule: 'explicit' });
    const grantId = ledger.submit(grant, { actor: 'user', reference: 'clean-demo-test' });
    const scriptedSha = '0'.repeat(64);
    const scriptedAt = new Date().toISOString();
    const scriptedRegistry = {
      schemaVersion: 1 as const,
      providers: {
        codex: { qualified: [{ version: '0.0.0', sha256: scriptedSha, surfaces: ['native-exec' as const], level: 'live' as const, qualifiedAt: scriptedAt, evidence: 'scripted-dry-run' }], rejected: [] },
      },
    };
    const seenWatchScripts: string[] = [];
    let ceoTurn = 0;
    const fakeSession = async (req: any) => {
      if (req.observeProcesses?.script) seenWatchScripts.push(req.observeProcesses.script);
      const ws = req.sandbox.workspace;
      const collector = new NativeEventCollector(ws);
      collector.line(JSON.stringify({ type: 'thread.started', thread_id: '01a1da7d-1a3d-7dc3-b35e-2bfa84db4329' }));
      collector.line(JSON.stringify({ type: 'turn.started' }));
      let finalMsg = '';
      if (req.profile === 'ceo') {
        finalMsg = ceoTurn++ === 0
          ? JSON.stringify({
              kind: 'plan', summary: 'plan',
              tasks: [{
                key: 'fix-duration', objective: 'Fix seconds modulo in src/duration.mjs',
                dependsOn: [], scope: { paths: ['src/duration.mjs'], deletePaths: [], maxFiles: 1, maxTotalBytes: 20000 },
                worker: { model: 'gpt-6.1-sol', effort: 'low' },
                review: { model: 'gpt-6.1-sol', effort: 'low', objective: null },
                verification: [grant.commands[0].id], limits: { maxRepairs: 1, maxReviews: 2 },
                persistentWorker: true, commandNetwork: false, rationale: 'minimal fix',
              }],
              followUp: null, escalation: null,
            })
          : JSON.stringify({ kind: 'complete', summary: 'done', tasks: [], followUp: null, escalation: null });
      } else if (req.profile === 'review') {
        finalMsg = JSON.stringify({ verdict: 'approve', summary: 'looks good', findings: [] });
      } else {
        const targetFile = path.join(ws, 'src', 'duration.mjs');
        fs.writeFileSync(targetFile, fs.readFileSync(targetFile, 'utf8').replace('totalSeconds % 100', 'totalSeconds % 60'));
        collector.line(JSON.stringify({ type: 'item.completed', item: { id: 'f1', type: 'file_change', status: 'completed', changes: [{ path: targetFile, kind: 'update' }] } }));
        finalMsg = 'Fixed duration.mjs';
      }
      collector.line(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: finalMsg } }));
      collector.line(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, cached_input_tokens: 0, output_tokens: 20, reasoning_output_tokens: 0 } }));
      return { evidence: collector.finish(0, null), rawFinalMessage: finalMsg, durationMs: 5, closed: true, processes: [] };
    };
    const tools = { node: process.execPath, git: null, gitRoot: null, npmCommand: null, tsc: null, tscRoot: null };
    const loop = await driveGrant(ledger, grantId, {
      task: {
        project: PROJECT, config: defaults, executable: process.execPath, tools,
        quota: async () => [{
          provider: 'codex' as const, capturedAt: scriptedAt, updatedAt: scriptedAt, status: 'ok' as const, source: 'scripted-test',
          windows: [
            { id: 'primary', usedPercent: 10, resetsAt: null, windowMinutes: 300, informational: false },
            { id: 'secondary', usedPercent: 10, resetsAt: null, windowMinutes: 10080, informational: false },
          ],
        }], toolchainReady: true, observeProcesses: true,
        registryOverride: scriptedRegistry,
        observe: async (e: string) => ({ executable: e, version: '0.0.0', sha256: scriptedSha }),
        conformance: () => ({ profile: 'native-workspace', passed: true, cliSha256: scriptedSha, createdAt: scriptedAt }),
        provider: { kind: 'scripted', worker: [[]], reviewer: [[]] },
        session: fakeSession,
        verifyRun: async (cmd: any, cwd: string) => {
          const r = spawnSync(cmd.argv[0], cmd.argv.slice(1), { cwd, env: { SystemRoot: process.env.SystemRoot }, encoding: 'utf8' });
          return { exitCode: r.status, failure: null, durationMs: 1 };
        },
      } as any,
      ceo: {
        available: true, providerName: 'codex', model: 'gpt-6.1-sol', effort: 'medium',
        executable: process.execPath, codexExecutable: process.execPath, tools, observeProcesses: true,
        conformance: () => ({ profile: 'native-ceo', passed: true, cliSha256: scriptedSha, createdAt: scriptedAt }),
        provider: { kind: 'scripted', scripts: [[], []] },
        session: fakeSession,
      },
    }, { maxSteps: 8 });
    assert.equal(loop.stopped.kind, 'completed', JSON.stringify(loop));
    assert.ok(seenWatchScripts.length >= 2);
    for (const s of seenWatchScripts) {
      assert.equal(path.resolve(s), path.resolve(PROJECT, 'scripts', 'native-process-watch.ps1'));
      assert.ok(fs.existsSync(s), 'watcher script must exist at resolved project path');
    }
  } finally {
    try { ledger?.close(); } catch {}
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
