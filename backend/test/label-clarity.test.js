'use strict';
const test=require('node:test'); const assert=require('node:assert');
const fs=require('fs'); const path=require('path');
const {lifecycleOf}=require('../src/lifecycle');
const read=p=>fs.readFileSync(path.join(__dirname,'../..',p),'utf8');
test('resolved labels are outcome-specific, never bare CLOSED',()=>{
  const b={direction:'BUY',createdAt:'2027-01-01T00:00:00Z',status:'closed',resolvedAt:'2027-01-01T01:00:00Z'};
  assert.equal(lifecycleOf({...b,outcome:'trailing_stop',resultR:-1.06}).label,'SL HIT ❌');
  assert.equal(lifecycleOf({...b,outcome:'trailing_stop',resultR:2.5,tp2HitAt:'2027-01-01T00:30:00Z'}).label,'TP2 DONE ✅');
  assert.equal(lifecycleOf({...b,outcome:'timeout',resultR:-0.2}).label,'EXPIRED ⏱');
  for(const s of [{outcome:'trailing_stop',resultR:1},{outcome:'unknown',resultR:-1},{outcome:'unknown',resultR:0}])
    assert.notEqual(lifecycleOf({...b,...s}).label,'CLOSED');
});
test('PAUSED only via marketPaused on active; UI has no bare CLOSED badge or publishing wording',()=>{
  assert.equal(lifecycleOf({direction:'BUY',status:'active',createdAt:'2027-01-01T00:00:00Z'},{marketPaused:true}).code,'PAUSED');
  assert.equal(lifecycleOf({direction:'BUY',status:'active',createdAt:'2027-01-01T00:00:00Z'}).code,'ACTIVE');
  const redesign=read('frontend/redesign.js'), app=read('frontend/app.js');
  assert.doesNotMatch(redesign,/: 'CLOSED'\)/);
  assert.match(redesign,/SL HIT ❌/); assert.match(redesign,/TP2 DONE ✅/); assert.match(redesign,/EXPIRED ⏱/);
  assert.match(app,/s\.marketPaused \? '⏸️ PAUSED — market closed'/);
  assert.doesNotMatch(app,/Publishing restricted — app-only/);
  assert.match(read('frontend/sw.js'),/signals-app-v40/);
});
