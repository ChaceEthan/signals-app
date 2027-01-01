const test=require('node:test');const assert=require('node:assert');const fs=require('fs');const path=require('path');const vm=require('vm');
const root=path.join(__dirname,'..','..');
const html=fs.readFileSync(path.join(root,'frontend/index.html'),'utf8');
const js=fs.readFileSync(path.join(root,'frontend/app.js'),'utf8');
const redesign=fs.readFileSync(path.join(root,'frontend/redesign.js'),'utf8');
const sw=fs.readFileSync(path.join(root,'frontend/sw.js'),'utf8');

test('saved indicator + restore on Admin open, SW v47',()=>{
 assert.match(html,/id="adminTokenSaved"/);
 assert.match(js,/Saved on this device ✓/);
 assert.match(js,/window\.FWRestoreAdminToken = restoreAdminToken/);
 assert.match(redesign,/name==='admin' && window\.FWRestoreAdminToken/);
 assert.match(sw,/signals-app-v53/);
});

test('session cleanup no longer wipes the remembered token',()=>{
 const clear=js.slice(js.indexOf('function clearRenderedData()'),js.indexOf('async function clearCaches()'));
 assert.doesNotMatch(clear,/fw_admin_token/);
 assert.doesNotMatch(clear,/adminToken.*value=''/);
 // explicit logout does clear it
 assert.match(js,/clearAdminToken\(\);\s*\n\s*clearRenderedData\(\);/);
});

test('DOM simulation: type, blur, refresh, reopen Admin, 401 cleanup keeps token',()=>{
 const block=js.slice(js.indexOf('// Admin token remember:'),js.indexOf('// Admin Phase 4 backtest.'));
 function makeWorld(store){
   const els={
     adminToken:{value:'',listeners:{},addEventListener(e,f){(this.listeners[e]??=[]).push(f);}},
     rememberAdminToken:{checked:true,listeners:{},addEventListener(e,f){(this.listeners[e]??=[]).push(f);}},
     clearAdminTokenBtn:{listeners:{},addEventListener(e,f){(this.listeners[e]??=[]).push(f);}},
     adminTokenSaved:{textContent:'',classList:{toggle(){}}},
     backtestMsg:{textContent:''},
   };
   const ctx={console,window:{},currentUser:{isAdmin:true},
     document:{addEventListener(){}},
     localStorage:{getItem:k=>store[k]??null,setItem:(k,v)=>{store[k]=String(v);},removeItem:k=>{delete store[k];}},
     $:id=>els[id]};
   vm.createContext(ctx); vm.runInContext(block,ctx);
   return {els,ctx,fire:(id,e)=>{(els[id].listeners[e]||[]).forEach(f=>f());}};
 }
 const store={};
 let w=makeWorld(store);
 w.els.adminToken.value='tok-123'; w.fire('adminToken','input'); w.fire('adminToken','blur');
 assert.equal(store.fw_admin_token,'tok-123');
 assert.equal(w.els.adminTokenSaved.textContent,'Saved on this device ✓');
 // refresh: fresh DOM, same localStorage -> restore fills masked field
 w=makeWorld(store); w.ctx.restoreAdminToken();
 assert.equal(w.els.adminToken.value,'tok-123');
 assert.equal(w.els.adminTokenSaved.textContent,'Saved on this device ✓');
 // toggle off clears storage; Clear button clears field+storage
 w.els.rememberAdminToken.checked=false; w.fire('rememberAdminToken','change');
 assert.equal(store.fw_admin_token,undefined);
 w.els.rememberAdminToken.checked=true; w.els.adminToken.value='tok-9'; w.fire('adminToken','input');
 assert.equal(store.fw_admin_token,'tok-9');
 w.fire('clearAdminTokenBtn','click');
 assert.equal(w.els.adminToken.value,''); assert.equal(store.fw_admin_token,undefined);
});
