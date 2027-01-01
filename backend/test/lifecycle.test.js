'use strict';
const test=require('node:test'); const assert=require('node:assert');
const fs=require('fs'); const path=require('path');
const {lifecycleOf}=require('../src/lifecycle');
const {buildDailySummary}=require('../src/insights');
const base={symbol:'XAU/USD',direction:'SELL',entry:3542.61,stopLoss:3563.58,createdAt:'2026-12-29T23:35:09Z'};
test('active / TP1 / TP2 banners, TP stays active',()=>{
  assert.strictEqual(lifecycleOf({...base,status:'active'}).label,'ACTIVE SELL');
  const tp1=lifecycleOf({...base,status:'active',tp1HitAt:'2026-12-30T02:00:00Z'});
  assert.strictEqual(tp1.label,'TP1 DONE ✅'); assert.strictEqual(tp1.active,true);
  assert.match(tp1.detail,/still ACTIVE toward TP2/);
  const tp2=lifecycleOf({...base,status:'active',tp1HitAt:'2026-12-30T02:00:00Z',tp2HitAt:'2026-12-30T03:00:00Z'});
  assert.strictEqual(tp2.label,'TP2 DONE ✅'); assert.strictEqual(tp2.milestones.length,2);
});
test('gold SL hit shows SL HIT not ACTIVE, with final R + time',()=>{
  const lc=lifecycleOf({...base,status:'closed',outcome:'trailing_stop',resultR:-1.04,resolvedAt:'2026-12-30T04:59:59Z'});
  assert.strictEqual(lc.label,'SL HIT ❌'); assert.strictEqual(lc.active,false);
  assert.strictEqual(lc.finalR,-1.04); assert.strictEqual(lc.at,'2026-12-30T04:59:59.000Z');
});
test('expired and trailing-profit closed',()=>{
  assert.strictEqual(lifecycleOf({...base,status:'closed',outcome:'timeout',resultR:0.2,resolvedAt:'2026-12-30T00:00:00Z'}).label,'EXPIRED ⏱');
  assert.strictEqual(lifecycleOf({...base,status:'closed',outcome:'trailing_stop',resultR:1.8,tp1HitAt:'2026-12-30T01:00:00Z',resolvedAt:'2026-12-30T05:00:00Z'}).label,'CLOSED IN PROFIT ✅');
  assert.strictEqual(lifecycleOf({...base,status:'closed',outcome:'trailing_stop',resultR:2.5,tp2HitAt:'2026-12-30T02:00:00Z',resolvedAt:'2026-12-30T05:00:00Z'}).label,'TP2 DONE ✅');
  assert.strictEqual(lifecycleOf({...base,status:'active'},{marketPaused:true}).label,'⏸️ PAUSED — market closed');
});
test('insights resolvedToday uses resolvedAt + lifecycle',()=>{
  const now=Date.parse('2026-12-30T12:00:00Z');
  const ds=buildDailySummary({latest:[],now,signals:[{...base,status:'closed',outcome:'trailing_stop',resultR:-1.04,resolvedAt:'2026-12-30T04:59:59Z'}]});
  assert.strictEqual(ds.resolvedToday.length,1);
  assert.strictEqual(ds.resolvedToday[0].lifecycle.label,'SL HIT ❌');
});
test('frontend renders banner everywhere + SW bumped',()=>{
  const app=fs.readFileSync(path.join(__dirname,'../../frontend/app.js'),'utf8');
  assert.ok((app.match(/lifecycleBanner\(/g)||[]).length>=6); // detail main: one status badge; banner on cards/history
  for(const t of ['TP1 DONE ✅','TP2 DONE ✅','SL HIT ❌','EXPIRED ⏱']) assert.ok(app.includes(t),t);
  const sw=fs.readFileSync(path.join(__dirname,'../../frontend/sw.js'),'utf8');
  assert.ok(sw.includes('signals-app-v52'));
});
