// Deterministic base-target tests. Neither the browser nor a physical port is used.
const fs=require("node:fs"),path=require("node:path"),vm=require("node:vm");
const assert=require("node:assert/strict");
const source=fs.readFileSync(path.join(__dirname,"app.js"),"utf8")
  .split("return {\n  role,init,summary")[0]
  .replace("function createSession(role,root,host){",'const role="B",root=document;');
const next=()=>new Promise(resolve=>setImmediate(resolve));
const profile=require("./devices.json").devices.find(d=>d.id==="B");
function harness({full=false,baud=9600}={}){
  let time=0,release,hang=false,fail=false,desired=1;
  const timers=new Map(),writes=[],elements={},logs=[],opens=[],events={};
  const port={
    async open(options){opens.push(options.baudRate)},
    async close(){},
    addEventListener(name,fn){events[name]=fn},
    writable:{getWriter:()=>({
      get desiredSize(){return desired},
      async write(bytes){
        writes.push([...bytes]);
        if(fail)throw Error("simulated write error");
        if(hang)await new Promise(resolve=>release=resolve);
      },
      releaseLock(){}
    })}
  };
  const c=vm.createContext({
    profile,port,logs,document:{hidden:false,getElementById:id=>elements[id]??={},addEventListener(){}},
    window:{confirm:()=>true,addEventListener(){}},location:{protocol:"file:",hostname:""},
    navigator:{serial:{requestPort(){throw Error("No native ports")},getPorts:async()=>[port]}},
    performance:{now:()=>time},
    setInterval(fn,ms){const id=Symbol();timers.set(id,{fn,ms});return id},
    clearInterval(id){timers.delete(id)}
  });
  const run=s=>vm.runInContext(s,c);
  run(source);
  run(`render=display=record=()=>{};log=(s)=>logs.push(s);
    d=profile;bindings.B=port;activePort=$("port").value="@serial";
    $("format").value="${full?"frame":"byte"}";$("targetBaud").value="${baud}";`);
  return {
    run,writes,opens,timers,logs,
    tick(ms){time+=ms;run("serialSnapshot()");return Promise.all([...timers.values()].map(t=>t.fn()))},
    hold(){hang=true},resume(){hang=false;release()},fail(){fail=true},
    backpressure(value){desired=value},
    lost(){events.disconnect({target:port})},
    press(ch){return run('targetCommand(d.commands.find(cmd=>cmd.key==="'+ch+'"))')}
  };
}
(async()=>{
  for(const [full,baud,period] of [[false,9600,5],[true,9600,8],[true,19200,5]]){
    const h=harness({full,baud});
    const encode=ch=>{
      const b=ch.charCodeAt(0);
      return full?[165,90,6,b,(261+b)&255,13]:[b];
    };
    await h.run("openSerial()");
    assert.deepEqual(h.opens,[baud]);
    assert.deepEqual(h.writes,[encode("D")]);
    await h.press("1");assert.deepEqual(h.writes,[encode("D")]);
    assert.equal(h.timers.size,1);
    const pulse=[...h.timers.values()][0];
    assert.equal(pulse.ms,period);
    for(let i=0;i<220;i++)await h.tick(period);
    assert.equal(h.writes.length,221);
    const enableSlot=Math.ceil(100/period);
    assert.deepEqual(h.writes[enableSlot],encode("E"));
    assert(h.writes.slice(1).every((packet,i)=>packet.join()===encode(i+1===enableSlot?"E":"P").join()));
    assert(Math.abs(h.run("targetPulse.mean")-period)<0.1);
    assert.equal(h.run("targetPulse.longest"),2*period,"enable takes one heartbeat slot");
    assert(h.logs.length<7,"heartbeats must not flood the log");
    await h.press("P");assert.equal(h.writes.length,221);
    for(const ch of "0123"){
      await h.press(ch);assert.deepEqual(h.writes.at(-1),encode(ch));
    }
    await h.press("D");assert.equal(h.run("selectedMode"),null);
    await h.tick(period);assert.deepEqual(h.writes.slice(-2),[encode("D"),encode("P")]);
    await h.run("startTarget()");assert.equal(h.timers.size,1);
    assert.equal(h.writes.filter(w=>w.join()===encode("E").join()).length,1);
    await h.run("disconnect()");
    assert.equal(h.timers.size,0);assert.deepEqual(h.writes.at(-1),encode("D"));
    await h.run("openSerial()");
    const count=h.writes.length;
    await pulse.fn();assert.equal(h.writes.length,count,"expired timer");
    assert.deepEqual(h.writes.at(-1),encode("D"));
    h.run("document.hidden=true;suspend()");await next();
    assert.equal(h.timers.size,0);
    assert.deepEqual(h.writes.at(-1),encode("D"));
    h.run("document.hidden=false");await h.tick(500);
    assert.equal(h.writes.length,count+1,"no hidden resume");
  }
  {
    const h=harness({full:true,baud:9600});
    await h.run("openSerial()");await h.tick(104);
    await h.press("D");
    assert.equal(h.run("needsTargetEnable()"),true);
    assert.equal(h.run('view="L";matchReady()'),false);
    h.run('view="B"');
    for(const key of "0123F")await h.press(key);
    assert.deepEqual(h.writes.map(packet=>packet[3]),[68,69,68],"no implicit enable via mode after D");
    await h.press("E");
    assert.equal(h.run("needsTargetEnable()"),false);
    await h.press("1");
    assert.deepEqual(h.writes.map(packet=>packet[3]),[68,69,68,69,49]);
    await h.run("disconnect()");
  }
  {
    const h=harness();
    await h.run("openSerial()");
    await h.tick(100);h.backpressure(0);await h.tick(5);assert.deepEqual(h.writes,[[68],[69]]);
    h.backpressure(1);h.hold();
    const pending=h.tick(5);await next();
    for(let i=0;i<15;i++)await h.tick(5);
    assert.deepEqual(h.writes,[[68],[69],[80]]);
    const mode=h.press("1");
    const stop=h.run("stop()");
    h.resume();await Promise.all([pending,mode,stop]);
    assert.deepEqual(h.writes,[[68],[69],[80],[68]],"D cancels queued mode");
    h.lost();await next();await h.tick(10);
    assert.equal(h.timers.size,0);assert.equal(h.writes.length,4);
  }
  {
    const h=harness();
    await h.run("openSerial()");h.fail();await h.tick(5);await h.tick(5);
    assert.equal(h.run("blocked"),true);
    assert.deepEqual(h.writes,[[68],[80]],"no retry after error");
  }
  {
    const h=harness();
    h.run(`location.protocol="http:";location.hostname="127.0.0.1";
      activePort=$("port").value="SIM-B";service=owner=true;stamp=0;
      s={port:"SIM-B",profile:"B",online:true,connected:true,can_send:false};
      api=async(path,body)=>{logs.push(body.hex);return {ok:true}}`);
    await h.run("startTarget()");await h.tick(5);
    assert(!h.logs.includes("44")&&!h.logs.includes("45")&&!h.logs.includes("50"));
    h.run("s.can_send=true");await h.tick(5);
    assert(h.logs.includes("50")&&!h.logs.includes("45"),"no delayed enable");
  }

  for(const action of ["D","disconnect","suspend","lost","stalled","denied"]){
    const h=harness();
    await h.run("openSerial()");await h.tick(5);
    if(action==="D")await h.press("D");
    if(action==="disconnect")await h.run("disconnect()");
    if(action==="suspend"){h.run("document.hidden=true;suspend()");await next()}
    if(action==="lost"){h.lost();await next()}
    if(action==="denied"){h.run("blocked=true");await h.tick(10);h.run("blocked=false")}
    await h.tick(action==="stalled"?800:110);await h.tick(5);
    assert(!h.writes.some(w=>w[0]===69),action+" cancels auto E");
  }
  {
    const h=harness();
    await h.run("openSerial()");h.fail();await h.tick(100);await h.tick(5);
    assert.deepEqual(h.writes,[[68],[69]],"never retry E after failed write");
    assert.equal(h.run("blocked"),true);
  }
  console.log("PASS: D then one E, P cadence/pressure, manual modes, reconnect, cancellation and authorization");
})().catch(e=>{console.error(e);process.exitCode=1});
