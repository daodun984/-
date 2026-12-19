// Uses the four supplied STATUS examples with an in-memory ReadableStream.
// The test never enumerates, opens, or writes to a physical serial port.
const {chromium}=require('playwright-core');
const assert=require('node:assert/strict');
const path=require('node:path'),fs=require('node:fs');
const {pathToFileURL}=require('node:url');
const root=path.resolve(__dirname,'..');
const source=pathToFileURL(path.join(root,'index.html')).href;
const frames=[
 '55 AA 81 68 03 0A 68 00 00 00 0C 00 86 10 4F 1F',
 '55 AA 81 68 13 65 68 00 00 00 0C 00 86 10 A8 EB',
 '55 AA 81 68 04 0A 68 00 00 00 0C 00 86 10 B5 03',
 '55 AA 81 68 03 8A 68 00 00 04 0C 00 86 10 FB 29'
].map(line=>line.split(' ').map(n=>parseInt(n,16)));
(async()=>{
 const browser=await chromium.launch({channel:process.env.BROWSER_CHANNEL||'chrome',headless:true});
 try{
 const page=await browser.newPage({viewport:{width:1360,height:930}});
 page.setDefaultTimeout(4500);
 const errors=[],http=[];
 page.on('pageerror',err=>errors.push(String(err)));
 page.on('request',req=>{if(/^https?:/.test(req.url()))http.push(req.url())});
 await page.addInitScript(()=>{
  const mock=window.io={requests:0,opens:0,closes:0,writes:0};
  const port=mock.port=new EventTarget();
  Object.defineProperty(port,'writable',{get(){mock.writes++;throw Error('unexpected writer')}})
  Object.assign(port,{
    async open(cfg){
      if(mock.busy)throw new DOMException('in use','NetworkError');
      mock.options=cfg;mock.opens++;
      port.readable=new ReadableStream({start(c){mock.stream=c}});
    },
    async close(){
      if(port.readable.locked)throw Error('closing while locked');
      if(mock.closeFailure)throw Error('close failed');
      mock.closes++;
    }
  });
  Object.defineProperty(navigator,'serial',{value:{
   async requestPort(){
    mock.requests++;
    if(mock.cancel)throw new DOMException('cancel','NotFoundError');
    return port;
   }
  }});
 });
 const click=id=>page.click('#'+id);
 const read=id=>page.textContent('#'+id);
 const match=(id,expected)=>page.waitForFunction(([id,t])=>document.getElementById(id).textContent===t,[id,expected]);
 const send=chunk=>page.evaluate(bytes=>io.stream.enqueue(new Uint8Array(bytes)),chunk);
 const shape=async w=>{
  await page.setViewportSize({width:w,height:930});
  const result=await page.evaluate(()=>[document.documentElement.scrollWidth,...Array.from(document.querySelectorAll('dd,dt,button,h2')).filter(n=>n.offsetWidth&&n.scrollWidth>n.clientWidth+2).map(n=>n.id||n.innerText)]);
  assert.deepEqual(result,[w]);
 };
 const shot=async name=>{if(process.env.SCREEN_DIR)await page.screenshot({path:path.join(process.env.SCREEN_DIR,name+'.png'),fullPage:true})};
 await page.goto(source);
 assert.equal(await page.evaluate(()=>io.requests),0);
 await match('stageTitle','等待连接');
 await shot('live-home');
 for(const w of [320,375,390,500,768,850,915,1100,1360]){await shape(w);if(w===390)await shot('phone-live')}
 await page.evaluate(()=>io.cancel=true);await click('connect');await match('connect','选择串口并连接');
 assert.match(await read('stageHint'),/取消/);
 await page.evaluate(()=>{io.cancel=false;io.busy=true});await click('connect');await match('connect','选择串口并连接');
 assert.match(await read('stageHint'),/打开串口失败/);
 await page.evaluate(()=>io.busy=false);await click('connect');await match('stageTitle','等待回报');
 assert.deepEqual(await page.evaluate(()=>io.options),{baudRate:9600,dataBits:8,stopBits:1,parity:'none',flowControl:'none'});
 assert.equal(await page.getAttribute('#demo','href'),null);
 await match('stageTitle','尚无数据');
 await send([0,0,0x55,0x55,0xaa,0x84,...frames[0].slice(0,15),0]);
 await match('stat2','1');await match('stageTitle','未识别状态');
 await send(frames[0].slice(0,1));await send(frames[0].slice(1,7));await send(frames[0].slice(7));
 await match('stageTitle','待机');await match('stat1','1');
 assert.equal(await read('stat4'),'42.3');
 await send([...frames[0],...frames[1]]);
 await match('stageTitle','等待人工确认');await match('stat1','3');
 await send(frames[2]);await match('stageTitle','板端急停上报');
 assert.equal(await read('lamp2'),'离线');assert.equal(await read('lamp4'),'已上报');
 await send(frames[3]);await match('stageTitle','板端报告故障');
 assert.equal(await read('faultLabel'),'阶段超时');
 const download=page.waitForEvent('download');
 await click('snapshot');const file=await download;const filePath=await file.path();
 const saved=JSON.parse(fs.readFileSync(filePath,'utf8'));
 assert.equal(saved[0].state.board.auto_fault,4);
 assert.equal(saved[0].state.board.rx_ok,104);
 assert.equal(saved[0].state.link.rx_status,5);
 await match('stageTitle','回报已过期');assert.equal(await read('lamp4'),'—');
 assert.ok(await page.isDisabled('#snapshot'));await shot('live-expired');
 await send(frames[0]);await match('stageTitle','待机');
 for(const w of [320,390,760,780,860,1010,1360])await shape(w);
 await click('pause');const old=await read('feed');
 await send(frames[1]);await match('stageTitle','等待人工确认');
 assert.equal(old,await read('feed'));await click('pause');assert.notEqual(old,await read('feed'));
 await page.evaluate(()=>io.port.dispatchEvent(new Event('disconnect')));
 await match('connect','选择串口并连接');await match('lamp4','—');
 assert.equal(await page.evaluate(()=>io.closes),1);
 console.log('PASS connection, no data, invalid/fragmented/concatenated frames, four STATUS samples, expiry, disconnect');
 await click('connect');await match('stageTitle','等待回报');await match('stat1','0');
 await page.evaluate(()=>io.stream.error(new Error('read failure')));
 await match('connect','选择串口并连接');await match('lamp2','—');
 await click('connect');await match('stageTitle','等待回报');
 await page.evaluate(()=>window.dispatchEvent(new Event('pagehide')));
 await match('connect','选择串口并连接');
 await click('connect');await match('stageTitle','等待回报');
 await page.evaluate(()=>io.closeFailure=true);
 await click('connect');await match('connect','重试关闭');
 await page.evaluate(()=>io.closeFailure=false);
 await click('connect');await match('connect','选择串口并连接');
 assert.equal(await page.evaluate(()=>io.writes),0);
 assert.equal(await page.evaluate(()=>io.closes===io.opens),true);
 await click('demo');await page.waitForURL('**/offline.html');
 await page.setInputFiles('#file',{name:'state.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(saved))});
 await match('modeTag','记录回看');await match('stageTitle','故障停机');
 saved[0].state.board.auto_state=0;saved[0].state.board.auto_fault=0;
 await page.setInputFiles('#file',{name:'idle.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(saved))});
 await match('stageTitle','待机');assert.match(await read('status'),/主机急停—/);
 assert.deepEqual(errors,[]);assert.deepEqual(http,[]);
 console.log('PASS read/close failures, pagehide, no writers, zero network, snapshot roundtrip, layouts');
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});
