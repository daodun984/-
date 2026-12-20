// Exercise the packaged local file with an in-memory Web Serial implementation.
const fs=require("node:fs"),vm=require("node:vm"),assert=require("node:assert/strict");
const html=fs.readFileSync(require("node:path").resolve(__dirname,"../../bt_web.html"),"utf8");
class Element {
  setAttribute(k,v){this[k]=v}
  constructor(){this.children=[];this.dataset={};this.value=""}
  append(...v){this.children.push(...v)}
  add(opt){if(!this.children.length)this.value=opt.value;this.append(opt)}
  replaceChildren(...v){this.children=v}
}
const dom=Object.fromEntries(Array.from(html.matchAll(/id="([^"]+)"/g),m=>[m[1],new Element()]));
let requests=0,opens=0,confirmed=false,choice,time=0;
const writes=[];
const port={
  async open(opts){opens++;assert.equal(opts.baudRate,9600)},
  writable:{getWriter:()=>({write:async bytes=>writes.push([...bytes]),releaseLock(){}})},
  addEventListener(){},async close(){}
};
const status=[85,170,129,1,3,96,104,0,0,0,0,0,134,16,168,211];
const rackPort={...port,writable:{getWriter(){throw Error("unexpected rack write")}},
  readable:{getReader(){
    let finish;
    const parts=[[0xff,...status.slice(0,-1),0],status.slice(0,6),status.slice(6)];
    return {read:async()=>parts.length?{value:parts.shift()}:new Promise(resolve=>finish=resolve),
      cancel:async()=>finish?.({done:true}),releaseLock(){}};
  }}};
let selected=rackPort,granted=[port,rackPort];
const c=vm.createContext({
  document:{getElementById:id=>dom[id],createElement:()=>new Element(),querySelector:()=>new Element(),addEventListener(){}},
  window:{addEventListener(){},confirm:()=>confirmed},
  navigator:{serial:{async requestPort(opts){choice=opts;return selected},async getPorts(){return granted}}},
  location:{protocol:"file:",hostname:""},performance:{now:()=>time},setInterval(){},
  Option:class{constructor(t,v){this.value=v}},fetch(){requests++}
});
for(const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g))vm.runInContext(m[1],c);
(async()=>{
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(dom.profile.value,"B");assert.equal(dom.port.value,"@serial");
  dom.viewA.onclick();assert.equal(dom.profile.value,"A");
  dom.viewL.onclick();assert.equal(dom.matchBox.hidden,false);
  assert.equal(dom.startRound.disabled,true);assert.equal(dom.connect.disabled,true);
  dom.viewB.onclick();assert.equal(dom.matchBox.hidden,true);
  assert.equal(dom.quickBind.hidden,false);
  await dom.quickBind.onclick();await new Promise(resolve=>setImmediate(resolve));
  assert.equal(dom.acceptPort.disabled,true);
  await dom.acceptPort.onclick();assert.equal(dom.connect.disabled,true);
  dom.viewA.onclick();
  await dom.quickBind.onclick();await new Promise(resolve=>setImmediate(resolve));await dom.acceptPort.onclick();
  assert.match(dom.bindingA.textContent,/SPP 01/);
  await dom.connect.onclick();await new Promise(resolve=>setImmediate(resolve));
  vm.runInContext("serialSnapshot();render()",c);
  assert.equal(dom.status.textContent,"WAIT_RELEASE");
  assert.equal(dom.phase.textContent,"自动模式 · 装填完成，等待发射");
  assert(dom.load.disabled&&dom.fire.disabled&&dom.reset.disabled);
  assert.deepEqual(writes,[]);
  await dom.connect.onclick();dom.viewB.onclick();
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
  await dom.connect.onclick();
  assert.equal(choice.filters[0].bluetoothServiceClassId,"00001101-0000-1000-8000-00805f9b34fb");
  assert.equal(opens,5);assert.deepEqual(writes,[]);
  confirmed=true;await dom.connect.onclick();
  assert.equal(opens,6);assert.deepEqual(writes,[[68]]);
  dom.viewL.onclick();dom.goal.value="1";
  assert.equal(dom.startRound.disabled,false);
  assert.equal(dom.viewA.disabled,true);
  await dom.startRound.onclick();
  assert.equal(dom.viewB.disabled,true);
  await dom.launched.onclick();await dom.launched.onclick();
  assert.deepEqual(writes,[[68],[49],[70]]);
  await dom.hit.onclick();assert.equal(writes.length,3);
  assert.equal(dom.settled,undefined);
  time+=150;await dom.hit.onclick();await dom.hit.onclick();
  assert.deepEqual(writes,[[68],[49],[70],[70]]);
  time+=150;await dom.launched.onclick();await dom.miss.onclick();await dom.miss.onclick();
  assert.match(dom.roundNote.textContent,/目视命中 1.*未命中 1.*待判定 0/);
  await dom.connect.onclick();assert.deepEqual(writes,[[68],[49],[70],[70],[70],[68]]);
  assert.equal(vm.runInContext('game',c),null);
  dom.viewB.onclick();
  granted=[rackPort];await dom.connect.onclick();
  assert.equal(dom.connect.disabled,true);assert.equal(opens,6);
  dom.forget.onclick();assert.match(dom.bindingA.textContent,/未绑定/);
  for(const id of ["A","C"]){dom.profile.value=id;dom.profile.onchange();assert(dom.connect.disabled)}
  assert.equal(requests,0);
  console.log("PASS: three main views, SPP binding, live target event routing with mock writer, disconnect, no HTTP");
})().catch(e=>{console.error(e);process.exitCode=1});
