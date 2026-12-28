// Exercise the packaged local file with an in-memory Web Serial implementation.
const fs=require("node:fs"),path=require("node:path"),vm=require("node:vm"),assert=require("node:assert/strict");
const html=fs.readFileSync(["bt_web.html","index.html"].map(n=>path.resolve(__dirname,"../..",n)).find(f=>fs.existsSync(f)),"utf8");
class Element {
  cloneNode(){return new Element()}
  attachShadow(){const panel=makeDom();panels.push(panel);return {append(){},getElementById:id=>panel[id],querySelector:()=>new Element()}}
  setAttribute(k,v){this[k]=v}
  constructor(){this.children=[];this.dataset={};this.value=""}
  append(...v){this.children.push(...v)}
  add(opt){if(!this.children.length)this.value=opt.value;this.append(opt)}
  replaceChildren(...v){this.children=v}
}
const makeDom=()=>Object.fromEntries(Array.from(html.matchAll(/id="([^"]+)"/g),m=>[m[1],new Element()]));
const panels=[],dom=makeDom(),timers=[];
let requests=0,opens=0,confirmed=false,choice,time=0;
const writes=[];
// Independent reference bytes from RM2026-FBsimulating/modules/bluetooth.
const D=[0xA5,0x5A,6,0x44,0x49,13],E=[0xA5,0x5A,6,0x45,0x4A,13],
  P=[0xA5,0x5A,6,0x50,0x55,13],M1=[0xA5,0x5A,6,0x31,0x36,13],F=[0xA5,0x5A,6,0x46,0x4B,13];
const crc16=bytes=>{let crc=0xFFFF;for(const byte of bytes){crc^=byte<<8;for(let bit=0;bit<8;bit++)crc=((crc&0x8000)?((crc<<1)^0x1021):(crc<<1))&0xFFFF}return crc};
const port={
  async open(opts){opens++;assert.equal(opts.baudRate,9600)},
  writable:{getWriter:()=>({write:async bytes=>writes.push([...bytes]),releaseLock(){}})},
  addEventListener(){},async close(){}
};
const status=[85,170,129,1,3,96,104,0,0,0,0,0,134,16,168,211];
const rackWrites=[];
let deliverStatus,silent=false;
const rackPort={...port,writable:{getWriter:()=>({write:async bytes=>rackWrites.push([...bytes]),releaseLock(){}})},
  readable:{getReader(){
    let finish;
    const parts=silent?[]:[[0xff,...status.slice(0,-1),0],status.slice(0,6),status.slice(6)];
    return {read:async()=>parts.length?{value:parts.shift()}:new Promise(resolve=>{finish=resolve;deliverStatus=value=>resolve({value})}),
      cancel:async()=>finish?.({done:true}),releaseLock(){}};
  }}};
let selected=rackPort,granted=[port,rackPort];
const c=vm.createContext({
  document:{body:new Element(),getElementById:id=>dom[id],createElement:()=>new Element(),querySelector:()=>new Element(),addEventListener(){}},
  window:{addEventListener(){},confirm:()=>confirmed},
  navigator:{serial:{async requestPort(opts){choice=opts;return selected},async getPorts(){return granted}}},
  location:{protocol:"file:",hostname:""},performance:{now:()=>time},
  setInterval(fn,ms){const t={fn,ms,id:timers.length+1,active:true};timers.push(t);return t.id},
  clearInterval(id){const t=timers.find(t=>t.id===id);if(t)t.active=false},
  setTimeout(fn){fn();return 0},
  Option:class{constructor(t,v){this.value=v}},fetch(){requests++}
});
for(const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g))vm.runInContext(m[1],c);
(async()=>{
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(dom.profile.value,"B");assert.equal(dom.port.value,"@serial");
  const [rack,terminal]=panels;
  assert.equal(rack.viewA["aria-pressed"],"true");assert.equal(rack.profile.value,"A");
  rack.viewL.onclick();assert.equal(dom.matchBox.hidden,false);
  assert.equal(dom.startRound.disabled,true);assert.equal(dom.connect.disabled,true);
  dom.viewB.onclick();assert.equal(dom.matchBox.hidden,true);
  assert.equal(dom.quickBind.hidden,false);
  assert.equal(dom.format.value,"frame");
  const m1=dom.commands.children.find(c=>c.dataset.key==="1");
  assert.equal(m1.title,"HEX A5 5A 06 31 36 0D");
  assert.match(dom.reading.textContent,/8 ms/);
  dom.format.value="byte";dom.format.onchange();
  assert.equal(m1.title,"HEX 31");assert.match(dom.reading.textContent,/旧固件|不符/);
  dom.port.value="local";dom.port.onchange();assert.equal(dom.format.value,"byte");
  dom.port.value="@serial";dom.port.onchange();assert.equal(dom.format.value,"frame");
  await dom.quickBind.onclick();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(dom.acceptPort.disabled,true);
  await dom.acceptPort.onclick();assert.equal(dom.connect.disabled,true);
  dom.viewA.onclick();
  await rack.quickBind.onclick();await new Promise(resolve=>setImmediate(resolve));await rack.acceptPort.onclick();
  assert.match(rack.bindingA.textContent,/SPP 01/);
  await rack.connect.onclick();await new Promise(resolve=>setImmediate(resolve));
  for(const t of timers.filter(t=>t.ms===200&&t.active))await t.fn();
  assert.equal(rack.status.textContent,"WAIT_RELEASE");
  assert.equal(rack.frameHex.textContent,"55 AA 81 01 03 60 68 00 00 00 00 00 86 10 A8 D3");
  assert.match(rack.wireInfo.textContent,/有效 1 帧 · CRC 错误 1 帧/);
  assert.equal(rack.phase.textContent,"自动模式 · 装填完成，等待发射");
  assert(rack.load.disabled&&rack.fire.disabled&&!rack.reset.disabled);
  assert.deepEqual(writes,[]);
  rack.viewB.onclick();
  await dom.bindB.onclick();
  assert.match(dom.identity.textContent,/不能重复绑定/);
  assert.equal(opens,3);assert.equal(dom.connect.disabled,true);
  selected=port;
  await dom.bindB.onclick();await dom.cancelPort.onclick();
  assert.equal(dom.connect.disabled,true);
  await dom.quickBind.onclick();await dom.acceptPort.onclick();
  assert.equal(dom.connect.disabled,false);
  assert.match(dom.bindingB.textContent,/SPP 02/);
  selected=rackPort;
  granted.reverse();
  async function answerApproval(task,accept){
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(dom.approveBox.hidden,false);
    (accept?dom.approveYes:dom.approveNo).onclick();
    await task;assert.equal(dom.approveBox.hidden,true);
  }
  await answerApproval(dom.connect.onclick(),false);
  assert.equal(choice.filters[0].bluetoothServiceClassId,"00001101-0000-1000-8000-00805f9b34fb");
  assert.equal(opens,5);assert.deepEqual(writes,[]);
  assert.equal(dom.commands.children.length,7);
  assert(dom.commands.children.every(cmd=>cmd.dataset.key!=="P"));
  confirmed=true;await answerApproval(dom.connect.onclick(),true);
  assert.equal(opens,6);assert.deepEqual(writes,[D]);
  time=100;
  for(const t of timers.filter(t=>t.ms===8&&t.active))await t.fn();
  assert.deepEqual(writes,[D,E]);
  assert.equal(timers.filter(t=>t.ms===8&&t.active).length,1);
  dom.viewL.onclick();dom.goal.value="1";
  assert.equal(dom.startRound.disabled,false);
  assert.equal(dom.viewA.disabled,false);
  assert.match(dom.sessionA.textContent,/装填完成/);
  assert.match(dom.sessionB.textContent,/无回执/);
  rack.logLevel.value="ERROR";rack.logLevel.onchange();
  assert(rack.logs.children.every(line=>line.hidden));
  assert(dom.logs.children.some(line=>!line.hidden));
  const n=rack.logs.children.length;
  dom.clear.onclick();assert.equal(rack.logs.children.length,n);assert(n>0);
  dom.viewA.onclick();assert.equal(rack.connect.textContent,"断开连接");
  assert.equal(rack.stopB.hidden,false);
  time=200;
  for(const t of timers.filter(t=>t.ms===8&&t.active))await t.fn();
  assert.deepEqual(writes.pop(),P);
  assert.equal(rackWrites.length,1);
  assert.equal(rackWrites[0].length,17);
  assert.deepEqual(rackWrites[0].slice(0,4),[170,85,1,1]);
  assert.equal(rackWrites[0][14],10);
  assert.equal(dom.stopA.hidden,false);
  const beforeStop=rackWrites.length;
  await dom.stopA.onclick();await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(writes,[D,E]);
  assert.equal(rackWrites.length,beforeStop+1);
  assert.deepEqual(rackWrites.at(-1).slice(0,4),[170,85,1,2]);
  assert.equal(rackWrites.at(-1)[14],26);
  assert.equal(rackWrites.at(-1)[15]|rackWrites.at(-1)[16]<<8,crc16(rackWrites.at(-1).slice(0,15)));
  assert.match(rack.report.textContent,/板端急停未确认/);
  deliverStatus([85,170,129,0,4,0,104,0,0,0,0,0,134,16,62,239]);
  await new Promise(resolve=>setImmediate(resolve));
  for(const t of timers.filter(t=>t.ms===200&&t.active))await t.fn();
  assert.match(rack.report.textContent,/板端已回报急停/);
  assert(rack.load.disabled&&rack.fire.disabled&&!rack.reset.disabled);
  await rack.connect.onclick();
  assert.equal(rack.stopB.hidden,false);
  await rack.connect.onclick();
  await new Promise(resolve=>setImmediate(resolve));
  rack.viewL.onclick();
  await answerApproval(dom.startRound.onclick(),true);
  assert.equal(dom.viewB.disabled,true);
  await dom.launched.onclick();await dom.launched.onclick();
  assert.deepEqual(writes,[D,E,M1,F]);
  await dom.hit.onclick();assert.equal(writes.length,4);
  assert.equal(dom.settled,undefined);
  time+=150;await dom.hit.onclick();await dom.hit.onclick();
  assert.deepEqual(writes,[D,E,M1,F,F]);
  time+=150;await dom.launched.onclick();await dom.miss.onclick();await dom.miss.onclick();
  assert.match(dom.roundNote.textContent,/目视命中 1.*未命中 1.*待判定 0/);
  time+=10020;
  deliverStatus(status);await new Promise(resolve=>setImmediate(resolve));
  for(const t of timers.filter(t=>t.ms===200&&t.active))await t.fn();
  assert.equal(dom.resumeMotion.disabled,false);
  assert.match(dom.resumeMotion.textContent,/目视确认/);
  await dom.resumeMotion.onclick();
  assert.deepEqual(writes,[D,E,M1,F,F,F],"firmware resumes automatically at 10s, never send another F here");
  await dom.connect.onclick();assert.deepEqual(writes,[D,E,M1,F,F,F,D]);
  assert.equal(timers.filter(t=>t.ms===8&&t.active).length,0);
  assert.equal(dom.events.hidden,true);
  dom.viewA.onclick();
  for(const t of timers.filter(t=>t.ms===200&&t.active))await t.fn();
  assert.equal(rack.status.textContent,"WAIT_RELEASE");
  assert.equal(rack.stopB.hidden,true);
  for(const [frame,message] of [
    [[85,170,129,255,0,138,255,255,255,252,255,255,255,255,116,211],/12 · 自动中断/],
    [[85,170,129,12,0,138,0,0,0,13,30,0,4,0,198,133],/13 · 执行器输出失败/]
  ]){
    deliverStatus(frame);
    await new Promise(resolve=>setImmediate(resolve));
    for(const t of timers.filter(t=>t.ms===200&&t.active))await t.fn();
    assert.match(rack.fault.textContent,message);
    assert.equal(rack.cycleCount.textContent,frame[9]>>4);
    assert.equal(rack.ctrlState.textContent,"离线");
    assert.equal(rack.status.textContent,"FAULT");
    assert(rack.load.disabled&&rack.fire.disabled&&!rack.reset.disabled);
  }
  time+=1501;
  for(const t of timers.filter(t=>t.ms===200&&t.active))await t.fn();
  assert.equal(rack.rxState.textContent,"回传过期");
  assert.equal(rack.frameHex.textContent,"暂无可用帧");
  await rack.connect.onclick();rack.viewB.onclick();
  granted=[rackPort];await dom.connect.onclick();
  assert.equal(dom.connect.disabled,true);assert.equal(opens,7);
  silent=true;dom.viewA.onclick();
  const beforeSilent=rackWrites.length;
  await rack.connect.onclick();await rack.stop.onclick();await new Promise(resolve=>setImmediate(resolve));
  assert.match(rack.report.textContent,/尚未收到有效板端状态/);
  assert(rackWrites.length>=beforeSilent+2);
  assert(rackWrites.some(frame=>frame.length===17&&(frame[14]&0x10)));
  await rack.connect.onclick();rack.viewB.onclick();
  dom.forget.onclick();assert.match(dom.bindingA.textContent,/未绑定/);
  dom.viewC.onclick();assert(terminal.connect.disabled);
  assert.equal(requests,0);
  console.log("PASS: rack direct control frames and E-STOP, missing STATUS warning, three main views, SPP binding, live target event routing with mock writer, disconnect, no HTTP");
})().catch(e=>{console.error(e);process.exitCode=1});
