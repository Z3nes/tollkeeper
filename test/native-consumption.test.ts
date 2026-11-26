// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Zekeriye Enes Akçimen

import test from 'node:test';
import {setActiveLocale} from '../src/i18n/index.ts';
test.before(()=>setActiveLocale('tr'));
test.after(()=>setActiveLocale('en'));
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {PROJECT,defaults} from '../src/config.ts';
import {consumptionDelta,nativeQuota,openNativeConsumption,quotaRefusal} from '../src/native/consumption.ts';
import {removeTree} from '../src/native/manifest.ts';
import type {QuotaSnapshot} from '../src/types.ts';

const now=Date.parse('2026-11-21T16:00:00Z'),reset='2026-11-21T18:00:00Z';
function snapshot(short:number,long:number,offset=0):QuotaSnapshot {
  return {provider:'codex',status:'ok',source:'fixture',capturedAt:new Date(now+offset).toISOString(),updatedAt:new Date(now+offset).toISOString(),
    windows:[{id:'primary',usedPercent:short,resetsAt:reset,windowMinutes:300,informational:false},
      {id:'secondary',usedPercent:long,resetsAt:'2026-11-27T18:00:00Z',windowMinutes:10080,informational:false}]};
}
const worker={model:'gpt-6.1-sol',effort:'low',role:'worker'} as const;

test('native consumption seeds comparable live reports once and records live session metadata',t=>{
  const cache=path.join(PROJECT,'.cache');fs.mkdirSync(cache,{recursive:true});
  const root=fs.mkdtempSync(path.join(cache,'native-consumption-test-'));t.after(()=>removeTree(root));
  const report={mode:'live',sessions:[{...worker,role:'ceo'},worker,{...worker,role:'reviewer'},worker],
    quota:{before:snapshot(18,53,-1000),after:snapshot(20,54)}};
  for(const [name,r] of [['old',report],['scripted',{...report,mode:'scripted'}],['tracked',{...report,consumptionTracked:true}]] as const){
    const dir=path.join(root,name);fs.mkdirSync(dir);fs.writeFileSync(path.join(dir,'report.json'),JSON.stringify(r));
  }
  const journal=openNativeConsumption(root);
  assert.deepEqual(journal.samples().map(s=>[s.window,s.points,s.sessions,s.role]),[['primary',2,4,null],['secondary',1,4,null]]);
  assert.equal(openNativeConsumption(root).samples().length,2);
  const after=snapshot(36,56);after.windows[1].resetsAt=reset;
  journal.add(consumptionDelta('new:1',snapshot(35,56,-1000),after,[worker]));
  assert.deepEqual(openNativeConsumption(root).samples().at(-1),{id:'new:1:primary',provider:'codex',...worker,window:'primary',points:1,sessions:1,at:after.updatedAt});
  assert.deepEqual(consumptionDelta('cached',after,after,[worker]),[]);
});

test('native quota uses a sample-weighted median and safety factor, with 3 and 1 point defaults',()=>{
  const seed=consumptionDelta('seed',snapshot(18,53,-1000),snapshot(20,54),Array(4).fill(worker));
  const outlier=consumptionDelta('other',snapshot(35,56,-1000),snapshot(75,86),[worker]);
  const check=(window:'primary'|'secondary',samples=seed,factor=1)=>{
    const q=snapshot(35,56);q.windows=q.windows.filter(w=>w.id===window);
    return nativeQuota(q,defaults,now,'worker',samples,factor).detail!;
  };
  assert.equal(check('primary',outlier,2).allowancePoints,6);
  assert.equal(check('secondary',outlier,2).allowancePoints,2);
  assert.equal(check('primary',[...seed,...outlier]).allowancePoints,0.625);
  assert.equal(check('secondary',[...seed,...outlier]).allowancePoints,0.3125);
  assert.equal(check('primary',seed,3).projectedRemainingPercent,63.125);
  assert.equal(check('secondary',seed,3).projectedRemainingPercent,43.0625);
  const q=snapshot(86,56);
  assert.match(quotaRefusal(nativeQuota(q,defaults,now,'worker',[],2),q)!,/5 saatlik.*%86.*6 yüzde puanı.*%10.*2026-11-21T18:00:00Z/);
});
