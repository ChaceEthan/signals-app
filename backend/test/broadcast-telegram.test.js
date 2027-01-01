'use strict';
const test=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs');const path=require('node:path');
const {createApp}=require('../src/app');const {createStore}=require('../src/store');
const {formatTelegramAnnouncement}=require('../src/broadcast');
const read=f=>fs.readFileSync(path.join(__dirname,'../../',f),'utf8');
test('telegram announcement escapes HTML, professional, SW v48 checkbox default on',()=>{
 const t=formatTelegramAnnouncement({title:'Happy <b>2027</b>',message:'A & B <script>'});
 assert.match(t,/ForexWise Signals/);assert.match(t,/Happy &lt;b&gt;2027&lt;\/b&gt;/);assert.doesNotMatch(t,/<script>/);
 assert.match(read('frontend/index.html'),/id="broadcastTelegram" type="checkbox" checked/);
 assert.match(read('frontend/sw.js'),/signals-app-v50/);
});
test('broadcast default also telegram; uncheck app-only; audit status',async()=>{
 const store=createStore(':memory:');const tg=[];
 const app=createApp({store,env:{ADMIN_TOKEN:'tok',ADMIN_EMAILS:'admin@example.com'},sendTelegramImpl:async text=>{tg.push(text);return{sent:true};}});
 await new Promise(r=>app.server.listen(0,r));const base=`http://127.0.0.1:${app.server.address().port}`;
 try{
  const su=await fetch(base+'/api/auth/signup',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:'admin@example.com',password:'password123'})});
  const h={'content-type':'application/json','x-admin-token':'tok',cookie:su.headers.get('set-cookie')};
  let res=await fetch(base+'/api/admin/broadcast',{method:'POST',headers:h,body:JSON.stringify({title:'Happy New Year',message:'Best wishes',confirm:true})});
  let d=await res.json();assert.equal(res.status,200);assert.equal(d.telegram.status,'sent');assert.equal(tg.length,1);assert.match(tg[0],/Happy New Year/);
  assert.equal((await store.listBroadcastLog(1))[0].telegramStatus,'sent');
  res=await fetch(base+'/api/admin/broadcast',{method:'POST',headers:h,body:JSON.stringify({title:'App only',message:'Hi',confirm:true,telegram:false})});
  d=await res.json();assert.equal(d.telegram.status,'not_requested');assert.equal(tg.length,1);
  // signal-like guard blocks telegram too
  res=await fetch(base+'/api/admin/broadcast',{method:'POST',headers:h,body:JSON.stringify({title:'BUY EUR/USD',message:'entry 1.08',confirm:true})});
  assert.equal(res.status,400);assert.equal(tg.length,1);
 }finally{await new Promise(r=>app.server.close(r));}
});
