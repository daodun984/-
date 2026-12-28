// Exercise the actual standalone page in a VM with two isolated, in-memory SPP ports.
// The simulated board only reports explicit test stages. No real serial or network APIs.
const fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
const assert=require("node:assert/strict");
const html=fs.readFileSync(path.resolve(__dirname,"../../index.html"),"utf8");
const flush=()=>new Promise(resolve=>setImmediate(resolve));
const crc16=bytes=>{
  let crc=65535;
  for(const b of bytes){
    crc^=b<<8;
    for(let i=0;i<8;i++)crc=(crc<<1^((crc&32768)?0x1021:0))&65535;
  }
  return crc;
};
function fixture(){
  const panels=[],timers=[],writes=[],listeners={};
  let time=0,selected,reader,stage=0,cycles=0,rxOK=0,flags=3,fault=0,rxAge=0;
  let freeze=false,ctrl=10,switches=null;
  class Element{
    constructor(){this.dataset={};this.children=[];this.checked=this.hidden=this.disabled=false;this.textContent=this.value=""}
    cloneNode(){return new Element()}
    attachShadow(){const root=dom();panels.push(root);return {append(){},getElementById:id=>root[id],querySelector:()=>new Element()}}
    setAttribute(k,v){this[k]=v}
    append(...v){this.children.push(...v)}
    add(opt){if(!this.children.length)this.value=opt.value;this.append(opt)}
    replaceChildren(...v){this.children=v}
    matches(){return false}
  }
  const dom=()=>Object.fromEntries(Array.from(html.matchAll(/id="([^"]+)"/g),m=>[m[1],new Element()]));
  const b=dom();
  function sendStatus(){
    if(!reader||freeze)return;
    const sw=switches??(ctrl&15);
    const bytes=[85,170,129,rxOK&255,flags|((sw&3)===1?16:0),stage<<4|sw,rxOK&255,rxOK>>8,0,
      cycles<<4|fault,rxAge&255,rxAge>>8,0,0];
    const crc=crc16(bytes);
    reader({value:Uint8Array.from([...bytes,crc&255,crc>>8])});reader=null;
  }
  function port(role){
    const p={capacity:1,async open(){},async close(){},addEventListener(k,fn){p[k]=fn},
      writable:{getWriter(){return {
        releaseLock(){},get desiredSize(){return p.capacity},
        write(bytes){
          const x=[...bytes];
          if(role==="A"){
            for(let i=0;i<x.length;i+=17){
              assert.equal(crc16(x.slice(i,i+15)),x[i+15]|x[i+16]<<8,"CTRL CRC");
              ctrl=x[i+14];rxOK++;
            }
          }else if(x.length===1){
            assert.equal(b.format.value,"byte");
          }else{
            assert.deepEqual(x,[165,90,6,x[3],(261+x[3])&255,13]);
          }
          const code=role==="A"?ctrl&16?"stop":x[10]||x[11]?"release":(ctrl&3)===1?"up":"down":String.fromCharCode(x[3]??x[0]);
          writes.push({role,time,code});
          if(p.throwOn===code){p.throwOn=null;throw Error("synchronous write error")}
          if(p.failOn===code){p.failOn=null;return Promise.reject(Error("write error"))}
          if(p.holdOn===code){p.holdOn=null;return new Promise(resolve=>p.finish=resolve)}
          return Promise.resolve();
        }
      }}}
    };
    if(role==="A")p.readable={getReader:()=>({
      read:()=>new Promise(resolve=>reader=resolve),cancel(){reader?.({done:true});reader=null},releaseLock(){}
    })};
    return p;
  }
  const A=port("A"),B=port("B");
  const document={hidden:false,body:new Element(),getElementById:id=>b[id],createElement:()=>new Element(),
    querySelector:()=>new Element(),addEventListener(k,fn){(listeners[k]??=[]).push(fn)}};
  const ctx=vm.createContext({document,window:{addEventListener(){},confirm:()=>true},location:{protocol:"file:",hostname:""},
    navigator:{serial:{requestPort:async()=>selected,getPorts:async()=>[A,B]}},
    performance:{now:()=>time},setInterval(fn,ms){return timers.push({fn,ms,at:time+ms})},
    clearInterval(id){timers[id-1].off=true},setTimeout(fn){fn();return 0},
    Option:class{constructor(title,value){this.value=value}},
    fetch(){throw Error("Unexpected HTTP")}
  });
  for(const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g))vm.runInContext(m[1],ctx);
  const [a]=panels;
  function key(key,repeat=false){
    for(const cb of listeners.keydown)cb({key,repeat,code:key===" "?"Space":"",target:b.pairFire,preventDefault(){}});
  }
  function hide(){document.hidden=true;for(const cb of listeners.visibilitychange)cb()}
  async function advance(ms){
    const end=time+ms;
    while(time<end){
      time=Math.min(end,time+20);
      if(time%100===0)sendStatus();
      await flush();
      for(const t of timers)if(!t.off&&time>=t.at){
        t.at=time+t.ms;t.fn();
      }
      await flush();
    }
  }
  async function status(n,options={}){
    stage=n;
    if(options.flags!=null)flags=options.flags;
    if(options.fault!=null)fault=options.fault;
    if(options.age!=null)rxAge=options.age;
    if(options.cycles!=null)cycles=options.cycles;
    if("switches" in options)switches=options.switches;
    sendStatus();await flush();
  }
  const commands=()=>writes.filter(e=>e.role==="B"&&e.code!=="P").map(e=>e.code).join("");
  const count=code=>writes.filter(x=>x.code===code).length;
  async function approve(task){
    await flush();
    assert.equal(b.approveBox.hidden,false);
    b.approveYes.onclick();await task;
    assert.equal(b.approveBox.hidden,true);
  }
  async function connect({rack=true,target=true,format="frame",baud="9600"}={}){
    await flush();
    if(rack){
      selected=A;await a.quickBind.onclick();await a.acceptPort.onclick();
      await a.connect.onclick();await flush();await status(0);
    }
    a.viewB.onclick();
    if(target){
      selected=B;await b.quickBind.onclick();await b.acceptPort.onclick();
      b.format.value=format;b.format.onchange();b.targetBaud.value=baud;b.targetBaud.onchange();
      if(rack)await approve(b.connect.onclick());else await b.connect.onclick();
    }
    await advance(220);b.viewL.onclick();
    assert.equal(b.manualMode["aria-pressed"],"true");
    b.dualMode.onclick();assert.equal(b.dualMode["aria-pressed"],"true");
    assert(b.startRound.disabled);
  }
  async function begin(goal){
    b.goal.value=goal;b.goal.onchange();
    b.calibrated.checked=true;b.calibrated.onchange();
    assert(!b.startRound.disabled,b.matchHint.textContent);
    const before=count("up");
    await b.startRound.onclick();await flush();
    assert.equal(count("up"),before);
    assert(b.launched.hidden&&b.launched.disabled&&b.viewA.disabled);
    assert(!b.pairGates.hidden&&b.singleGates.hidden);
    assert.equal(b.pairG1.textContent,"允许");
    assert.equal(b.pairG2.textContent,"关闭");
    assert(!b.pairLoad.disabled&&b.pairFire.disabled,b.matchHint.textContent);
  }
  async function prepare(){
    const before=count("up");
    b.pairLoad.onclick();await advance(480);b.pairLoad.onclick();
    assert.equal(count("up"),before);
    await advance(40);await b.pairLoad.onclick();await flush();
    assert.equal(count("up"),before+1);
    await status(2);await advance(100);assert(b.pairFire.disabled);
    await status(6);await advance(100);
    assert(!b.pairFire.disabled,b.matchHint.textContent);
    assert.equal(b.pairG1.textContent,"关闭");
    assert.equal(b.pairG2.textContent,"允许");
  }
  async function arm(){
    await prepare();
    const n=count("release");
    b.pairFire.onclick();await advance(520);
    assert.equal(count("release"),n);
    assert.match(b.matchHint.textContent,/再次按 2/);
  }
  async function cycle(){
    await status(7);await advance(80);await status(0,{cycles:cycles+1});await advance(220);
    assert.match(b.pairObservation.textContent,/释放流程结束/);
  }
  return {a,b,A,B,writes,key,advance,status,connect,begin,prepare,arm,cycle,commands,count,hide,approve,
    freeze(){freeze=true},currentTime:()=>time};
}
async function started(goal){
  const h=fixture();await h.connect();
  assert.equal(h.commands(),"DE");await h.begin(goal);
  assert.equal(h.commands(),"DE"+(goal==="out"?"":goal));return h;
}
(async()=>{
  for(const opts of [{rack:false},{target:false},{format:"byte"},{baud:"19200"}]){
    const h=fixture();await h.connect(opts);
    h.b.calibrated.checked=true;await h.b.startRound.onclick();
    assert(h.b.pairPanel.hidden&&h.b.startRound.disabled,"missing channel or wrong protocol");
    if(opts.format||opts.baud){
      assert.equal(h.commands(),"DE");
      assert.match(h.b.pairTarget.textContent,/六字节 SUM8、9600/);
      h.b.manualMode.onclick();assert(!h.b.startRound.disabled);
      h.b.goal.value="1";await h.approve(h.b.startRound.onclick());await h.b.launched.onclick();
      assert.equal(h.commands(),"DE1F");assert(!h.count("up")&&!h.count("release"));
    }
  }
  for(const goal of ["0","1","2","3","out"]){
    const h=await started(goal),{b,A,B}=h;
    const motion=goal==="1"||goal==="2";
    await h.arm();
    const prev=h.commands(),n=h.writes.length;
    A.holdOn="release";
    if(motion)B.holdOn="F";
    const pending=b.pairFire.onclick();
    const batch=h.writes.slice(n);
    assert.deepEqual(batch.map(x=>x.code),motion?["release","F"]:["release"],"both writes start in same call");
    assert(batch.every(x=>x.time===h.currentTime()));
    assert.equal(h.commands(),prev+(motion?"F":""));
    b.pairFire.onclick();b.launched.onclick();b.observed.onclick();h.key("2");
    assert.equal(h.writes.length,n+batch.length);
    if(motion)B.finish();
    A.finish();await pending;await flush();
    assert.match(b.roundNote.textContent,/释放请求 1.*目视出镖 0/);
    assert.match(b.rackWrite.textContent,/本机写完/);
    assert.match(b.targetWrite.textContent,motion?/本机写完/:/无需发送/);
    if(motion)assert.match(b.pairSkew.textContent,/0\.0 ms/);
    await h.cycle();
    assert.match(b.pairObservation.textContent,/待核实/);
    assert.equal(h.commands(),prev+(motion?"F":""));
    await b.observed.onclick();await b.observed.onclick();
    assert.match(b.roundNote.textContent,/目视出镖 1.*待判 1/);
    if(motion){
      if(goal==="2")await h.advance(1000);
      assert(b.hit.disabled,"no hit while potentially braking");await b.hit.onclick();
      assert.equal(h.commands(),prev+"F");
      await h.advance(750);
    }
    await b.hit.onclick();await b.hit.onclick();
    assert.match(b.roundNote.textContent,/命中 1.*待判 0/);
    assert.equal(h.commands(),prev+(motion?"FF":goal==="0"?"F":""));
    if(motion){
      assert(b.pairLoad.disabled);
      await b.resumeMotion.onclick();assert(!b.pairLoad.disabled);
      assert.equal(h.commands(),prev+"FF");
    }
    if(goal==="out"){
      b.goal.value="2";b.goal.onchange();
      assert(!b.swap.disabled&&b.pairLoad.disabled);
      await b.swap.onclick();await b.swap.onclick();assert.equal(h.commands(),"DE2");
      assert(b.swap.hidden);
    }
    await b.endRound.onclick();await flush();
    assert(b.pairPanel.hidden&&b.startRound.disabled);
    assert.equal(h.commands().at(-1),"D");assert(h.count("stop")>=1);
    b.manualMode.onclick();assert.equal(b.manualMode["aria-pressed"],"true");
    assert.equal(b.launched.hidden,false);
  }
  {
    const h=fixture(),{b}=h;await h.connect();
    b.goTarget.onclick();
    await b.commands.children.find(x=>x.dataset.key==="0").onclick();
    b.viewL.onclick();
    assert(b.calibrated.disabled&&b.startRound.disabled);
    assert.match(b.matchHint.textContent,/切至 M3/);
    b.goTarget.onclick();
    await b.commands.children.find(x=>x.dataset.key==="3").onclick();
    b.viewL.onclick();
    assert(!b.calibrated.disabled&&b.startRound.disabled);
    await h.begin("1");
    assert.equal(h.commands(),"DE031");
  }
  {
    const h=fixture(),{b}=h;await h.connect();
    b.manualMode.onclick();b.goal.value="1";
    const ask=b.startRound.onclick();await h.advance(2000);
    assert(!b.approveBox.hidden&&b.startRound.disabled&&b.viewA.disabled);
    assert(h.count("down")>30&&h.count("P")>50,"both streams run while awaiting confirmation");
    h.key("Escape");await ask;assert.equal(h.commands(),"DE");
    const again=b.startRound.onclick();await h.advance(100);
    h.key(" ");await again;await flush();assert.equal(h.commands(),"DED");
    assert(b.approveBox.hidden&&b.events.hidden);
    b.approveYes.onclick();await h.advance(100);assert.equal(h.commands(),"DED");
  }
  {
    const h=await started("1"),{b}=h;
    await h.arm();h.key("Escape");h.key("2",true);await h.advance(600);
    assert.equal(h.count("release"),0);
    h.key("2");await h.advance(4020);h.key("2");await flush();
    assert.equal(h.count("release"),0,"expired confirmation");
    h.key("0");await flush();await h.status(0);await h.advance(220);
    assert.equal(h.commands(),"DE1");assert(!b.pairLoad.disabled);
    await h.arm();h.key("2");await flush();
    assert.equal(h.commands(),"DE1F");
    await h.cycle();await b.observed.onclick();await b.miss.onclick();
    assert(b.pairLoad.disabled&&b.resumeMotion.disabled);
    await h.advance(9800);assert(!b.resumeMotion.disabled);
    await b.resumeMotion.onclick();assert.equal(h.commands(),"DE1F");
    await h.arm();await b.pairFire.onclick();await h.cycle();
    await b.observed.onclick();await h.advance(9600);
    assert.match(b.hit.textContent,/目视命中/);
    await b.hit.onclick();assert.equal(h.commands(),"DE1FF","never send a late recovery F");
    await h.advance(200);await b.resumeMotion.onclick();
    assert(!b.pairLoad.disabled);
  }
  for(const role of ["A","B"]){
    const h=await started("2"),{b}=h;
    await h.arm();h[role].capacity=0;await b.pairFire.onclick();
    assert.match(b.matchHint.textContent,/串口忙/);
    h[role].capacity=1;await h.advance(400);
    assert(!h.count("release")&&!h.count("F"),"no deferred writes");
    b.pairFire.onclick();assert(!h.count("release"));
    h.key(" ");await flush();assert(b.pairPanel.hidden&&h.count("stop")&&h.commands()==="DE2D");
    h.key("2");await h.advance(600);h.key("2");assert(!h.count("release"));
  }
  {
    const h=await started("2"),{b}=h;
    await h.arm();await h.status(6,{switches:9});await h.advance(100);
    assert(b.pairFire.disabled);assert.equal(b.pairG2.textContent,"关闭");
    await h.status(6,{switches:null});await h.advance(120);
    assert(!b.pairFire.disabled);
    b.pairFire.onclick();assert(!h.count("release")&&!h.count("F"),"lost switch invalidates confirmation");
    await h.advance(520);await b.pairFire.onclick();assert.equal(h.count("F"),1);
  }
  for(const role of ["A","B"]){
    const h=await started("1"),{b}=h;
    await h.arm();
    h[role].holdOn=role==="A"?"up":"P";
    await h.advance(100);
    await b.pairFire.onclick();
    assert.match(b.matchHint.textContent,/串口忙/);
    h[role].finish();await h.advance(120);
    assert(!h.count("F")&&!h.count("release"),role+" heartbeat must never queue a dual action");
    b.pairFire.onclick();await h.advance(540);
    assert(!h.count("F")&&!h.count("release"),"requires a fresh confirmation");
    await b.pairFire.onclick();assert.equal(h.count("F"),1);
  }
  {
    const h=await started("1"),{b,B}=h;
    await h.arm();B.holdOn="F";
    const request=b.pairFire.onclick();
    await h.advance(1200);
    assert(b.pairPanel.hidden&&b.startRound.disabled);
    assert(h.count("stop"));assert.equal(h.count("F"),1);
    assert(!b.viewB.disabled,"stalled stop should not lock disconnect");
    assert.match(b.report.textContent,/停机未确认/);
    b.viewB.onclick();
    const disconnect=b.connect.onclick();await h.advance(800);await disconnect;
    assert.equal(b.connect.textContent,"连接电脑蓝牙");
    await h.approve(b.connect.onclick());await h.advance(220);
    const after=h.commands();
    B.finish();await request;await h.advance(260);
    assert.equal(h.commands(),after,"late stop or F cannot write into a new session");
    assert.equal(h.count("F"),1);
  }
  {
    const h=await started("1"),{b}=h;
    await h.arm();await b.pairFire.onclick();await h.cycle();await b.observed.onclick();
    await h.advance(600);await b.recordOnly.onclick();
    assert.equal(h.commands(),"DE1F");
    assert.match(b.roundNote.textContent,/命中 1/);
    assert(b.resumeMotion.disabled);
    await h.advance(9200);await b.resumeMotion.onclick();
    assert(!b.pairLoad.disabled);assert.equal(h.commands(),"DE1F");
  }
  {
    const h=await started("0"),{b}=h;
    await h.arm();await b.pairFire.onclick();await h.cycle();await b.observed.onclick();
    await b.recordOnly.onclick();assert.equal(h.commands(),"DE0");
    assert.match(b.roundNote.textContent,/命中 1/);
  }
  for(const mode of ["fault","age","manual","offline","unarmed","stale","disconnectA","disconnectB","hide","stop","d","heartbeat"]){
    const h=await started("1"),{a,b,A,B}=h;
    await h.arm();
    switch(mode){
      case "fault":await h.status(8,{fault:2});break;
      case "age":await h.status(6,{age:300});break;
      case "manual":await h.status(6,{flags:11});break;
      case "offline":await h.status(6,{flags:2});break;
      case "unarmed":await h.status(6,{flags:1});break;
      case "stale":h.freeze();await h.advance(700);break;
      case "disconnectA":A.disconnect({target:A});break;
      case "disconnectB":B.disconnect({target:B});break;
      case "hide":h.hide();break;
      case "stop":await b.stop.onclick();break;
      case "d":h.key("d");break;
      case "heartbeat":B.failOn="P";await h.advance(40);break;
    }
    await flush();await flush();
    assert(b.pairPanel.hidden&&b.startRound.disabled,mode);
    b.pairFire.onclick();h.key("2");
    assert(!h.count("release")&&!h.count("F"),mode);
    if(mode!=="disconnectB")assert.equal(h.commands().at(-1),"D",mode);
    if(mode!=="disconnectA")assert(h.count("stop"),mode);
    if(mode==="disconnectB"){
      await b.goTarget.onclick();await h.approve(b.connect.onclick());await h.advance(220);
      assert.equal(h.commands(),"DE1DE");assert(a.load.disabled);
    }
  }
  for(const mode of ["syncA","failA","failB","timeoutA","timeoutB","stopPending"]){
    const h=await started("2"),{b,A,B}=h;
    await h.arm();
    if(mode==="syncA")A.throwOn="release";
    if(mode==="failA")A.failOn="release";
    if(mode==="failB")B.failOn="F";
    if(mode==="timeoutA")A.holdOn="release";
    if(mode==="timeoutB"||mode==="stopPending")B.holdOn="F";
    const pending=b.pairFire.onclick();await flush();
    if(mode==="stopPending")h.key(" ");
    if(mode.startsWith("timeout"))await h.advance(420);
    await flush();
    assert(b.pairPanel.hidden&&b.startRound.disabled,mode);
    const note=b.roundNote.textContent;
    A.finish?.();B.finish?.();await pending;await flush();await h.advance(300);
    assert.equal(b.roundNote.textContent,note);
    assert.equal(h.count("F"),mode==="syncA"?0:1,mode);
    assert.equal(h.commands().at(-1),"D",mode);assert(h.count("stop"),mode);
    assert.match(note,/待核实/);
  }
  {
    const h=await started("3"),{b}=h;
    for(let n=1;n<=4;n++){
      await h.arm();await b.pairFire.onclick();await h.cycle();
      await b.observed.onclick();await b.miss.onclick();
      assert.match(b.roundNote.textContent,new RegExp("目视出镖 "+n));
    }
    assert(b.pairLoad.disabled&&b.pairFire.disabled);
    assert.equal(h.commands(),"DE3");
  }
  {
    const h=await started("2"),{b}=h;
    await h.arm();await b.pairFire.onclick();await b.uncertain.onclick();
    assert(b.pairPanel.hidden);assert.match(b.roundNote.textContent,/目视出镖 0.*待核实/);
  }
  console.log("PASS: packaged dual SPP, 5 goals, concurrent writes, observation, guard times, faults, stops, no replay");
})().catch(e=>{console.error(e);process.exitCode=1});
