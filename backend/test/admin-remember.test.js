const test=require('node:test');const assert=require('node:assert');const fs=require('fs');const path=require('path');
const root=path.join(__dirname,'..','..');
const html=fs.readFileSync(path.join(root,'frontend/index.html'),'utf8');
const js=fs.readFileSync(path.join(root,'frontend/app.js'),'utf8');
const sw=fs.readFileSync(path.join(root,'frontend/sw.js'),'utf8');
test('admin token remembered on this device only',()=>{
 assert.match(html,/id="rememberAdminToken" type="checkbox" checked/);
 assert.match(html,/Remember on this device/);
 assert.match(html,/Clear saved token/);
 assert.match(html,/saved only on this device, never sent anywhere except to this app/);
 assert.match(html,/Only use this on your own phone/);
 assert.match(html,/id="adminToken" type="password"/);
 assert.match(html,/id="adminSection" data-admin-only hidden/);
 assert.match(js,/localStorage\.setItem\('fw_admin_token'/);
 assert.match(js,/restoreAdminToken/);
 assert.match(js,/if \(user && user\.isAdmin\) restoreAdminToken\(\)/);
 assert.match(js,/localStorage\.removeItem\('fw_admin_token'\)/); // clear button + logout
 assert.match(sw,/signals-app-v47/);
});
