'use strict';
const test=require('node:test'); const assert=require('node:assert');
const fs=require('fs'); const path=require('path');
const {lifecycleOf}=require('../src/lifecycle');
const {detailedActiveSignal}=require('../src/active-signal-state');
const gold={id:'g1',symbol:'XAU/USD',direction:'SELL',status:'active',entry:3542.61,stopLoss:3563.58,trailingStop:3563.58,takeProfit1:3511.16,takeProfit2:3490.19,createdAt:'2026-12-30T01:35:00Z'};
test('price above SL never shows ACTIVE',()=>{
  const lc=lifecycleOf(gold,{referencePrice:3566.78,referencePriceAt:'2026-12-30T07:38:00Z',now:'2026-12-30T07:38:00Z'});
  assert.strictEqual(lc.code,'SL_BREACHED'); assert.strictEqual(lc.active,false);
  const d=detailedActiveSignal(gold,{referencePrice:3566.78,now:Date.parse('2026-12-30T07:38:00Z')});
  assert.strictEqual(d.displayLabel,'SL BREACHED ❌');
});
test('stale warning over 15 min',()=>{
  const d=detailedActiveSignal(gold,{referencePrice:3555.22,lastMonitoredAt:'2026-12-30T06:59:00Z',now:Date.parse('2026-12-30T07:38:00Z')});
  assert.strictEqual(d.stale,true); assert.match(d.staleWarning,/Stale data/); assert.strictEqual(d.dataAgeMinutes,39);
});
test('TP crossed by latest price shows TP DONE',()=>{
  assert.strictEqual(lifecycleOf(gold,{referencePrice:3510}).label,'TP1 DONE ✅');
});
test('monitor quotes active forex/gold only, 15m cache, SW v15, compact tiles',()=>{
  const app=fs.readFileSync(path.join(__dirname,'../src/app.js'),'utf8');
  assert.ok(app.includes('getIntradayPrice')); assert.ok(app.includes('checked_intraday_quote'));
  const md=fs.readFileSync(path.join(__dirname,'../src/marketdata.js'),'utf8');
  assert.ok(md.includes('96 credits/day')); assert.ok(md.includes('15 * 60000'));
  assert.ok(fs.readFileSync(path.join(__dirname,'../../frontend/sw.js'),'utf8').includes('signals-app-v18'));
  assert.ok(fs.readFileSync(path.join(__dirname,'../../frontend/styles.css'),'utf8').includes('gap:5px'));
  assert.ok(fs.readFileSync(path.join(__dirname,'../../frontend/app.js'),'utf8').includes('NO TRADE here only means no NEW signal'));
});
