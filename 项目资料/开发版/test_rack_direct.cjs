// End-to-end direct rack control test with an in-memory Web Serial board simulator.
const fs=require("node:fs"),path=require("node:path"),vm=require("node:vm"),assert=require("node:assert/strict");
const html=fs.readFileSync(["bt_web.html","index.html"].map(n=>path.resolve(__dirname,"../..",n)).find(f=>fs.existsSync(f)),"utf8");
class Element{
  constructor(id){this.id=id;this.children=[];this.dataset={};this.value="";this.hidden=false;this.disabled=false;this.textContent="";this.className="";this.checked=false;this.title=""}
  cloneNode(){return new Element()}
  attachShadow(){const panel=makeDom();panels.push(panel);return {append(){},getElementById:id=>panel[id],querySelector:()=>new Element()}}
  setAttribute(k,v){this[k]=v}
  append(...v){this.children.push(...v)}
  add(opt){if(!this.children.length)this.value=opt.value;this.append(opt)}
  replaceChildren(...v){this.children=v}
  matches(){return false}
  addEventListener(){}
  remove(){}
  get childElementCount(){return this.children.length}
  get firstChild(){return this.children[0]}
}
const makeDom=()=>Object.fromEntries(Array.from(html.matchAll(/id="([^"]+)"/g),m=>[m[1],new Element(m[1])]));
const panels=[],dom=makeDom(),timers=[];
let time=0,timerId=0,opens=0;
const crc16=bytes=>{let crc=0xFFFF;for(const byte of bytes){crc^=byte<<8;for(let bit=0;bit<8;bit++)crc=((crc&0x8000)?((crc<<1)^0x1021):(crc<<1))&0xFFFF}return crc};
const FW={safeArmed:false,ctrlValid:false,estopActive:false,switch_right:2,switch_left:2,auto_state:0,auto_armed:true,auto_running:false,auto_fault:0,completed:0,rx_ok:0,rx_bad:0,lastSeq:0,prevL1:0};
let rxQueue=[],rxWaiters=[],rxClosed=false;
const writes=[];
function pushBytes(bytes){rxQueue.push(Uint8Array.from(bytes));pump()}
function pump(){if(rxWaiters.length&&rxQueue.length){const w=rxWaiters.shift();w(rxQueue.shift())}}
function statusFrame(){
  const online=FW.ctrlValid&&FW.safeArmed&&!FW.estopActive;
  const swR=online?FW.switch_right:2,swL=online?FW.switch_left:2;
  const flags=(online?1:0)|(FW.safeArmed?2:0)|(FW.estopActive?4:0)|(online&&swR!==2?16:0);
  const b=new Uint8Array(16);
  b[0]=0x55;b[1]=0xAA;b[2]=0x81;b[3]=FW.lastSeq&255;b[4]=flags;
  b[5]=(swR&3)|((swL&3)<<2)|((FW.auto_state&15)<<4);
  b[6]=FW.rx_ok&255;b[7]=(FW.rx_ok>>8)&255;b[8]=Math.min(FW.rx_bad,255);
  b[9]=(FW.auto_fault&15)|((FW.completed&15)<<4);
  const crc=crc16(b.subarray(0,14));b[14]=crc&255;b[15]=(crc>>8)&255;
  return b;
}
function pushStatus(){pushBytes(statusFrame())}
function handleFrame(f){
  if(f.length!==17||f[0]!==0xAA||f[1]!==0x55||f[2]!==1)return;
  if(crc16(f.subarray(0,15))!==(f[15]|f[16]<<8)){FW.rx_bad++;return}
  FW.rx_ok++;FW.lastSeq=f[3];
  const sw=f[14],swR=sw&3,swL=(sw>>2)&3,estop=!!(sw&0x10),l1=f[10]|f[11]<<8;
  if(estop){FW.estopActive=true;FW.safeArmed=false;FW.ctrlValid=false;FW.auto_running=false;FW.auto_state=0;FW.switch_right=2;FW.switch_left=2;FW.prevL1=0;return}
  if(!FW.safeArmed){
    if(swR!==2){FW.ctrlValid=false;return}
    FW.safeArmed=true;
  }
  FW.estopActive=false;FW.ctrlValid=true;FW.switch_right=swR;FW.switch_left=swL;
  const centered=FW.prevL1===0;
  if(swR===2){FW.auto_armed=true;FW.auto_running=false;FW.auto_state=0}
  else if(swR===1){
    if(FW.auto_armed&&FW.auto_state===0){FW.auto_armed=false;FW.auto_running=true;FW.auto_state=1}
    else if(FW.auto_running&&FW.auto_state>=1&&FW.auto_state<=5)FW.auto_state=FW.auto_state===5?6:FW.auto_state+1;
    else if(FW.auto_state===6&&swL===1&&l1>0&&centered)FW.auto_state=7;
    else if(FW.auto_state===7&&swL===1){FW.auto_state=0;FW.completed=(FW.completed+1)&15;FW.auto_running=false}
  }
  FW.prevL1=l1;
}
function onWrite(bytes){
  writes.push([...bytes]);
  for(let i=0;i+17<=bytes.length;i+=17)handleFrame(bytes.slice(i,i+17));
  pushStatus();
}
const port={
  async open(){opens++;rxQueue=[];rxClosed=false;pushStatus()},
  async close(){rxClosed=true;for(const w of rxWaiters.splice(0))w(undefined)},
  addEventListener(){},
  writable:{getWriter(){return {write:async bytes=>onWrite(Uint8Array.from(bytes)),releaseLock(){}}}},
  readable:{getReader(){return {
    read(){return new Promise(resolve=>{
      if(rxClosed){resolve({done:true});return}
      if(rxQueue.length){resolve({value:rxQueue.shift()});return}
      rxWaiters.push(v=>resolve(v===undefined?{done:true}:{value:v}));
    })},
    cancel(){rxClosed=true;for(const w of rxWaiters.splice(0))w(undefined)},
    releaseLock(){}
  }}}
};
const ctx=vm.createContext({
  document:{hidden:false,body:new Element("body"),getElementById:id=>dom[id],createElement:()=>new Element("x"),
    querySelector:()=>new Element("q"),addEventListener(){}},
  window:{addEventListener(){},confirm:()=>true},
  navigator:{serial:{async requestPort(){return port},async getPorts(){return [port]}}},
  location:{protocol:"file:",hostname:""},performance:{now:()=>time},
  setInterval(fn,ms){const t={fn,ms,id:++timerId,active:true};timers.push(t);return t.id},
  clearInterval(id){const t=timers.find(t=>t.id===id);if(t)t.active=false},
  setTimeout(fn){fn();return 0},
  Option:class{constructor(text,value){this.value=value;this.textContent=text}},
  fetch(){throw Error("unexpected HTTP")}
});
for(const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g))vm.runInContext(m[1],ctx);
const flush=()=>new Promise(resolve=>setImmediate(resolve));
async function runTimers(ms){for(const t of timers.filter(t=>t.ms===ms&&t.active))await t.fn()}
async function step(ms=60){
  time+=ms;
  await runTimers(20);
  await flush();await flush();
  await runTimers(200);
  await flush();await flush();
}
(async()=>{
  await flush();
  const [rack]=panels;
  assert.equal(rack.viewA["aria-pressed"],"true");
  await rack.quickBind.onclick();await flush();await rack.acceptPort.onclick();
  assert.match(rack.bindingA.textContent,/SPP 01/);
  await rack.connect.onclick();await flush();await flush();
  for(let i=0;i<3;i++)await step(60);
  assert.equal(rack.mode.textContent,"蓝牙 · 直连控制");
  assert.equal(FW.ctrlValid,true);assert.equal(FW.safeArmed,true);
  assert.equal(rack.load.disabled,false);
  assert.equal(rack.fire.disabled,true);
  assert.equal(rack.reset.disabled,false);
  // Prepare: first press only arms confirmation.
  rack.load.onclick();
  assert.equal(FW.switch_right,2);
  await step(600);
  rack.load.onclick();
  await flush();await flush();
  for(let i=0;i<12&&FW.auto_state!==6;i++)await step(60);
  for(let i=0;i<2;i++)await step(60);
  assert.equal(FW.auto_state,6);
  assert.match(rack.phase.textContent,/装填完成|等待发射/);
  assert.equal(rack.fire.disabled,false);
  // Manual release: confirmation, then rocker_l1 pulse and completion count.
  rack.fire.onclick();
  assert.equal(FW.auto_state,6);
  await step(600);
  rack.fire.onclick();
  await flush();await flush();
  for(let i=0;i<8&&FW.auto_state!==0;i++)await step(60);
  for(let i=0;i<4;i++)await step(60);
  assert.equal(FW.completed,1);
  assert.match(rack.report.textContent,/释放流程结束.*累计 1 次.*实物出镖需目视核实/);
  assert.doesNotMatch(rack.report.textContent,/发射完成/);
  const metricText=rack.metrics.children.map(el=>el.children.map(c=>typeof c==="string"?c:c.textContent).join(":")).join("|");
  assert.match(metricText,/本次完成:1/);
  // E-STOP latches host/board and continues down/estop frames; reset needs confirmation.
  rack.halt.onclick();await flush();await flush();await step(60);
  assert.equal(FW.estopActive,true);
  assert.match(rack.report.textContent,/板端已回报急停|主机已锁定/);
  assert(rack.load.disabled&&rack.fire.disabled);
  const beforeReset=writes.length;
  rack.reset.onclick();await step(600);rack.reset.onclick();await flush();await flush();
  for(let i=0;i<5&&!FW.ctrlValid;i++)await step(60);
  for(let i=0;i<4;i++)await step(60);
  assert.equal(FW.estopActive,false);assert.equal(FW.ctrlValid,true);
  assert.equal(rack.load.disabled,false);
  assert(writes.slice(beforeReset).some(f=>f.length===17&&(f[14]&0x10)===0));
  // Disconnect writes five safe stop frames before closing.
  const before=writes.length;
  await rack.connect.onclick();await flush();
  const safe=writes.slice(before);
  assert(safe.some(f=>f.length===85));
  const packet=safe.find(f=>f.length===85);
  for(let i=0;i<5;i++){const f=packet.slice(i*17,i*17+17);assert.equal(f[14]&0x10,0x10);assert.equal(f[14]&0x0f,0x0a)}
  assert.equal(rack.connect.textContent,"连接电脑蓝牙");
  console.log("PASS: direct rack control, confirmation, stages, release, E-STOP/reset, safe disconnect");
})().catch(e=>{console.error(e);process.exitCode=1});
