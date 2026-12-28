// Offline tests. No HTTP, Bluetooth or native serial access.
const fs=require('node:fs'), vm=require('node:vm'), assert=require('node:assert/strict');
const source=fs.readFileSync('app.js','utf8').split('return {\n  role,init,summary')[0].replace('function createSession(role,root,host){','const role="B",root=document;');
const elements={},events=[],writes=[];
let time=0;
const ctx=vm.createContext({
 document:{hidden:false,getElementById:id=>elements[id]??={},addEventListener(){}},
 window:{addEventListener(){},confirm:()=>true},performance:{now:()=>time},
 setInterval(){},clearInterval(){},location:{protocol:"http:",hostname:"127.0.0.1"},devicesData:require("./devices.json").devices,
 navigator:{serial:{requestPort:async()=>({open:async()=>{},addEventListener(){},
 writable:{getWriter:()=>({write:async bytes=>writes.push([...bytes]),releaseLock(){}})},close:async()=>{}})}},events
});
const run=code=>vm.runInContext(code,ctx);
run(source);
run(`render=()=>{};log=()=>{};display=()=>{};record=()=>{};
api=async(path,body)=>{events.push([path,body]);return {ok:true}};
poll=()=>{}; d=devicesData[0];service=sim=owner=true;activePort=$("port").value="mock";
stamp=0;s={connected:true,port:"mock",host:{switch_right:1,estop:false,firing:false},
 board:{online:true,age_s:0.05,armed:true,manual_mode:false,auto_fault:0,auto_state:6,estop:false},can_fire:true};
const sample=JSON.stringify(s);`);
assert.equal(run('allowed("2")'),true);
run('sim=false');
assert.equal(run('allowed("2")'),true);
run('sim=true');
for(const field of ['board.age_s=1.5','board.armed=false','board.manual_mode=true','board.online=false',
 'board.estop=true','host.estop=true','host.firing=true','host.switch_right=2','board.auto_state=8',
 'board.auto_fault=11','can_fire=undefined','connected=false','board=null','port="other"']){
  assert.equal(run('s=JSON.parse(sample);s.'+field+';allowed("2")'),false,field);
}
run('s=JSON.parse(sample);key("2")');time=499;run('key("2")');assert.equal(events.length,0);
time=500;run('key("2")');assert.equal(events.length,1);assert.equal(events[0][1].key,"2");
const checks=[0x35,0x36,0x37,0x38,0x4a,0x49,0x4b,0x55];
(async()=>{
 await new Promise(resolve=>setImmediate(resolve));
 for(const [i,ch] of [..."0123EDFP"].entries()){
   const n=ch.charCodeAt(0);
   assert.deepEqual([...run('targetBytes("'+ch+'",true)')],[165,90,6,n,checks[i],13]);
   assert.deepEqual([...run('targetBytes("'+ch+'",false)')],[n]);
 }
 ctx.awaitPort=await ctx.navigator.serial.requestPort();
 await run('d=devicesData[1];bindings.B=awaitPort;owner=false;activePort=$("port").value="@serial";$("format").value="byte";openSerial()');
 assert.deepEqual(writes,[[68]]);
 time+=100;await run("targetPulseTick(targetPulse)");
 assert.deepEqual(writes,[[68],[69]]);
 await run('targetCommand(d.commands[6])');
 assert.deepEqual(writes,[[68],[69]]);
 await run('targetCommand(d.commands[1])');
 await run('targetCommand(d.commands[6])');
 time+=99;
 await run('targetCommand(d.commands[6])');
 assert.deepEqual(writes,[[68],[69],[49],[70]]);
 time+=1;
 await run('targetCommand(d.commands[6])');
 assert.deepEqual(writes,[[68],[69],[49],[70],[70]]);
 await run('disconnect()');
 assert.deepEqual(writes,[[68],[69],[49],[70],[70],[68]]);
 assert.equal(run("selectedMode"),null);
 console.log("PASS: state gates, confirmation delay, 16 encodings, mode required, F at 99/100ms, D clears mode");
})().catch(e=>{console.error(e);process.exitCode=1});
