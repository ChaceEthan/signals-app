'use strict';
const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');
const {createApp,isAdminUser}=require('../src/app');const {createStore}=require('../src/store');
const read=f=>fs.readFileSync(path.join(__dirname,'../../',f),'utf8');
async function withServer(env,fn){const app=createApp({store:createStore(':memory:'),env:{ADMIN_TOKEN:'test-admin-token',...env},fetchCandlesImpl:async()=>[],fetchPriceImpl:async()=>100,sendTelegramImpl:async()=>({sent:false})});await new Promise(r=>app.server.listen(0,r));const base=`http://127.0.0.1:${app.server.address().port}`;try{await fn(base)}finally{app.server.close()}}
async function signup(base,email){const r=await fetch(base+'/api/auth/signup',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email,password:'password123'})});return r.headers.get('set-cookie')}
test('admin privacy: normal user no admin API/research/status internals; admin email+token works',async()=>{
 await withServer({ADMIN_EMAILS:'Owner@Example.com'},async base=>{
  const normal=await signup(base,'user@example.com');
  let me=await (await fetch(base+'/api/me',{headers:{cookie:normal}})).json();assert.equal(me.user.isAdmin,false);
  assert.equal((await fetch(base+'/api/admin/broadcast',{headers:{cookie:normal,'x-admin-token':'test-admin-token'}})).status,403);
  assert.equal((await fetch(base+'/api/tools/research',{headers:{cookie:normal}})).status,403);
  const status=await (await fetch(base+'/api/status',{headers:{cookie:normal}})).json();
  for(const k of ['providers','telegramOutbox','monitoring','storage','engine'])assert.equal(status[k],undefined,k);
  assert.ok(!JSON.stringify(status).match(/ADMIN_TOKEN|TWELVEDATA_API_KEY|DATABASE_URL|TELEGRAM_BOT_TOKEN|VAPID_PRIVATE|RESEND_API/));
  const admin=await signup(base,'owner@example.com');
  me=await (await fetch(base+'/api/me',{headers:{cookie:admin}})).json();assert.equal(me.user.isAdmin,true);
  assert.equal((await fetch(base+'/api/admin/broadcast',{headers:{cookie:admin}})).status,401);
  assert.equal((await fetch(base+'/api/admin/broadcast',{headers:{cookie:admin,'x-admin-token':'test-admin-token'}})).status,200);
  assert.equal((await fetch(base+'/api/tools/research',{headers:{cookie:admin}})).status,200);
 });
});
test('admin privacy: ADMIN_EMAILS unset fails closed',async()=>{
 assert.equal(isAdminUser({email:'owner@example.com'},{}),false);
 await withServer({},async base=>{const c=await signup(base,'owner@example.com');const me=await (await fetch(base+'/api/me',{headers:{cookie:c}})).json();assert.equal(me.user.isAdmin,false);assert.equal((await fetch(base+'/api/admin/broadcast',{headers:{cookie:c,'x-admin-token':'test-admin-token'}})).status,403);});
});
test('admin UI hidden by default, env names not in frontend',()=>{
 const html=read('frontend/index.html'),red=read('frontend/redesign.js'),app=read('frontend/app.js');
 assert.match(html,/id="adminSection" data-admin-only hidden/);assert.match(red,/data-admin-only hidden/);assert.match(app,/isAdmin/);
 assert.ok(!/ADMIN_TOKEN|TWELVEDATA_API_KEY|DATABASE_URL|TELEGRAM_BOT_TOKEN|VAPID_PRIVATE_KEY|RESEND_API_KEY/.test(html+red+app));
});
