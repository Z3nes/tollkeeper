// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import test from 'node:test';
import {setActiveLocale} from '../src/i18n/index.ts';
test.before(()=>setActiveLocale('tr'));
test.after(()=>setActiveLocale('en'));
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {defaults} from '../src/config.ts';
import {formatDoctorReportTr,runNativeDoctor} from '../src/native/doctor.ts';
import {
  decodeSchedulerLastResult,
  diagnoseScheduledTaskXml,
  findLastOvernightLogAttempt,
  repairOvernightSchedule,
} from '../src/native/overnight-scheduler.ts';
import {parseNativeRunArgs} from '../src/native/run-project.ts';

test('native doctor reports Turkish summary with actionable fixes for errors and warnings',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ao-doctor-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));

  const cfg=structuredClone(defaults);
  const report=await runNativeDoctor({
    projectRoot:root,
    config:cfg,
    locale:'tr',
    checkRuntime:()=>({ok:false,nodeExecutable:'node',nodeVersion:'v24.14.0',nodeModulesOk:false,errorCode:'DEPS_MISSING',errorTr:'npm install'}),
    inspectUpdates:async()=>({
      version:1,lastCheckedAt:null,nextCheckAt:null,intervalHours:48,
      providers:{
        codex:{provider:'codex',executable:cfg.executables.codex,installedVersion:'0.171.0',installedSha256:'a'.repeat(64),latestVersion:'0.172.0',latestCheckOk:true,latestSource:'npm:@openai/codex',checkedAt:'2026-11-25T00:00:00.000Z',updateAvailable:true,brokenInstall:false,unqualifiedInstalled:false,awaitingLiveSmoke:false,rollbackVersion:null,rollbackCommand:null,supportsVersionPin:true,qualifiedSurfaces:['native-exec'],requiredSurfaces:['native-exec'],liveSurfaces:['native-exec'],requiredLevel:'live',sandboxConformance:[],notice:null},
        claude:{provider:'claude',executable:cfg.executables.claude,installedVersion:'2.1.332',installedSha256:'b'.repeat(64),latestVersion:null,latestCheckOk:false,latestSource:null,checkedAt:'2026-11-25T00:00:00.000Z',updateAvailable:false,brokenInstall:false,unqualifiedInstalled:true,awaitingLiveSmoke:false,rollbackVersion:null,rollbackCommand:null,supportsVersionPin:true,qualifiedSurfaces:[],requiredSurfaces:['native-readonly','native-worker-hosttool'],liveSurfaces:[],requiredLevel:'offline',sandboxConformance:[],notice:'claude 2.1.332: Otomatik doğrulama bir sonraki çalıştırmada yapılacak'},
        antigravity:{provider:'antigravity',executable:cfg.executables.antigravity,installedVersion:'1.5.17',installedSha256:'c'.repeat(64),latestVersion:null,latestCheckOk:false,latestSource:null,checkedAt:'2026-11-25T00:00:00.000Z',updateAvailable:false,brokenInstall:false,unqualifiedInstalled:false,awaitingLiveSmoke:false,rollbackVersion:null,rollbackCommand:null,supportsVersionPin:false,qualifiedSurfaces:['native-readonly','native-worker-hosttool'],requiredSurfaces:['native-readonly','native-worker-hosttool'],liveSurfaces:[],requiredLevel:'offline',sandboxConformance:[],notice:null},
      },
    }),
    probeExecutable:()=>({exists:true,ok:true,version:'codexbar 1.0.0'}),
    scheduleStatus:()=>({installed:false,taskName:'AgentOrchestratorOvernight',command:{executable:'schtasks.exe',args:[],display:''},fields:null,summaryLines:[]}),
    probeDashboard:async()=>({alive:false,activeRun:false}),
  });

  assert.equal(report.ok,false);
  const text=formatDoctorReportTr(report);
  assert.match(text,/\[HATA \].*Bağımlılıklar/);
  assert.match(text,/npm install/);
  assert.match(text,/\[TAMAM\].*Sağlayıcı \(codex\)/);
  assert.match(text,/\[UYARI\].*Sağlayıcı \(claude\)/);
  assert.match(text,/\[UYARI\].*Masaüstü uygulaması/);
  assert.match(text,/npm run app:build/);
});

test('Task Scheduler last-result code decoding table maps 0/0x41301 to ok, 0x41303 to info, and others to warn with meaning and fix',()=>{
  const r0=decodeSchedulerLastResult('0');
  assert.equal(r0.level,'ok');
  assert.equal(r0.hex,'0x0');

  const rRunning=decodeSchedulerLastResult('267009'); // 0x41301
  assert.equal(rRunning.level,'ok');
  assert.equal(rRunning.hex,'0x41301');

  const rNever=decodeSchedulerLastResult('267011'); // 0x41303
  assert.equal(rNever.level,'info');
  assert.equal(rNever.hex,'0x41303');
  assert.match(rNever.meaning,/henüz çalıştırılmadı/);

  const rRefused=decodeSchedulerLastResult('-2147020576'); // 0x800710E0
  assert.equal(rRefused.level,'warn');
  assert.equal(rRefused.hex,'0x800710E0');
  assert.match(rRefused.meaning,/reddetti/i);
  assert.ok(rRefused.likelyCause);
  assert.equal(rRefused.fix,'npm start -- overnight install --repair');

  const rRefusedHex=decodeSchedulerLastResult('0x800710E0');
  assert.equal(rRefusedHex.level,'warn');
  assert.equal(rRefusedHex.code,0x800710E0);

  const rNotFound=decodeSchedulerLastResult('-2147024894'); // 0x80070002
  assert.equal(rNotFound.level,'warn');
  assert.equal(rNotFound.hex,'0x80070002');
  assert.match(rNotFound.meaning,/bulamıyor/i);

  const rUnknown=decodeSchedulerLastResult('99999');
  assert.equal(rUnknown.level,'warn');
  assert.equal(rUnknown.hex,'0x1869F');
  assert.ok(rUnknown.fix);
});

test('XML condition detection reports interactive logon, battery restrictions, principal mismatch, and missing paths in order',()=>{
  const batteryAndMissingXml=`<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Principals>
    <Principal id="Author">
      <UserId>S-1-5-21-1000</UserId>
      <LogonType>InteractiveToken</LogonType>
      <RunLevel>HighestAvailable</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <DisallowStartIfOnBatteries>true</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>true</StopIfGoingOnBatteries>
  </Settings>
  <Triggers>
    <CalendarTrigger>
      <StartBoundary>2026-11-22T14:58:00+03:00</StartBoundary>
    </CalendarTrigger>
  </Triggers>
  <Actions Context="Author">
    <Exec>
      <Command>D:\\missing\\scheduled-overnight.cmd</Command>
      <WorkingDirectory>D:\\missing-cwd</WorkingDirectory>
    </Exec>
  </Actions>
</Task>`;

  const diag=diagnoseScheduledTaskXml(batteryAndMissingXml,{
    lastResultCode:0x800710E0,
    existsSync:()=>false,
  });
  assert.equal(diag.parsed.atTime,'14:58');
  assert.equal(diag.needsRepair,true);
  assert.deepEqual(
    diag.conditions.map(c=>c.kind),
    ['interactive_logon','battery_ac_only','principal','missing_action_path','missing_working_dir'],
  );

  // Clean XML with existing runner script but missing node.exe inside the .cmd
  const cleanXml=`<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.3" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <Principals>
    <Principal id="Author">
      <UserId>S-1-5-21-1000</UserId>
      <LogonType>InteractiveToken</LogonType>
    </Principal>
  </Principals>
  <Settings>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>C:\\Projects\\tollkeeper\\.state\\overnight\\scheduled-overnight.cmd</Command>
    </Exec>
  </Actions>
</Task>`;
  const diagMissingNode=diagnoseScheduledTaskXml(cleanXml,{
    lastResultCode:0x800710E0,
    existsSync:p=>p.endsWith('scheduled-overnight.cmd')||p==='C:\\Projects\\tollkeeper'||p.endsWith('native-run.ts'),
    readFileSync:()=>'@echo off\r\ncd /d "C:\\Projects\\tollkeeper"\r\n"C:\\gone\\node.exe" --disable-warning=ExperimentalWarning "C:\\Projects\\tollkeeper\\scripts\\native-run.ts" overnight\r\n',
  });
  assert.deepEqual(diagMissingNode.conditions.map(c=>c.kind),['interactive_logon','missing_node_path']);
  assert.equal(diagMissingNode.needsRepair,true);
});

test('doctor flags 0x800710E0 as UYARI with repair command, 0x41303 as BILGI, and shows last overnight log attempt',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ao-doctor-sched-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const logDir=path.join(root,'runs','overnight','2026-11-25');
  fs.mkdirSync(logDir,{recursive:true});
  fs.writeFileSync(path.join(logDir,'overnight.log'),'[2026-11-25 03:41:10] Gece çalışması başladı (tarih: 2026-11-25)\n','utf8');

  const logAttempt=findLastOvernightLogAttempt(path.join(root,'runs','overnight'));
  assert.equal(logAttempt?.date,'2026-11-25');
  assert.equal(logAttempt?.timestamp,'2026-11-25 03:41:10');

  const cfg=structuredClone(defaults);
  const baseDeps={
    projectRoot:root,
    config:cfg,
    checkRuntime:()=>({ok:true,nodeExecutable:'node',nodeVersion:'v24.14.0',nodeModulesOk:true,errorCode:null,errorTr:null}),
    inspectUpdates:async()=>({version:1 as const,lastCheckedAt:null,nextCheckAt:null,intervalHours:48,providers:{}}),
    probeExecutable:()=>({exists:true,ok:true,version:'codexbar 1.0.0'}),
    probeDashboard:async()=>({alive:false,activeRun:false}),
  };

  // Case 1: -2147020576 (0x800710E0) -> UYARI + XML diagnosis + repair command + overnight log
  const refusedXml=`<Task><Principals><Principal><UserId>S-1-5-21-1</UserId><LogonType>InteractiveToken</LogonType></Principal></Principals><Settings><DisallowStartIfOnBatteries>true</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries></Settings><Actions><Exec><Command>D:\\ao\\scheduled-overnight.cmd</Command></Exec></Actions></Task>`;
  const repWarn=await runNativeDoctor({
    ...baseDeps,
    locale:'tr',
    existsSync:()=>true,
    readFileSync:()=>'',
    scheduleStatus:()=>({
      installed:true,taskName:'AgentOrchestrator-Overnight',command:{executable:'schtasks',args:[],display:''},
      fields:{status:'Ready',nextRunTime:'26.11.2026 14:58:00',lastRunTime:'25.11.2026 20:52:13',lastResult:'-2147020576',scheduleType:'Daily',startTime:'14:58:00',taskToRun:'D:\\ao\\scheduled-overnight.cmd'},
      xml:refusedXml,
      summaryLines:[],
    }),
  });
  const schedWarn=repWarn.checks.find(c=>c.id==='scheduler')!;
  assert.equal(schedWarn.level,'warn');
  assert.match(schedWarn.summary,/0x800710E0/);
  assert.match(schedWarn.summary,/Pil koşulu etkin/);
  assert.match(schedWarn.summary,/2026-11-25 03:41:10/);
  assert.match(schedWarn.fix??'',/npm start -- overnight install --repair/);
  assert.match(formatDoctorReportTr(repWarn),/\[UYARI\] Gece zamanlayıcısı/);

  // Case 2: 0x41303 (never run yet) -> [BİLGİ]
  const cleanXml=`<Task><Principals><Principal><UserId>S-1-5-21-1</UserId><LogonType>InteractiveToken</LogonType></Principal></Principals><Settings><DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries><StopIfGoingOnBatteries>false</StopIfGoingOnBatteries></Settings><Actions><Exec><Command>D:\\ao\\scheduled-overnight.cmd</Command></Exec></Actions></Task>`;
  const repInfo=await runNativeDoctor({
    ...baseDeps,
    locale:'tr',
    existsSync:()=>true,
    readFileSync:()=>'',
    scheduleStatus:()=>({
      installed:true,taskName:'AgentOrchestrator-Overnight',command:{executable:'schtasks',args:[],display:''},
      fields:{status:'Ready',nextRunTime:'26.11.2026 14:58:00',lastRunTime:'N/A',lastResult:'267011',scheduleType:'Daily',startTime:'14:58:00',taskToRun:'D:\\ao\\scheduled-overnight.cmd'},
      xml:cleanXml,
      summaryLines:[],
    }),
  });
  const schedInfo=repInfo.checks.find(c=>c.id==='scheduler')!;
  assert.equal(schedInfo.level,'info');
  assert.equal(schedInfo.fix,null);
  assert.match(formatDoctorReportTr(repInfo),/\[BİLGİ\] Gece zamanlayıcısı/);

  // CLI parsing and execution of `overnight install --repair`
  assert.deepEqual(parseNativeRunArgs(['overnight','install','--repair']),{kind:'overnight',action:'install',repair:true});
  const executed:string[]=[];
  const repaired=repairOvernightSchedule({
    projectRoot:root,
    nodeExecutable:process.execPath,
    exec:cmd=>{
      executed.push(cmd.display);
      if(cmd.args.includes('/XML')){
        return {status:0,stdout:'<Task><Triggers><CalendarTrigger><StartBoundary>2026-11-22T14:58:00+03:00</StartBoundary></CalendarTrigger></Triggers></Task>',stderr:''};
      }
      return {status:0,stdout:'',stderr:''};
    },
  });
  assert.equal(repaired.ok,true);
  assert.equal(repaired.at,'14:58');
  assert.ok(executed.some(d=>d.includes('-RunLevel Limited')&&d.includes('-LogonType Interactive')&&d.includes('-AllowStartIfOnBatteries')&&d.includes('-DontStopIfGoingOnBatteries')));
});
