// Deterministic event tests, seconds since the start of the local round.
const fs=require("node:fs"),vm=require("node:vm"),assert=require("node:assert/strict");
const source=fs.readFileSync(__dirname+"/app.js","utf8");
const goal={value:"3"};
const ctx=vm.createContext({$:()=>goal});
vm.runInContext(source.slice(source.indexOf("function matchView"),source.indexOf("function matchReady")),ctx);
function session(mode){
  goal.value=mode;
  const g={shots:0,hits:0,pending:0,blind:0,lastShot:-1,returned:false};
  ctx.setGoal(g,mode,0);
  const event=(id,t,expected)=>assert.equal(ctx.applyEvent(g,id,t),expected,id+" at "+t);
  return {g,event};
}
{
  const {event}=session("3");
  event("hit",0,false);
  for(let i=0;i<4;i++)event("launched",900+i,null);
  event("launched",904,false);event("hit",905,null);event("hit",906.99,false);
  event("hit",907,null);
}
{
  const {event}=session("0");
  event("launched",39,null);event("hit",40,"F");event("hit",42,false);
  event("launched",43,null);event("miss",45,null);event("hit",46,false);
  event("home",78,"3");event("launched",79,false);
}
for(const mode of ["1","2"]){
  const {event}=session(mode);
  event("launched",39,"F");
  if(mode==="2")event("hit",40.19,false);
  event("miss",41,null);event("resumeMotion",48.99,false);
  event("resumeMotion",49,"F");event("resumeMotion",49.5,false);
  event("launched",50,"F");event("hit",53,"F");event("miss",54,false);
  event("resumeMotion",60,false);event("launched",68,"F");
}
{
  const {event}=session("out");goal.value="1";
  event("swap",39,false);event("launched",40,null);event("hit",41,null);
  event("swap",42,"1");event("swap",43,false);event("launched",900,"F");
}
{
  const {g,event}=session("1");
  event("miss",0,false);event("launched",1,"F");event("miss",1.5,null);
  event("miss",2,false);event("hit",2,false);
  assert.equal(g.hits,0);assert.equal(g.pending,0);
  event("resumeMotion",11,"F");
}
console.log("PASS: manual duration, four-dart limit, M0-M3, outpost switch, visual hits and misses");
