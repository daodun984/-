// Requires playwright-core and a locally installed Chrome. Does not use any device or network.
const { chromium }=require('playwright-core');
const { pathToFileURL }=require('node:url');
const path=require('node:path');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const html=path.resolve(__dirname,'../offline.html');
const sample=path.resolve(__dirname,'../sample.json');
const expected=['待机','平台下降','平台上升','拉弦','扳机扣紧','回程','等待人工确认','释放中',
 '串口未连接','等待回报','状态已过期','控制离线','联锁未就绪','手动模式','模拟急停','模拟急停','故障停机','故障停机','未知阶段','服务不可达'];
(async()=>{
 const browser=await chromium.launch({channel:process.env.BROWSER_CHANNEL||'chrome',headless:true});
 try{
 const page=await browser.newPage({viewport:{width:1366,height:900}});
 const errors=[],requests=[];
 page.on('pageerror',e=>errors.push(e.message));
 page.on('request',r=>{if(!r.url().startsWith('file:'))requests.push(r.url())});
 page.setDefaultTimeout(4500);
 await page.goto(pathToFileURL(html).href);
 const text=id=>page.textContent('#'+id);
 const click=id=>page.click('#'+id);
 const choose=i=>page.selectOption('#scene',String(i));
 const stage=async name=>assert.equal(await text('stageTitle'),name);
 const press=key=>page.keyboard.press(key);
 const confirm=async id=>{await click(id);await page.waitForTimeout(540);await click(id)};
 const input=async (id,data)=>page.setInputFiles('#'+id,{name:'record.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(data))});
 const checkSize=async width=>{
  await page.setViewportSize({width,height:880});
  const result=await page.evaluate(()=>({
    page:document.documentElement.scrollWidth,
    over:[...document.querySelectorAll('button,dt,dd,h2')].filter(n=>n.offsetWidth&&n.scrollWidth>n.clientWidth+2).map(n=>n.id||n.textContent)
  }));
  assert.deepEqual(result,{page:width,over:[]},JSON.stringify(result));
 };
 for(let i=0;i<expected.length;i++){
   await choose(i);await stage(expected[i]);
   assert.equal(await page.isDisabled('#prepare'),i!==0);
   assert.equal(await page.isDisabled('#release'),i!==6);
   assert.ok(await page.isEnabled('#stop'));
   if(i===10||i===8||i===9)assert.ok((await text('status')).includes('控制通道—'));
   if(i===17)assert.match(await text('faultNote'),/15未知故障/);
 }
 await page.waitForTimeout(200);
 assert.equal(await page.locator('#prepare').evaluate(n=>getComputedStyle(n).backgroundColor),'rgb(24, 28, 35)');
 console.log('PASS 20 built-in scenes, disabled rendering and stale data');
 for(const i of [8,9,10,11,13,16,19]){
   await choose(i);await click('stop');await stage('模拟急停');
   assert.match(await text('stageHint'),/板端急停未确认/);
   assert.doesNotMatch(await text('status'),/板端急停已上报/);
   if(i===16)assert.match(await text('faultNote'),/阶段超时/);
 }
 console.log('PASS no invented board confirmation in disconnected or fault samples');
 await page.reload();
 await click('prepare');await click('prepare');await stage('待机');
 await press('Escape');assert.equal(await text('prepare'),'模拟准备');
 await click('prepare');await page.waitForTimeout(4100);assert.equal(await text('prepare'),'模拟准备');
 await click('prepare');await page.evaluate(()=>window.dispatchEvent(new Event('blur')));
 assert.equal(await text('prepare'),'模拟准备');
 await click('prepare');await click('baseTab');await click('rackTab');
 assert.equal(await text('prepare'),'模拟准备');
 await confirm('prepare');await stage('平台下降');
 await press('2');await stage('平台下降');
 for(let i=2;i<=6;i++){await click('next');await stage(expected[i])}
 await page.waitForTimeout(700);await stage('等待人工确认');
 await confirm('release');await stage('释放中');
 await click('next');await stage('待机');
 await click('more');assert.match(await text('facts'),/观察完成数1/);await click('close');
 await click('prepare');await press('Space');await stage('模拟急停');assert.ok(await page.isDisabled('#prepare'));
 await confirm('cancel');await stage('待机');
 await choose(16);assert.equal(await text('count'),'4/4');
 await click('check');await click('clearCheck');assert.equal(await text('count'),'0/4');
 await click('gotIt');await click('reset');await stage('待机');
 await page.focus('#scene');
 await page.locator('#scene').dispatchEvent('keydown',{key:'1',code:'Digit1'});
 assert.equal(await text('prepare'),'模拟准备');
 await click('help');await press('1');assert.equal(await text('prepare'),'模拟准备');await click('guideDone');
 await click('pause');const frozen=await text('feed');await choose(11);
 assert.equal(await text('feed'),frozen);await click('pause');assert.notEqual(await text('feed'),frozen);
 const d=page.waitForEvent('download');await click('save');const download=await d;
 assert.match(fs.readFileSync(await download.path(),'utf8'),/控制离线/);
 console.log('PASS confirmations, timeout, Esc, blur, target switch, shortcuts, log, self-check');
 await page.setInputFiles('#file',sample);
 await page.waitForFunction(()=>!document.querySelector('#snapshot').hidden);
 assert.equal(await text('modeTag'),'记录回看');
 await click('nextRecord');await stage('等待回报');
 await choose(2);await stage('等待人工确认');await page.focus('#feed');await press('Space');await stage('等待人工确认');
 assert.ok(await page.isHidden('#actions')&&await page.isHidden('#stop'));
 await choose(7);await stage('故障停机');await choose(9);await stage('串口未连接');
 await click('prevRecord');await stage('故障停机');
 await input('file',[{case:'<i>abc</i>',state:{connected:true,board:{age_s:0.05,auto_state:6},
 log:[{t:'now',level:'error',msg:'<img src="unknown">' }]}}]);
 await page.waitForFunction(()=>document.querySelector('#caseName').textContent==='<i>abc</i>');
 await stage('状态不完整');assert.equal(await page.locator('#feed img,#caseName i').count(),0);
 await input('file',{});await page.waitForFunction(()=>document.querySelector('#toast').textContent.includes('JSON'));
 await stage('状态不完整');await click('backToSim');await stage('待机');
 await click('baseTab');await page.setInputFiles('#targetFile',{name:'log.txt',mimeType:'text/plain',
  buffer:Buffer.from('12:00:00.001  TX  P  [0x50] 保活\n12:00:00.256  TX  D  [0x44] 禁能')});
 await page.waitForFunction(()=>!document.querySelector('#targetClear').hidden);
 assert.equal(await text('targetStats'),'写入记录2保活记录1其他写入1');
 await click('targetClear');await click('rackTab');
 console.log('PASS read-only sample import, untrusted data, separate TXT reader');
 for(const width of [1440,1280,1024,900,780,760,700,390,320]){
   await choose(0);await checkSize(width);
   await choose(16);await checkSize(width);
   await choose(6);await checkSize(width);
 }
 console.log('PASS 9 viewport widths');
 assert.deepEqual(requests,[]);assert.deepEqual(errors,[]);
 console.log('PASS no network requests or uncaught browser errors');
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
