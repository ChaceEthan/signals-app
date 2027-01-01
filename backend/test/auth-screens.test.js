'use strict';
const test=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs');const path=require('node:path');
const {createApp}=require('../src/app');const {createStore}=require('../src/store');
const read=f=>fs.readFileSync(path.join(__dirname,'../../frontend',f),'utf8');
test('separate Register/Login screens, new visitor Register first',()=>{
 const html=read('index.html'),app=read('app.js');
 assert.match(html,/id="registerForm"/);assert.match(html,/id="loginForm" class="authScreen hidden"/);
 assert.match(html,/Create account/);assert.match(html,/Already have an account\?/);
 assert.match(html,/New here\?/);assert.match(html,/data-auth-switch="login"/);assert.match(html,/data-auth-switch="register"/);
 // Forgot only inside login form
 const login=html.slice(html.indexOf('id="loginForm"'));assert.match(login,/forgotBtn/);
 const reg=html.slice(html.indexOf('id="registerForm"'),html.indexOf('id="loginForm"'));assert.doesNotMatch(reg,/forgotBtn|id="loginBtn"/);
 assert.match(reg,/showRegPassword/);assert.match(login,/showPassword/);
 assert.match(app,/fw_has_account/);assert.match(app,/authScreen = 'login'/);
 assert.match(app,/noSession: true/);assert.match(app,/Account created\. Now log in/);
 assert.match(read('sw.js'),/signals-app-v50/);
});
test('register with noSession creates account without session, then login works',async()=>{
 const app=createApp({store:createStore(':memory:'),env:{}});
 await new Promise(r=>app.server.listen(0,r));const base=`http://127.0.0.1:${app.server.address().port}`;
 try{
  const su=await fetch(base+'/api/auth/signup',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:'new@b.rw',password:'password123',noSession:true})});
  assert.equal(su.status,201);assert.equal(su.headers.get('set-cookie'),null);
  assert.match((await su.json()).message,/Now log in/);
  assert.equal((await fetch(base+'/api/signals')).status,401,'still auth-walled before login');
  const li=await fetch(base+'/api/auth/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email:'new@b.rw',password:'password123'})});
  assert.equal(li.status,200);const cookie=li.headers.get('set-cookie');assert.ok(cookie);
  assert.equal((await fetch(base+'/api/signals',{headers:{cookie}})).status,200);
 }finally{app.server.close();}
});
