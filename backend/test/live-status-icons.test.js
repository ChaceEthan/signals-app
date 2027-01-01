const test=require('node:test'),assert=require('node:assert'),fs=require('node:fs'),path=require('node:path');
const read=p=>fs.readFileSync(path.join(__dirname,'../..',p),'utf8');
test('closed market never shows green LIVE pill (hidden-override bug)',()=>{
 const js=read('frontend/redesign.js'),css=read('frontend/redesign.css');
 assert.match(css,/\.chartLive\[hidden\]\{display:none!important\}/);
 assert.match(js,/isClosed/); assert.match(js,/Market Closed/);
 assert.match(js,/FWIcon\('pause'/); assert.match(js,/nextOpenAt/);
 assert.match(js,/30000/); // auto-flip recheck, no reload
 assert.doesNotMatch(js,/🟢 LIVE/);
});
test('original SVG icon set replaces emoji UI icons',()=>{
 const icons=read('frontend/icons.js'),js=read('frontend/redesign.js'),html=read('frontend/index.html');
 for(const n of ['home','signals','news','tools','bell','profile','menu','chart','star','share','back','plus','minus','reset','expand','pause'])
  assert.match(icons,new RegExp(n+':'));
 assert.match(html,/\/icons\.js/);
 assert.doesNotMatch(js,/🏠|📰|🧰|☰|⛶|⟲/);
 assert.match(read('frontend/sw.js'),/signals-app-v34/);
 assert.match(read('frontend/sw.js'),/\/icons\.js/);
});
