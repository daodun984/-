"use strict";
// Each panel owns its DOM, timers, serial streams and event history.
const bindings={A:null,B:null},portLabels=new WeakMap(),sessions={};
let portNumber=0,foreground="B";
function canVisit(id){
  const dest=id==="L"?"B":id;
  return !!sessions[dest]?.ready() && Object.values(sessions).every(p=>p.canLeave(dest));
}
function syncSessions(){
  for(const p of Object.values(sessions))if(p.ready())p.summary();
}
// Start Web Serial writes in this task. The promise marks local completion only.
function writeSerial(w,bytes,trace){
  if(trace)trace.start=performance.now();
  try{
    const result=w.write(bytes);
    if(!trace)return Promise.resolve(result);
    return Promise.resolve(result).then(()=>{
      trace.end=performance.now();
    },e=>{
      trace.end=performance.now();trace.error=e.message||String(e);throw e;
    });
  }catch(e){
    if(trace){trace.end=performance.now();trace.error=e.message||String(e)}
    return Promise.reject(e);
  }
}
function pressured(w){return !w||w.desiredSize===null||w.desiredSize<=0}
function createSession(role,root,host){
const $=id=>root.getElementById(id);
const phases=["待机","平台下降","平台上升","拉弦","扳机扣紧","回程","等待确认","释放中","故障停机"];
const enums="IDLE PREPARE FEED_UP LOAD COCK RETURN_HOME WAIT_RELEASE RELEASE FAULT".split(" ");
const faults=["无自动流程故障","电机、yaw 反馈或零位未就绪","反馈数据非法","自动配置非法","阶段超时","保持、扣紧或释放条件丢失","运行中启动编号异常变化","电机行程越界","跟踪误差（旧码）","双机同步差（旧码）","单程运动超时未收敛","运动调度间隔超过 20 ms","自动中断，需人工复位并确认零位","执行器输出失败，请检查舵机 PWM 并人工复位"];
// RM2027 蓝牙自动分支的直连控制：17 字节 CTRL 帧 + 本页主机状态机。
const RACK_SW_UP=1,RACK_SW_DOWN=2;
function rackCrc16(bytes){
  let crc=0xFFFF;
  for(const byte of bytes){
    crc^=byte<<8;
    for(let bit=0;bit<8;bit++)crc=((crc&0x8000)?((crc<<1)^0x1021):(crc<<1))&0xFFFF;
  }
  return crc;
}
function encodeRackCtrl(seq,state){
  const out=new Uint8Array(17);
  out[0]=0xAA;out[1]=0x55;out[2]=0x01;out[3]=seq&0xFF;
  const l1=(state.rockerL1|0)&0xFFFF;
  out[10]=l1&0xFF;out[11]=(l1>>8)&0xFF;
  out[14]=(state.switchRight&3)|((state.switchLeft&3)<<2)|(state.estop?0x10:0);
  const crc=rackCrc16(out.subarray(0,15));
  out[15]=crc&0xFF;out[16]=(crc>>8)&0xFF;
  return out;
}
function createRackHost(){
  return {
    switchRight:RACK_SW_DOWN,switchLeft:RACK_SW_DOWN,rockerL1:0,estop:false,
    firePulseUntil:0,boardStatus:null,statusAt:-Infinity,sawReleaseStage:false,sessionShots:0,
    lastAction:"已就绪（待机）：按 [1] 开始自动上弹，上弹完毕后按 [2] 发射，空格急停",
    triggerEstop(reason="手动急停"){
      this.estop=true;this.switchRight=this.switchLeft=RACK_SW_DOWN;this.rockerL1=0;
      this.firePulseUntil=0;this.sawReleaseStage=false;
      this.lastAction="E-STOP（"+reason+"）已请求急停。请核对板端回报，按 [0] 解除软件急停。";
    },
    cancelToIdle(reason="已取消并回到待机"){
      this.estop=false;this.switchRight=this.switchLeft=RACK_SW_DOWN;this.rockerL1=0;
      this.firePulseUntil=0;this.sawReleaseStage=false;this.lastAction=reason;
    },
    onBoardStatus(st,t){
      const prev=this.boardStatus;this.boardStatus=st;this.statusAt=t;
      if(!st)return;
      if(st.auto_state===8||st.auto_fault){
        this.switchRight=this.switchLeft=RACK_SW_DOWN;this.rockerL1=0;
        this.firePulseUntil=0;this.sawReleaseStage=false;
        this.lastAction="C 板故障 "+(faults[st.auto_fault]??("故障码 "+st.auto_fault))+"。请停机卸除储能，人工复位并确认零位。";
        return;
      }
      if(!st.online||!st.armed||st.estop||st.manual_mode){
        if(this.switchRight!==RACK_SW_DOWN&&!this.estop)this.cancelToIdle("C 板未就绪，已回下档，等待新的待机回报。");
        return;
      }
      if(st.auto_state===7&&this.switchRight===RACK_SW_UP)this.sawReleaseStage=true;
      if(this.sawReleaseStage&&st.auto_state===0){
        this.sawReleaseStage=false;this.sessionShots++;
        this.switchRight=this.switchLeft=RACK_SW_DOWN;this.rockerL1=0;this.firePulseUntil=0;
        this.lastAction="释放流程结束（本次累计 "+this.sessionShots+" 次），实物出镖需目视核实。";
        return;
      }
      if(prev&&prev.auto_state!==6&&st.auto_state===6)this.lastAction="板端已到等待确认阶段。人工释放仍需许可和二次确认。";
    },
    tick(t){if(this.rockerL1&&t>=this.firePulseUntil)this.rockerL1=0;},
    ready(t){
      const st=this.boardStatus;
      return !!(st&&st.online&&st.armed&&!st.manual_mode&&!st.estop&&!this.estop&&
        !st.auto_fault&&st.auto_state!==8&&t-this.statusAt<=1500);
    },
    canLoad(t){
      const st=this.boardStatus;
      return !!(this.ready(t)&&st.auto_state===0&&this.switchRight===st.switch_right&&this.switchRight===RACK_SW_DOWN);
    },
    canFire(t){
      const st=this.boardStatus;
      return !!(this.ready(t)&&st.auto_state===6&&!this.rockerL1&&st.switch_enabled&&
        this.switchRight===RACK_SW_UP&&st.switch_right===RACK_SW_UP&&
        this.switchLeft===RACK_SW_UP&&st.switch_left===RACK_SW_UP);
    },
    handleKey(ch,t){
      if(ch===" "||ch==="x"||ch==="X"){this.triggerEstop("手动急停");return true;}
      if(ch==="0"){this.cancelToIdle("已请求下档并解除软件急停。故障锁定时需人工确认零位。");return true;}
      const st=this.boardStatus;
      if(!st){this.lastAction="尚未收到 C 板状态帧，请先确认蓝牙连接和 C 板已运行";return false;}
      if(st.manual_mode){this.lastAction="C 板报告手动模式，请烧录蓝牙自动固件（DART_CONTROL_MODE=2）。";return false;}
      if(st.auto_state===8||st.auto_fault){this.lastAction="板端故障锁定。请先人工复位并确认零位，等待板端恢复待机。";return false;}
      if(this.estop||st.estop){this.lastAction="当前处于急停状态，请按 [0] 并等待板端解除急停。";return false;}
      if(!this.ready(t)){this.lastAction="板端未就绪或状态帧超时，请等待新的有效回报。";return false;}
      if(ch==="1"){
        if([1,2,3,4,5,7].includes(st.auto_state)){this.lastAction="当前正在执行，请等待完成";return false;}
        if(st.auto_state===6){this.lastAction="已经上弹完毕，直接按 [2] 发射即可（如需取消请按 [0]）";return false;}
        if(!this.canLoad(t)){this.lastAction="等待板端和主机回到待机下档。";return false;}
        this.switchRight=this.switchLeft=RACK_SW_UP;this.rockerL1=0;
        this.lastAction="已下发 [1] 自动上弹指令，正在执行上弹流程...";return true;
      }
      if(ch==="2"){
        if(!this.canFire(t)){this.lastAction="拦截发射：尚未上弹完毕，请先按 [1] 等上弹完毕后再按 [2]";return false;}
        this.switchRight=this.switchLeft=RACK_SW_UP;this.rockerL1=400;this.firePulseUntil=t+220;
        this.lastAction="已请求人工释放，等待板端状态。";return true;
      }
      return false;
    }
  };
}
let devices=[],ports=[],d,s=null,stamp=-Infinity,epoch=0,busy=false,owner=false,paused=false;
let blocked=false,pendingStops=0,lastId=0,records=[],lastEvent="",polling=false;
let service=false,legacy=false,sim=false,confirming=null,report="",seen=[],submitted="",scanning=false;
let approval=null;
let selectedMode=null,lastF=-Infinity,m0Expiry=Infinity;
function clearMode(){selectedMode=null;m0Expiry=Infinity}
function canEvent(){return selectedMode!==null&&now()-lastF>=100}
// On this firmware a digit after D alone would enable the motor but lose the mode.
// Track only what this session submitted, never infer the hardware's actual state.
function needsTargetEnable(){return target()&&direct()&&owner&&framed&&!targetPulse?.enableSubmitted}
function noteCommand(ch){
  if(targetPulse&&(ch==="D"||ch==="E"))targetPulse.enableSubmitted=ch==="E";
  if(/^[0-3]$/.test(ch)){selectedMode=ch;m0Expiry=Infinity}
  if(ch==="D")clearMode();
  if(ch==="F"){
    lastF=now();
    if(selectedMode==="0")m0Expiry=lastF+11200;
    if(selectedMode==="3")log("M3 固定中点，靶机不响应 F","WARN");
  }
}
let targetReady=false,writing=false,activePort="",stopPending=false;
let targetPulse=null,targetBaud=9600,targetAutoPending=false;
let rackHost=null,rackTimer=null,rackSeq=0,rackTx=0,rackWriteBusy=false,rackForcePending=false,rackWrite=Promise.resolve(),rackNextTx=0,serialClosing=false;
let rackWrittenAt=-Infinity,rackStopQueued=false;
const rack=()=>d?.id==="A", target=()=>d?.id==="B";
const isEstop=cmd=>cmd?.button==="halt"||cmd?.key==="estop";
const now=()=>performance.now();
const clock=()=>{const t=new Date();return t.toTimeString().slice(0,8)+"."+String(t.getMilliseconds()).padStart(3,"0")};
function filterLine(line){
  const level=$("logLevel").value;
  line.hidden=!!level&&line.dataset.level!==level&&line.dataset.level!=="ERROR";
}
function log(msg,level="INFO"){
  const line=document.createElement("div"), t=document.createElement("time"), b=document.createElement("b");
  t.textContent=clock(); b.className=level; b.textContent="  ["+level+"]  ";
  line.dataset.level=level;filterLine(line);line.append(t,b,String(msg)); $("logs").append(line);
  if($("logs").childElementCount>400) $("logs").firstChild.remove();
  if($("follow").checked) $("logs").scrollTop=$("logs").scrollHeight;
}

// HTTP adapter. Only local, same-origin requests. Never retry a command.
async function api(path,body,keepalive=false){
  if(location.protocol!=="http:" || location.hostname!=="127.0.0.1") throw Error("请从本机 127.0.0.1 打开");
  const ctrl=new AbortController(), timer=setTimeout(()=>ctrl.abort(),800);
  try{
    const res=await fetch(path,{keepalive,mode:"same-origin",redirect:"error",cache:"no-store",signal:ctrl.signal,
      ...(body===undefined?{}:{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)})});
    const out=res.status===204?{}:await res.json();
    if(!res.ok || out.ok===false || out.error) throw Error(out.error||"HTTP "+res.status);
    return out;
  }finally{clearTimeout(timer)}
}

const fresh=()=>s!==null&&now()-stamp<650&&!document.hidden;
const age=()=>Number.isFinite(s?.board?.age_s)&&s.board.age_s>=0?s.board.age_s+(now()-stamp)/1000:Infinity;
const live=()=>fresh()&&s.connected===true&&age()<1.5;
const matches=()=>owner&&s?.port===activePort&&activePort===$("port").value;
function normalize(raw){
  if(typeof raw.connected!=="boolean")throw Error("后端缺少 connected");
  if(!rack()){
    if(raw.connected&&raw.profile!==d.id)throw Error("设备身份不匹配");
    return raw;
  }
  if(!legacy)return raw;
  if(raw.mock!==true||raw.connected&&raw.profile!=="A")throw Error("不支持的模拟服务");
  const halted=!!raw.fault, stage=raw.stage===8?0:raw.stage;
  return {...raw,board:raw.connected?{age_s:0,online:raw.online,armed:raw.online&&!halted,manual_mode:false,
    auto_state:stage,estop:halted,auto_fault:0,rx_ok:raw.rx_ok,rx_bad:raw.rx_bad,uptime_s:raw.uptime}:null,
    host:{switch_right:stage?1:2,estop:halted,firing:stage===7,last_action:raw.fault}};
}
function fillPorts(){
  const wasDirect=direct();
  const list=ports.filter(x=>x.profile===d.id);
  const bluetooth=(rack()||target())&&bluetoothPage();
  $("port").replaceChildren(new Option(list.length?"请选择串口":"无匹配端口",""),
    ...list.map(x=>new Option(x.port+(x.kind?" · "+x.kind:""),x.port)));
  if(bluetooth){
    if(!list.length)$("port").replaceChildren();
    $("port").add(new Option(bindings[d.id]?d.name+" · "+portLabel(bindings[d.id]):"电脑蓝牙 · SPP","@serial"),0);
    $("port").value=rack()&&list.length?"":"@serial";
  }
  if(target()&&wasDirect!==direct())resetTargetFormat();
}
function resetTargetFormat(){
  $("format").value=target()&&direct()?"frame":"byte";
}
async function scan(){
  if(scanning||owner)return;
  if(!localPage()){fillPorts();render();return}
  scanning=true;render();
  try{
    const r=await api("/api/ports");
    ports=r.ports.map(x=>x.path?{port:x.path,kind:x.kind,profile:"A"}:x).filter(x=>x.profile&&x.port);
    legacy=!r.ports.some(x=>x.path)&&r.ports.some(x=>x.port&&x.profile==="A");
    service=true;log("串口列表已更新，请明确选择目标");
  }catch(e){ports=[];service=false;log(e.message,"ERROR")}
  finally{scanning=false;fillPorts();render()}
}
function switchPanel(){
  clearMode();$("identity").textContent="";
  if(!linked()||$("profile").value!=="B")view=$("profile").value;
  epoch++;s=null;stamp=-Infinity;confirming=null;report=lastEvent=submitted=activePort="";
  sim=blocked=paused=targetReady=stopPending=false;seen=[];
  d=devices.find(x=>x.id===$("profile").value);
  $("format").value=target()?"frame":"byte";
  $("tag").textContent=d.id; $("title").textContent=d.name;
  for(const p of ["stages","sensor","terminal"]) $(p).hidden=d.panel!==p;
  $("stream").hidden=d.panel==="stages";
  $("auxReset").hidden=d.panel==="stages";
  $("singleGates").hidden=d.panel!=="stages";
  $("commands").replaceChildren();
  $("auxReset").hidden=true;
  $("stop").textContent=rack()?"◉　镖架急停　Space":target()?"◉　基地靶禁能　D":"◉　终端断开";
  $("metrics").replaceChildren();
  renderRackCommands();
  if(target())for(const cmd of d.commands||[]){
    if(cmd.automatic)continue;
    const btn=document.createElement("button");
    btn.dataset.key=cmd.key;
    btn.textContent=(/^\d$/.test(cmd.key)?"M":"")+cmd.key+"　"+(cmd.key==="E"?"使能 / 标定":cmd.label);
    btn.onclick=()=>targetCommand(cmd);
    $("commands").append(btn);
  }
  $("data").value=""; lastId=0; records=[]; display(); fillPorts(); render(); log("切换至 "+d.name);
}
function estopCommand(){return (d?.commands||[]).find(isEstop)||{key:"estop",api:"/api/key"}}
function rackCommand(cmd){
  if(!cmd)return;
  if(isEstop(cmd))return stop();
  key(cmd.key,cmd.api);
}
function renderRackCommands(){
  if(!rack())return;
  for(const cmd of d.commands||[]){
    const btn=cmd.button&&$(cmd.button);
    if(!btn)continue;
    btn.replaceChildren(cmd.label+" ");
    const kbd=document.createElement("kbd");
    kbd.textContent=cmd.shortcut||cmd.key;
    btn.append(kbd);
    btn.title="HTTP POST "+(cmd.api||"/api/key")+" "+JSON.stringify({key:cmd.key})+" · 直连发 CTRL";
    btn.onclick=()=>rackCommand(cmd);
  }
}
function display(){
  const hex=$("rx").value==="HEX";
  $("frames").textContent=records.map(r=>r.time+"  "+r.dir+"  "+(hex?r.hex:r.hex.split(" ").map(h=>{
    const n=parseInt(h,16);return n>=32&&n<127?String.fromCharCode(n):"\\x"+h;
  }).join(""))).join("\n");
  $("frames").scrollTop=$("frames").scrollHeight;
}
function record(dir,hex){
  records.push({dir,hex,time:clock()}); if(records.length>300) records.shift(); display();
}

function reason(){
  if(direct()){
    if(!serialAvailable())return "浏览器未提供 Web Serial。请使用最新版桌面 Chrome 或 Edge，允许串口访问。";
    if(!bindings[d.id])return "请先识别"+d.name+"，确认连接灯后绑定";
    if(rack()){
      if(!owner)return "未连接镖架蓝牙";
      if(!rackTimer)return "镖架周期发送已中断，请断开检查";
      if(paused||blocked)return "直连已锁定，需核对状态";
      if(!writer)return "镖架串口不可写";
      if(!live())return "板端无回报或帧龄过期";
      const b=s.board,h=s.host;
      if(!b||!h)return "板端状态未知";
      if(h.estop||b.estop)return "急停锁定或状态未知";
      if(b.auto_state===8||b.auto_fault!==0)return "板端故障或故障未知，请排查";
      if(b.manual_mode!==false)return b.manual_mode?"手动模式":"控制模式未知";
      if(b.online!==true||b.armed!==true)return "离线或接收联锁未就绪";
      if(h.firing)return "释放请求中或状态未知";
      if(![0,6].includes(b.auto_state))return "当前阶段不接受动作";
      if(b.auto_state===0?(s.can_load!==true||h.switch_right!==2):(s.can_fire!==true||h.switch_right!==1))return "主机档位或联锁条件不满足";
      return "";
    }
    return !owner?"已绑定基地靶，请核对固件格式后连接":paused||blocked||!writer?"直连已锁定，请断开检查":"";
  }
  if(!localPage())return "请通过本机 127.0.0.1 服务打开此面板。";
  if(!service)return "本地服务不可达";
  if(!owner)return !ports.some(x=>x.profile===d.id)?"当前服务未提供此设备接口":"请选择端口并连接";
  if(!fresh())return "主机状态未知或过期";
  if(!matches()||s.connected!==true)return "连接或端口不匹配";
  if(s.error)return s.error;
  if(paused||blocked||stopPending)return "指令已锁定，需核对状态";
  if(!rack())return s.profile===d.id&&s.online===true&&s.can_send===true?"":"后端未授权发送";
  const b=s.board,h=s.host;
  if(!live())return "板端无回报或帧龄过期";
  if(h?.estop!==false||b.estop!==false)return "急停锁定或状态未知";
  if(b.auto_state===8||b.auto_fault!==0)return "板端故障或故障未知，请排查";
  if(b.manual_mode!==false)return b.manual_mode?"手动模式":"控制模式未知";
  if(b.online!==true||b.armed!==true)return "离线或接收联锁未就绪";
  if(h.firing!==false)return "释放请求中或状态未知";
  if(![0,6].includes(b.auto_state))return "当前阶段不接受动作";
  if(b.auto_state===0?(s.can_load!==true||h.switch_right!==2):(s.can_fire!==true||h.switch_right!==1))return "后端许可或主机档位不满足";
  return "";
}
function allowed(k){
  if(!d||busy||pendingStops||scanning||document.hidden)return false;
  if(k==="connect")return foreground===role&&(!otherOpen()||direct())&&!approval&&!game&&!owner&&!serialClosing&&(direct()?serialAvailable()&&!!bindings[d.id]:service)&&!!$("port").value&&(direct()||ports.some(x=>x.port===$("port").value&&x.profile===d.id));
  if(k==="disconnect")return owner;
  if(!fresh()||!matches()||s.connected!==true||paused)return false;
  if(k==="0")return rack()&&(direct()?owner&&!!writer&&!!rackTimer&&!paused&&!rackStopQueued:live()&&typeof s.host?.estop==="boolean"&&typeof s.board?.estop==="boolean")&&!stopPending;
  if(reason())return false;
  if(k==="send")return !rack()&&(!target()||targetReady);
  return rack()&&submitted!==k&&((k==="1"&&s.board.auto_state===0)||(k==="2"&&s.board.auto_state===6));
}
function pendingType(k){
  return k==="0"?(s?.host?.estop||s?.board?.estop||blocked?"解除急停":"取消"):k==="1"?"准备":"人工释放";
}
function checkConfirm(){
  if(!confirming)return;
  const pairedLoad=confirming.scope&&confirming.k==="1";
  if(now()-confirming.time>=4000||!allowed(confirming.k)||pendingType(confirming.k)!==confirming.type||
    pairedLoad&&(latestBoard?.switch_left!==RACK_SW_DOWN||latestBoard?.switch_enabled))confirming=null;
}
function key(k,api="/api/key",pair=null){
  if(rack()&&direct())serialSnapshot();
  checkConfirm();
  if(!allowed(k)||pair&&(!rack()||!direct()||pair.session!==activeSession))return;
  if(rack()&&sessions.B?.paired()&&!pair)return;
  const type=pendingType(k);
  if(type!=="取消"){
    if(confirming?.k!==k||confirming.scope!==pair?.scope){
      confirming={time:now(),k,type,scope:pair?.scope};render();return;
    }
    if(now()-confirming.time<500)return;
  }
  confirming=null;
  if(rack()&&direct()){
    if(pair&&!pair.preflight())return;
    const ok=rackHost?.handleKey(k,now());
    if(ok){
      submitted=k==="0"?"":k;
      if(k==="0")blocked=false;
      report=rackHost.lastAction;
      // The coordinator immediately starts the target write before any DOM work.
      if(pair)return {task:sendRackFrame(true,pair.trace),action:report};
      log(type+" · "+report);
      sendRackFrame(true);
      serialSnapshot();
    }else{
      report=rackHost?.lastAction||"当前状态不接受该动作";
      log(report,"WARN");
    }
    render();
    return;
  }
  submitted=k;
  perform(String(api).replace(/^\/api\//,""),{key:k},type,r=>{if(k==="0"){blocked=false;report="已请求复位，等待板端回报"}});
}
function renderBoard(b){
  const serial=direct(),old=owner&&!!s?.board&&!b;
  $("wire").hidden=!serial;
  $("rxState").textContent=!owner?"未连接":old?"回传过期":!b?"等待回传":Math.round(age()*1000)+" ms 前";
  $("ctrlState").textContent=!b?"—":b.estop?"急停":b.online===true?(b.armed===true?"在线 · 已联锁":"在线 · 未就绪"):b.online===false?"离线":"未知";
  $("cycleCount").textContent=b?.completed_cycles??"—";
  $("rackHint").className=old||b?.estop||b?.auto_fault?"warn":"";
  $("rackHint").textContent=!serial?"本机服务提供动作许可，阶段和完成周期均不能确认实际出镖。":
    !owner?"选择电脑蓝牙可直接连接镖架：周期发送控制帧，按页面按钮下发准备、人工释放、取消/复位和急停。":
    old?"最新状态已过期，已隐藏旧读数。请检查串口和模块连接。":
    !b?"还没有收到有效 STATUS。请检查绑定、串口和实际烧录的控制模式。没有回传时请使用独立急停。":
    b.estop?"板端报告急停，请现场核实机构状态。":
    b.auto_fault?"板端报告故障，请查看右侧故障说明。":
    b.manual_mode?"板端处于手动模式。":
    !b.online?"状态回传正常，但控制通道未在线：确认板端已收到周期控制帧、先回到下档联锁，且烧录的是蓝牙自动固件。":
    "直连控制在线。完成周期按 16 回绕，仅代表板端流程。";
  if(serial){
    $("wireInfo").textContent="本次有效 "+received+" 帧 · CRC 错误 "+crcErrors+" 帧";
    $("frameHex").textContent=b?.hex||"暂无可用帧";
    $("wireNote").textContent="状态帧龄是浏览器距上次收包的时间。控制帧龄由板端回报，65535 表示未收到或计时饱和。";
  }
}
function render(){
  if(!d)return;
  checkConfirm();
  const v=fresh()?s:null,b=live()?v.board:null,h=v?.host,l=v?.link;
  const lock=owner||busy||pendingStops>0||scanning||!!game||!!approval;
  renderMatch();
  for(const id of ["profile","port","refresh"])$(id).disabled=lock;
  $("connect").textContent=owner?"断开连接":direct()?approval?"等待确认":busy?"正在连接…":"连接电脑蓝牙":"连接设备";
  const needBinding=direct()&&!bindings[d.id]&&!owner;
  $("bindTip").textContent=!serialAvailable()?"当前浏览器不支持 Web Serial，请在电脑上使用 Chrome 或 Edge。":"先在电脑上配对，建议只给"+d.name+"上电。选择同名设备后核对连接灯，再确认绑定。";
  $("currentBinding").textContent=bindings[d.id]?d.name+" · "+portLabel(bindings[d.id]):d.name+" · 未绑定";
  $("quickBind").hidden=!needBinding;
  $("quickBind").disabled=lock||!serialAvailable();
  $("connect").hidden=needBinding;
  $("bindTip").hidden=!!bindings[d.id];
  $("quickBind").textContent=identifying?"识别中…":"识别"+d.name;
  $("refresh").hidden=!localPage();
  $("connectionBar").hidden=dualView();
  $("btGuide").hidden=dualView()||!!game||owner||!direct()||!!approval;
  for(const role of ["A","B"]){
    $("bind"+role).hidden=$("binding"+role).hidden=role===d.id;
    $("bind"+role).disabled=lock||!serialAvailable()||!!bindings[role];
    $("binding"+role).textContent=(role==="A"?"镖架":"基地靶")+" · "+(bindings[role]?portLabel(bindings[role]):"未绑定");
  }
  $("forget").hidden=!bindings.A&&!bindings.B;
  $("forget").disabled=lock||(otherOpen()||!bindings.A&&!bindings.B);
  $("verify").hidden=!probe?.ready;
  $("connect").disabled=!allowed(owner?"disconnect":"connect");
  $("mode").textContent=dualView()?"实验室 · 双设备":direct()?rack()?"蓝牙 · 直连控制":"电脑蓝牙":!localPage()?"需要本机服务":rack()&&owner?(sim?"模拟会话":"实机会话"):sim?"模拟会话":legacy?"本地调试":"本地服务";
  $("link").textContent=owner?(v?.connected?"串口已开":"状态未知"):"未连接";
  $("heartbeat").textContent=rack()?"帧龄 "+(fresh()&&Number.isFinite(age())?Math.round(age()*1000)+" ms":"—"):"心跳 "+(owner&&!paused&&!blocked&&(!target()||targetReady&&targetPulse?.count&&now()-targetPulse.last<650)?"运行中":"—");
  $("lost").textContent=v?.rx_lost!=null?"丢包 "+v.rx_lost:"";
  $("loss").textContent="";
  $("status").textContent=dualView()?(game?"联动中":"待开始"):rack()&&direct()&&!b?(owner?(latestBoard?"状态过期":"等待状态"):"SPP · 9600 8N1"):rack()?enums[b?.auto_state]??"—":target()?"无设备回执":v?.online?"在线":"—";
  if(rack())renderBoard(b);
  $("phase").textContent=!owner?"等待连接镖架":rackSummary(b);
  [...$("steps").children].forEach((el,i)=>el.className="step"+(!b?"":i===b.auto_state?" active":i<b.auto_state&&b.auto_state<8?" done":""));
  for(const cmd of rack()?d.commands||[]:[])if(cmd.button&&!isEstop(cmd))$(cmd.button).disabled=!allowed(cmd.key);
  $("send").disabled=!allowed("send");
  if(!game&&now()>=m0Expiry){clearMode();log("M0 可能已回中。若重复 M0 无效，先选 M3 再核对位置。")}
  $("modeHint").textContent=!owner?"正式连接时先禁能、再自动请求使能一次，基地靶可能运动。":
    paused||blocked?"会话已暂停或锁定，请核实设备状态。":
    targetPulse?.enableAt!=null?"已提交禁能 D，等待自动使能 E。":
    needsTargetEnable()?(writing?"正在提交指令…":"已请求禁能。需要继续时先点 E，确认标定结束后再选模式。"):
    selectedMode===null?"请核实基地靶使能和标定状态。":
    "已请求 M"+selectedMode+(selectedMode==="3"?" · 固定中点，不响应 F":" · 固件无回执，请现场核实");
  [...$("commands").children].forEach(btn=>{
    const k=btn.dataset.key;
    btn.title="HEX "+targetHex(targetBytes(k,targetUsesFrame()));
    btn.disabled=k==="D"?!owner:!!game||!canSendTargetCommand(k);
    if(/^[0-3]$/.test(k))btn.setAttribute("aria-pressed",String(selectedMode===k));
  });
  $("commands").hidden=!!game;
  $("protocol").hidden=!(direct()||target()&&sim&&legacy);$("format").disabled=lock&&!(target()&&sim&&legacy);
  if(target())renderTargetSettings(lock);
  $("confirm").textContent=confirming?"再次按 "+confirming.k+" 确认"+confirming.type+"，间隔 0.5～4 秒。Esc 放弃。":rack()?"准备、人工释放、解除急停需二次确认。进度仅表示软件阶段。":"";
  $("confirm").className=confirming?"warn":"";
  const code=b?.auto_fault,why=reason();
  $("fault").textContent=(rack()?"故障 "+(code==null?"—":code+" · "+(faults[code]??"未知故障"))+"\n":"")+
    (why||(target()&&direct()?"蓝牙无回执。请在现场核实动作，板端状态可查看 RTT 日志。":"当前操作仍需遵守设备联锁"));
  $("fault").className=owner&&(b?.auto_fault||b?.estop||why)?"warn":"";
  $("flags").replaceChildren();
  const flags=direct()?{"Web Serial":!!navigator.serial,"串口已开":v?.connected}:{"本地服务":service,"串口已开":v?.connected};
  if(rack())Object.assign(flags,{"遥测新鲜":v?.connected&&v.board?live():null,"控制在线":b?.online,"接收联锁":b?.armed,"手动模式":b?.manual_mode,"主机急停":h?.estop,"板端急停":b?.estop});
  if(rack()&&direct())flags["右开关使能"]=b?.switch_enabled;
  for(const [name,val] of Object.entries(flags)){
    const el=document.createElement("span"),known=typeof val==="boolean";
    el.textContent=name+"  "+(known?val?"是":"否":"—");
    el.className=!known?"":name==="右开关使能"?"":val!==/急停|手动/.test(name)?"ok":"warn";$("flags").append(el);
  }
  syncSessions();
  $("report").textContent=[report,rack()&&owner&&(b?.estop||h?.estop||stopPending||blocked)?(h?.estop?"主机已锁定 · ":"")+(b?.estop?"板端已回报急停，实际输出待核实":"板端急停未确认"):"",h?.last_action].filter(Boolean).join(" / ");
  for(const k of ["1","2"])$("g"+k).textContent=allowed(k)?"允许":"关闭";
  const labels=["—","上","下","中"];
  const data=rack()&&direct()?{
    "板端有效 RX":b?.rx_ok,"板端坏帧":b?.rx_bad,"回显序号":b?.echo_seq,
    "控制帧龄 ms":b?.rx_age_ms===65535?"—":b?.rx_age_ms,"左右开关":b?labels[b.switch_left]+" / "+labels[b.switch_right]:"—",
    "板端计时 s":b?.uptime_s,"主机发送":rackTx,"本次完成":h?.shots
  }:rack()?{"在线 online":b?.online,"联锁 armed":b?.armed,rx_ok:b?.rx_ok,rx_bad:b?.rx_bad,"运行时间 s":b?.uptime_s,"主机发送":l?.tx,"状态接收":l?.rx_status,"短写":l?.tx_short,"杂字节":l?.garbage,"频率 Hz":l?.rate_hz,"板端周期":b?.completed_cycles,"观察完成":h?.shots}:
    {online:v?.online,armed:v?.armed,rx_ok:v?.rx_ok,rx_bad:v?.rx_bad,uptime:v?.uptime};
  $("metrics").replaceChildren(...Object.entries(data).map(([k,val])=>{
    const el=document.createElement("div"),num=document.createElement("b");num.textContent=val??"—";el.append(k,num);return el;
  }));
}
function ingest(next){
  if(!next.connected){
    if(target()){generation++;stopTargetPulse()}
    owner=false;confirming=null;log("串口已断开 "+(next.error||next.fault||""),"WARN");return;
  }
  if(!matches())throw Error("端口不匹配");
  const stage=next.board?.auto_state;
  if(submitted==="1"&&stage!==0||submitted==="2"&&stage!==6)submitted="";
  if(next.host?.estop===true||next.board?.estop===true)stopPending=false;
  const msg=[next.online===false?"离线":"串口已开",phases[stage],next.fault,next.error].filter(Boolean).join(" ");
  if(msg!==lastEvent){log(msg,next.error||next.fault?"WARN":"INFO");lastEvent=msg}
  const lines=(next.log||[]).map(x=>JSON.stringify(x));
  for(const line of lines)if(!seen.includes(line)){
    const x=JSON.parse(line);log(x.t+" "+x.msg,String(x.level||"info").toUpperCase());
  }
  seen=lines;
  if(!rack())for(const f of next.frames||[])if(f.id>lastId){record("RX",f.hex);lastId=f.id}
}
async function poll(){
  if(direct()){if(owner){serialSnapshot();render()}return}
  if(role!==foreground||!owner||document.hidden||polling||pendingStops||(paused&&!(legacy&&rack()&&s?.mock&&!blocked))||busy)return;
  polling=true;const token=epoch,start=now();
  try{
    const raw=await api("/api/state");
    if(token!==epoch)return;
    if(now()-start>=650)throw Error("状态响应过期");
    s=normalize(raw);stamp=start;service=true;
    if(legacy)sim=raw.mock===true;
    ingest(s);
    if(target()&&owner&&targetAutoPending&&!paused&&!blocked)await startTarget();
  }catch(e){
    if(token===epoch){service=false;s=null;blocked=true;confirming=null;log(e.message,"ERROR");suspend()}
  }finally{polling=false;render()}
}
async function perform(path,body,label,done){
  if(busy||pendingStops)return;
  busy=true;const token=++epoch;confirming=null;render();
  try{
    const out=await api("/api/"+path,body);
    if(token!==epoch)return;
    if(out.ok!==true)throw Error("无主机确认");
    done?.(out);log(label+" · "+(out.msg||"主机已处理，执行未确认"));
  }catch(e){blocked=true;log(label+" · "+e.message,"ERROR")}
  finally{busy=false;s=null;render();poll()}
}
// Direct rack control: send the 17-byte CTRL frame at 20 Hz while connected.
function stopRackControl(){if(rackTimer){clearInterval(rackTimer);rackTimer=null;}}
function startRackControl(){stopRackControl();if(!rack()||!direct()||!owner)return;rackNextTx=now();rackTimer=setInterval(rackControlTick,20);}
function rackControlTick(){
  if(!owner||!rack()||!direct()||!rackHost||!writer||!serialPort){stopRackControl();return;}
  const t=now();rackHost.tick(t);
  if(sessions.B?.paired()&&(t-rackWrittenAt>=300||t-boardAt>=650)){
    sessions.B.abortPair("镖架控制或状态超时");return;
  }
  if(latestBoard&&rackHost.switchRight!==RACK_SW_DOWN&&t-boardAt>1500){
    rackHost.cancelToIdle("C板状态帧超时(>1.5s)，已自动回待机");
    report=rackHost.lastAction;log(report,"WARN");render();
  }
  sendRackFrame(false);
}
function sendRackFrame(force,trace=null){
  if(!owner||!rack()||!direct()||!rackHost||!writer)return;
  if(rackWriteBusy){if(force&&!trace)rackForcePending=true;return;}
  if(trace&&pressured(writer))return;
  const t=now();
  if(!force&&t<rackNextTx)return;
  rackSeq=(rackSeq+1)&0xFF;
  const pkt=encodeRackCtrl(rackSeq,rackHost);
  rackNextTx=force?t+50:Math.max(t+25,rackNextTx+50);
  rackTx++;
  rackWriteBusy=true;
  const w=writer,session=activeSession;
  const task=writeSerial(w,pkt,trace);
  rackWrite=task.then(()=>{
    if(owner&&w===writer&&session===activeSession){
      rackWrittenAt=now();
      if(pkt[14]&16)rackStopQueued=false;
    }
  },e=>{
    if(!owner||w!==writer||session!==activeSession)return;
    blocked=true;report="直连控制写入失败，请断开检查 · "+e.message;log(report,"ERROR");
    if(!rackHost?.estop)rackForcePending=false;
    stopRackControl();
    sessions.B?.abortPair("镖架写入失败");
    render();
  }).finally(()=>{
    if(w!==writer||session!==activeSession)return;
    rackWriteBusy=false;
    if(rackForcePending){rackForcePending=false;sendRackFrame(true);}
  });
  return task;
}
function rackSafeStopPacket(){
  const frames=new Uint8Array(17*5);
  for(let i=0;i<5;i++){
    rackSeq=(rackSeq+1)&0xFF;
    frames.set(encodeRackCtrl(rackSeq,{switchRight:RACK_SW_DOWN,switchLeft:RACK_SW_DOWN,rockerL1:0,estop:true}),i*17);
  }
  return frames;
}
async function requestRackStop(){
  if(!rack()||!direct()||!owner||!serialPort||serialPort!==bindings.A||serialPort===bindings.B||!writer)
    throw Error("未连接镖架蓝牙，无法写入急停");
  if(!rackHost)throw Error("直连控制尚未初始化");
  rackHost.triggerEstop("手动急停");
  rackStopQueued=true;
  const task=sendRackFrame(true);
  if(!task)return false;
  await waitForStop(task);return true;
}
// A stalled stream must not lock the operator out of disconnect. Timing out
// does not cancel a submitted write or prove that either device has stopped.
async function waitForStop(task){
  let timer;
  const timeout=new Promise((_,reject)=>{
    const deadline=now()+650;
    timer=setInterval(()=>{if(now()>=deadline)reject(Error("串口等待超时，停机未确认"))},50);
  });
  try{return await Promise.race([task,timeout])}finally{clearInterval(timer)}
}
async function stop(){
  sessions.B?.cancelApproval();
  if(sessions.B?.paired())return sessions.B.abortPair("急停，联动中止");
  if(direct()&&pendingStops)return;
  finishMatch("联动停止");
  if(identifying){++epoch;finishProbe(false);if(!rack())return}
  confirming=null;blocked=true;submitted="";pendingStops++;epoch++;
  report=rack()?"急停请求中，板端未确认":target()?"禁能请求中":"请求断开";render();
  try{
    if(rack()){
      if(direct()){
        const hadBoard=!!latestBoard;
        const written=await requestRackStop();
        report=(written?"直连急停帧已写入":"急停已请求，串口仍忙")+
          (hadBoard?"，请核对板端回报和现场状态":"，尚未收到有效板端状态，请核对现场");
        log(report,"WARN");return;
      }
      stopPending=owner;
      const cmd=estopCommand();
      const r=await api(cmd.api||"/api/key",{key:cmd.key},true);
      report=(r.msg||"主机已处理急停请求")+(owner?"":" · 板端未确认");
    }else if(target()){
      if(direct())await waitForStop(disableTarget());else await disableTarget();
      report=sim?"模拟禁能 · 仅预览":"已提交禁能，设备未确认";
    }else if(owner){await api("/api/disconnect",{},true);owner=false;report="终端已断开"}
    else report="终端未连接";
    log(report,"WARN");
  }catch(e){
    if(direct()&&owner){paused=true;if(target())stopTargetPulse()}
    report="请求未确认，请检查现场 · "+e.message;log(report,"ERROR");
  }
  finally{pendingStops--;if(direct())serialSnapshot();else s=null;render();poll()}
}
function send(input){
  if(d.panel!=="terminal"||!allowed("send"))return;
  let hex=input;
  if(hex===undefined){
    const text=$("data").value;
    if($("tx").value==="ASCII"){
      if(/[^\x00-\x7F]/.test(text))return log("仅支持 ASCII","WARN");
      hex=Array.from(text,c=>c.charCodeAt(0).toString(16).padStart(2,"0")).join(" ");
    }else hex=text;
  }
  hex=hex.replace(/\s/g,"").toUpperCase();
  if(!/^(?:[0-9A-F]{2}){1,512}$/.test(hex))return log("请输入 1 至 512 字节，HEX 需成对","WARN");
  hex=hex.match(/../g).join(" ");
  perform("send",{profile:d.id,hex},"已发送 "+hex.split(" ").length+" 字节",()=>record("TX",hex));
}


const direct=()=>(target()||rack())&&$("port").value==="@serial";
// SerialPort references are scoped to this document. Never use the name or list position as an identity.

let probe=null,identifying=false;
function portLabel(port){
  if(!portLabels.has(port))portLabels.set(port,"SPP "+String(++portNumber).padStart(2,"0"));
  return portLabels.get(port);
}
const serialOptions={baudRate:9600,bufferSize:1024,dataBits:8,stopBits:1,parity:"none",flowControl:"none"};

// Passive SPP monitoring. Only accept complete STATUS frames with a valid CRC.
let latestBoard=null,boardAt=-Infinity,monitor=null;
let received=0,crcErrors=0;
function statusDecoder(onStatus,onBad=()=>{}){
  let tail=[];
  return bytes=>{
    const buf=tail.concat(Array.from(bytes));
    let i=0;
    while(i+16<=buf.length){
      if(buf[i]!==0x55||buf[i+1]!==0xaa||buf[i+2]!==0x81){i++;continue}
      let crc=0xffff;
      for(let j=i;j<i+14;j++){
        crc^=buf[j]<<8;
        for(let bit=0;bit<8;bit++)crc=((crc<<1)^((crc&0x8000)?0x1021:0))&65535;
      }
      if(crc!==(buf[i+14]|buf[i+15]<<8)){onBad();i++;continue}
      const f=buf[i+4];
      onStatus({echo_seq:buf[i+3],switch_enabled:!!(f&16),
        switch_right:buf[i+5]&3,switch_left:(buf[i+5]>>2)&3,
        rx_age_ms:buf[i+10]|buf[i+11]<<8,
        hex:buf.slice(i,i+16).map(n=>n.toString(16).toUpperCase().padStart(2,"0")).join(" "),
        online:!!(f&1),armed:!!(f&2),estop:!!(f&4),manual_mode:!!(f&8),
        auto_state:buf[i+5]>>4,rx_ok:buf[i+6]|buf[i+7]<<8,rx_bad:buf[i+8],
        auto_fault:buf[i+9]&15,completed_cycles:buf[i+9]>>4,
        uptime_s:(buf[i+12]|buf[i+13]<<8)/100});
      i+=16;
    }
    tail=buf.slice(i);
  };
}
function listenStatus(port,onStatus,onLost,onBad){
  if(!port.readable)return null;
  const reader=port.readable.getReader(),decode=statusDecoder(onStatus,onBad);
  let active=true;
  const task=(async()=>{
    try{
      while(active){
        const {value,done}=await reader.read();
        if(!active||done)break;
        if(value)decode(value);
      }
    }catch(e){if(active)log("串口读取异常 "+e.message,"ERROR")}
    finally{reader.releaseLock();if(active)onLost()}
  })();
  return async()=>{active=false;try{await reader.cancel()}catch{}await task};
}
async function identify(role){
  if(owner||busy||scanning||pendingStops||!serialAvailable()||bindings[role]||document.hidden)return;
  const name=role==="B"?"基地靶":"镖架",token=++epoch;
  busy=identifying=true;render();
  $("identity").textContent="请选择要识别的"+name+"串口…";
  try{
    const uuid="00001101-0000-1000-8000-00805f9b34fb";
    const port=await navigator.serial.requestPort({filters:[{bluetoothServiceClassId:uuid}],allowedBluetoothServiceClassIds:[uuid]});
    if(token!==epoch||document.hidden)throw Error("识别已取消");
    const other=role==="B"?"A":"B";
    if(bindings[other]===port)throw Error(portLabel(port)+" 已属于"+(other==="A"?"镖架":"基地靶")+"，不能重复绑定。");
    $("identity").textContent=portLabel(port)+" 正在连接，仅用于识别…";
    await port.open(serialOptions);
    const current=probe={role,name,port,ready:true,token};
    current.cancel=listenStatus(port,()=>{
      if(probe!==current||!current.ready)return;
      current.rackSignal=true;
      $("identity").textContent=portLabel(port)+" 收到有效镖架状态帧。"+(role==="B"?"已阻止绑定为基地靶，请取消并重新选择。":"请核实模块指示灯。");
      $("acceptPort").disabled=role==="B";
    },()=>{if(probe===current&&current.ready)finishProbe(false)});
    $("acceptPort").disabled=false;
    if(token!==epoch||document.hidden)return finishProbe(false);
    $("identity").textContent=portLabel(port)+" 已连接，未发送数据。请现场确认连接状态发生变化的模块确实是"+name+"。";
    $("acceptPort").textContent="确认这是"+name;
    render();
  }catch(e){
    if(probe?.token===token)await finishProbe(false);
    busy=identifying=false;$("identity").textContent=e.name==="NotFoundError"?"已取消选择":e.message;
    log($("identity").textContent,"WARN");render();
  }
}
async function finishProbe(accept){
  const p=probe;
  if(!p?.ready)return;
  p.ready=false;render();
  try{
    await p.cancel?.();await p.port.close();
    if(accept&&!(p.role==="B"&&p.rackSignal)&&p.token===epoch&&!document.hidden){
      bindings[p.role]=p.port;
      $("identity").textContent=p.name+" 已绑定 "+portLabel(p.port)+"，识别连接已关闭。";
    }else $("identity").textContent="识别已取消，未绑定。";
    log($("identity").textContent);
  }catch(e){$("identity").textContent="识别连接关闭异常，未绑定。请检查串口。";log(e.message,"ERROR")}
  finally{probe=null;busy=identifying=false;fillPorts();render()}
}
$("quickBind").onclick=()=>identify(d.id);
$("bindB").onclick=()=>identify("B");
$("bindA").onclick=()=>identify("A");
$("acceptPort").onclick=()=>finishProbe(true);
$("cancelPort").onclick=()=>finishProbe(false);
$("forget").onclick=()=>{
  if(owner||busy||pendingStops||otherOpen())return;
  bindings.A=bindings.B=null;
  $("identity").textContent="已清除本页绑定，系统配对保持不变。";
  fillPorts();render();
};
function bluetoothPage(){return localPage()||(location.protocol==="file:"&&!location.hostname)}
function serialAvailable(){return bluetoothPage()&&typeof navigator.serial?.requestPort==="function"}
let activeSession=0,serialPort=null,writer=null,framed=false;
function targetBytes(ch,full){
  if(!/^[0123EDFP]$/.test(ch))throw Error("未知基地靶命令");
  const n=ch.charCodeAt(0);
  return Uint8Array.from(full?[0xA5,0x5A,6,n,(0xA5+0x5A+6+n)&255,13]:[n]);
}
function targetUsesFrame(){
  if(direct()&&owner)return framed;
  return (direct()||sim&&legacy)&&$("format").value==="frame";
}
function targetHex(bytes){
  return Array.from(bytes,n=>n.toString(16).toUpperCase().padStart(2,"0")).join(" ");
}
function serialSnapshot(){
  if(!owner||paused)return;
  if(rack()){
    const t=now();
    s={connected:true,profile:"A",port:"@serial",
      board:latestBoard?{...latestBoard,age_s:(t-boardAt)/1000}:null,
      host:rackHost?{switch_right:rackHost.switchRight,estop:rackHost.estop,firing:rackHost.rockerL1!==0,shots:rackHost.sessionShots,last_action:rackHost.lastAction}:null,
      can_load:rackHost?rackHost.canLoad(t):false,can_fire:rackHost?rackHost.canFire(t):false,
      loading:!!(latestBoard&&latestBoard.auto_state>=1&&latestBoard.auto_state<=5)};
    stamp=t;return;
  }
  if(!writer)return;
  // 仅报告本地写入通道，基地靶协议无在线和联锁回读。
  s={connected:true,profile:"B",port:"@serial",can_send:true};
  stamp=now();
}
async function closeSerial(){
  if(serialClosing)return;
  serialClosing=true;
  try{
    sessions.B?.cancelApproval();
    if(sessions.B?.paired())sessions.B.abortPair(d.name+"连接丢失",role);
    finishMatch("蓝牙连接关闭");
    const wasRack=owner&&rack()&&direct();
    if(target())stopTargetPulse();
    generation++;owner=false;targetReady=false;s=null;
    stopRackControl();
    if(wasRack&&writer){
      try{
        await waitForStop(rackWrite);
        await waitForStop(writer.write(rackSafeStopPacket()));
        await new Promise(resolve=>setTimeout(resolve,120));
      }catch(e){log("直连安全停止帧写入失败 "+e.message,"WARN")}
    }
    const port=serialPort,w=writer,cancel=monitor;
    monitor=null;latestBoard=null;boardAt=-Infinity;received=crcErrors=0;clearMode();
    rackHost=null;rackSeq=0;rackTx=0;rackNextTx=0;rackWrittenAt=-Infinity;rackWriteBusy=false;rackForcePending=false;rackWrite=Promise.resolve();
    chain=Promise.resolve();
    serialPort=writer=null;
    try{if(cancel)await waitForStop(cancel())}catch(e){log("读取结束未确认 "+e.message,"WARN")}
    try{w?.releaseLock();if(port)await waitForStop(port.close())}catch(e){log("串口关闭异常 "+e.message,"WARN")}
    framed=false;
  }finally{serialClosing=false;render()}
}
// Native modal dialogs pause JavaScript, including the other port's control timer.
function confirmTarget(message,button){
  if(approval||document.hidden)return false;
  if(!owner&&!sessions.A?.open())return window.confirm(message);
  $("approveTitle").textContent=button==="确认连接"?"核对基地靶连接":"核对目标和标定";
  $("approveText").textContent=message;
  $("approveYes").textContent=button;
  $("approveBox").hidden=false;
  return new Promise(resolve=>{approval=resolve;render();$("approveNo").focus?.()});
}
function respondToApproval(accepted){
  if(!approval)return;
  const resolve=approval;approval=null;
  $("approveBox").hidden=true;
  resolve(accepted&&!document.hidden);
  render();
}
async function openSerial(){
  if(!direct()||!serialAvailable())return log("请使用本机 Chrome 或 Edge","WARN");
  framed=$("format").value==="frame";
  const token=++epoch;
  busy=true;render();
  try{
    const selected=bindings[d.id];
    if(!selected||selected===bindings[rack()?"B":"A"])throw Error("请重新识别"+d.name);
    if(navigator.serial.getPorts&&!(await navigator.serial.getPorts()).includes(selected)){
      bindings[d.id]=null;fillPorts();throw Error("授权已失效，请重新识别"+d.name);
    }
    if(document.hidden||token!==epoch)throw Error("连接已取消");
    if(target()){
      targetBaud=selectedTargetBaud();
      const prompt="基地靶 "+portLabel(selected)+" · "+(framed?"六字节 SUM8（旧固件可能误执行）":"旧固件单字节（RM2026 不接收）")+" · "+targetBaud+" 8N1。\n正式连接后将自动先禁能 D，再使能 E 一次，可能立即运动或开始标定。请核实设备、协议和行程范围。";
      if(!await confirmTarget(prompt,"确认连接"))return;
      if(document.hidden||token!==epoch||bindings.B!==selected||bindings.A===selected)throw Error("连接已取消");
    }
    const serialToken=++activeSession;
    serialPort=selected;
    await serialPort.open(target()?{...serialOptions,baudRate:targetBaud}:serialOptions);
    if(document.hidden||token!==epoch)throw Error("连接已取消");
    if(target()||rack())writer=serialPort.writable.getWriter();
    if(rack()){
      rackHost=createRackHost();rackSeq=0;rackTx=0;rackWrittenAt=-Infinity;rackStopQueued=false;rackWriteBusy=false;rackForcePending=false;rackWrite=Promise.resolve();rackNextTx=now();
      received=crcErrors=0;
      monitor=listenStatus(selected,board=>{
        if(serialPort===selected&&activeSession===serialToken){
          const t=now();received++;
          if(!latestBoard||["auto_state","auto_fault","estop","manual_mode","armed","online"].some(k=>board[k]!==latestBoard[k]))
            log(rackSummary(board)+" · 故障码 "+board.auto_fault,board.estop||board.auto_fault?"WARN":"INFO");
          latestBoard=board;boardAt=t;
          if(rackHost){
            const before=rackHost.lastAction;
            rackHost.onBoardStatus(board,t);
            if(rackHost.lastAction!==before)log(rackHost.lastAction,/E-STOP|故障|拦截|未就绪/.test(rackHost.lastAction)?"WARN":"INFO");
            if(submitted==="1"&&(board.auto_state!==0||rackHost.switchRight!==RACK_SW_UP))submitted="";
            if(submitted==="2"&&board.auto_state!==6)submitted="";
            if(confirming){serialSnapshot();checkConfirm()}
            sessions.B?.observeRack(board);
          }
        }
      },()=>{if(serialPort===selected&&activeSession===serialToken){
        log("镖架状态流已关闭","WARN");closeSerial()
      }},()=>{crcErrors++});
      if(!monitor)throw Error("无法读取镖架串口，请检查蓝牙连接");
    }
    owner=true;paused=blocked=targetReady=sim=false;records=[];display();serialSnapshot();
    serialPort.addEventListener("disconnect",e=>{
      if(serialPort===e.target&&activeSession===serialToken){log(d.name+"串口断开，实际状态未知","ERROR");closeSerial()}
    });
    if(rack()){
      startRackControl();sendRackFrame(true);
      log("镖架蓝牙已连接，直连控制已启动，等待板端状态");
      return;
    }
    busy=false;targetAutoPending=true;
    await startTarget();
  }catch(e){
    report=({NotFoundError:"未选择蓝牙串口。请在系统中先配对 SPP 设备。",SecurityError:"浏览器禁止串口访问，请检查站点串口权限。",NetworkError:"打开蓝牙串口失败，请确认设备已上电且未被其他串口软件占用。"})[e.name]||e.message;
    log(report,"ERROR");await closeSerial()
  }
  finally{busy=false;render()}
}
// Base target only. A full 8N1 frame occupies 60 bits. Leave room for user commands.
const TARGET_HEARTBEAT_MS=5;
// A short gap lets the board process D on its own task cycle. This is not an ACK.
const TARGET_ENABLE_GAP_MS=100;
function selectedTargetBaud(){
  const rate=Number($("targetBaud").value);
  return [9600,19200,38400,57600,115200].includes(rate)?rate:9600;
}
function targetPeriod(full,baud){
  return Math.max(TARGET_HEARTBEAT_MS,Math.ceil((full?6:1)*10*1000/(baud*0.8)));
}
function renderTargetSettings(lock){
  $("targetRate").hidden=!direct();
  $("targetBaud").disabled=!!lock;
  const full=direct()&&targetUsesFrame();
  const period=targetPulse?.period??targetPeriod(full,selectedTargetBaud());
  const rateText=period===TARGET_HEARTBEAT_MS?"自动心跳 P · 目标 5 ms":"自动心跳 P · "+period+" ms（9600 下单帧需 6.25 ms）";
  const mismatch=direct()&&(!full||selectedTargetBaud()!==9600);
  $("reading").className=mismatch?"warn":"";
  $("reading").textContent=(sim&&legacy?"仅模拟 · ":"")+rateText+"。连接先发 D，约 "+TARGET_ENABLE_GAP_MS+" ms 后发一次 E。"+
    (mismatch?"当前选择与 RM2026 工程不符。该工程只接收 6 字节 SUM8，使用 9600 8N1。此处不会修改硬件配置。":"");
  $("pulseStats").hidden=!targetPulse;
  $("targetTx").hidden=!targetPulse?.lastCommand;
  if(targetPulse){
    const p=targetPulse;
    if(p.lastCommand&&$("targetTx").textContent!==p.lastCommand)$("targetTx").textContent=p.lastCommand;
    const ms=v=>v==null?"—":v.toFixed(1)+" ms";
    $("pulseStats").textContent=(sim&&legacy?"模拟":"本机")+"心跳 "+p.count+" 次 · 最近平均 "+ms(p.mean)+
      " · 本次最长 "+ms(p.longest)+(p.skipped?" · 写入忙跳过 "+p.skipped+" 次":"");
    $("pulseStats").title="从浏览器完成一次心跳写入到下一次的间隔。实际板端收包时间可能不同。";
  }
}
let chain=Promise.resolve(),generation=0;
function stopTargetPulse(){
  if(targetPulse)clearInterval(targetPulse.timer);
  targetPulse=null;
  writing=false;
  targetAutoPending=false;
  targetReady=false;
}
async function startTarget(){
  if(!target()||!owner||!matches()||targetPulse||paused||blocked||document.hidden)return;
  targetAutoPending=false;
  const p=targetPulse={period:targetPeriod(direct()&&framed,targetBaud),inFlight:false,enableAt:null,enableSubmitted:false,
    timer:null,count:0,skipped:0,last:null,longest:null,mean:null,windowStart:0,windowCount:0};
  const g=generation;
  clearMode();lastF=-Infinity;targetReady=true;
  // A missing HTTP permit must never turn into an automatic E on a later poll.
  if(!allowed("send")){
    report="连接时无发送许可，已跳过自动使能。请核实状态后手动操作。";
    log(report,"WARN");
  }else{
    writing=true;
    try{
      await writeTarget("D");
      if(g===generation&&p===targetPulse&&allowed("send"))p.enableAt=now()+TARGET_ENABLE_GAP_MS;
    }finally{writing=false}
  }
  if(p!==targetPulse||!owner||paused||document.hidden)return;
  p.timer=setInterval(()=>targetPulseTick(p),p.period);
}
async function targetPulseTick(p){
  if(p!==targetPulse)return;
  const permitted=targetReady&&!serialClosing&&allowed("send");
  if(p.enableAt!=null&&(!permitted||now()-p.enableAt>500)){
    p.enableAt=null;
    log("状态已变化或发送超时，已取消自动使能。","WARN");
    render();
  }
  if(!permitted)return;
  // Drop missed ticks. Never accumulate P writes behind an in-flight command.
  if(writing||p.inFlight||direct()&&writer?.desiredSize!=null&&writer.desiredSize<=0){p.skipped++;return}
  const g=generation;
  const autoEnable=p.enableAt!=null&&now()>=p.enableAt;
  p.inFlight=true;
  try{
    if(autoEnable){
      // Consume the request before awaiting I/O. No retry or replay on later ticks.
      p.enableAt=null;writing=true;
      await writeTarget("E");
      if(g===generation&&p===targetPulse){
        report=sim&&legacy?"已模拟禁能和使能":"已依次提交 D、E，请现场确认标定完成。";
        log(report);
      }
      return;
    }
    await writeTarget("P");
    if(p!==targetPulse||g!==generation)return;
    const t=now();
    if(p.last===null)p.windowStart=t;
    else{
      p.longest=Math.max(p.longest??0,t-p.last);
      p.windowCount++;
      if(t-p.windowStart>=1000){
        p.mean=(t-p.windowStart)/p.windowCount;
        p.windowStart=t;p.windowCount=0;
      }
    }
    p.last=t;p.count++;
  }catch(e){
    if(p===targetPulse&&g===generation){
      blocked=true;
      p.enableAt=null;
        log("基地靶"+(autoEnable?"使能":"心跳")+"写入失败，已锁定 "+e.message,"ERROR");
        abortPair("基地靶心跳写入失败");render();
    }
  }finally{
    p.inFlight=false;
    if(autoEnable&&p===targetPulse){writing=false;render()}
  }
}
function writeTarget(ch,trace=null){
  const g=generation;
  if(!d.commands.some(x=>x.key===ch))return Promise.reject(Error("命令无效"));
  const submit=async()=>{
    if(g!==generation||!owner||!target())throw Error("会话已更换");
    if(needsTargetEnable()&&/^[0123F]$/.test(ch))throw Error("请先请求使能 E，确认标定完成后再选模式");
    if(ch==="F"&&!canEvent())throw Error("请先选择模式，F 事件间隔至少 100 ms");
    if(ch!=="D"&&(!allowed("send")||document.hidden))throw Error("当前状态未授权");
    const bytes=targetBytes(ch,targetUsesFrame());
    const hex=ch==="P"&&direct()?"":targetHex(bytes);
    const preview=sim&&legacy;
    if(!preview&&direct()){
      if(!writer)throw Error("串口未打开");
      if(trace&&(pressured(writer)||targetPulse?.inFlight))throw Error("基地靶串口忙，已取消");
      await writeSerial(writer,bytes,trace);
    }else if(!preview){
      const r=await api("/api/send",{profile:"B",hex},ch==="D");
      if(r.ok!==true)throw Error("无主机确认");
    }
    if(g!==generation||ch==="P")return;
    noteCommand(ch);
    const tag=preview?"模拟 TX":"TX";
    if(targetPulse)targetPulse.lastCommand="最近指令 · "+(/^[0-3]$/.test(ch)?"M":"")+ch+" · "+clock()+"\n"+tag+"  "+hex;
    record(tag,hex);log(ch+(preview?" 模拟预览 · ":" 已提交 · ")+hex+(preview?"":" · 靶机无回执"));
    if(ch!=="D")report="";
  };
  // Ordinary commands are serialized. A dual action must take a free slot now.
  const task=trace?submit():chain.then(submit);
  chain=task.catch(()=>{});
  return task;
}
async function disableTarget(){
  targetAutoPending=false;
  if(targetPulse)targetPulse.enableAt=null;
  if(!target()||!owner||!matches())throw Error("未建立靶机会话");
  const g=++generation;
  targetReady=false;clearMode();
  await writeTarget("D");
  if(g===generation&&owner&&!paused){targetReady=true;blocked=false}
}
function canSendTargetCommand(k){
  return allowed("send")&&!writing&&targetPulse?.enableAt==null&&(k==="E"||!needsTargetEnable())&&(k!=="F"||canEvent());
}
async function targetCommand(cmd){
  if(game||cmd.key==="P")return;
  if(cmd.key==="D")return stop();
  if(!canSendTargetCommand(cmd.key))return;
  writing=true;
  try{await writeTarget(cmd.key)}
  catch(e){if(owner&&!paused&&!pendingStops){blocked=true;log(e.message,"ERROR")}}
  finally{writing=false;render()}
}
async function disconnect(){
  sessions.B?.cancelApproval();
  if(sessions.B?.paired())sessions.B.abortPair(d.name+"主动断开",role);
  finishMatch("主动断开");
  if(!owner)return;
  confirming=null;paused=true;
  if(rack()&&direct()){
    report="正在断开直连，安全停止帧将尝试写入，请核对现场";
    return closeSerial();
  }
  if(target()){
    stopTargetPulse();
    try{if(direct())await waitForStop(disableTarget());else await disableTarget()}catch(e){log("禁能未确认 "+e.message,"ERROR")}
    if(direct())return closeSerial();
    
  }
  await perform("disconnect",{},"断开会话",()=>{owner=false;report="已断开，实际状态待核实";sim=false});
}
function suspend(){
  respondToApproval(false);
  if(role==="B")$("calibrated").checked=false;
  if(game){finishMatch("页面离开，联动中止");render()}
  if(identifying){++epoch;finishProbe(false);return}
  confirming=null;stamp=-Infinity;
  if(!owner&&!busy)return;
  ++epoch;blocked=paused=true;
  if(rack()&&direct()){
    if(owner){report="页面离开，直连安全停止帧已尝试写入并断开";log(report,"WARN");closeSerial();}
    return;
  }
  if(rack()){
    const cmd=estopCommand();
    api(cmd.api||"/api/key",{key:cmd.key},true).then(()=>log("离页急停请求已提交，板端未确认","WARN")).catch(()=>log("离页急停未确认","ERROR"));
  }else if(target()){
    stopTargetPulse();
    disableTarget().catch(()=>log("禁能未确认","ERROR"));
  }
  report="会话已暂停，请断开后重新核对";render();
}
function stopBoth(){
  if(game?.dual)return abortPair("双机急停");
  const other=role==="A"?sessions.B:sessions.A;
  if(other?.open())other.disable();
  if(!dualView()||owner)return stop();
  if(!other?.open())log("两机均未连接，无法请求停止","WARN");
}
$("stop").onclick=()=>dualView()?stopBoth():stop();
$("halt").onclick=stop;
document.addEventListener("keydown",e=>{
  if(role!==foreground)return;
  if(e.code==="Space"&&e.composedPath?.()[0]!==$("data")&&e.target!==$("data")){
    e.preventDefault();if(!e.repeat)stopBoth();return;
  }
  if(e.isComposing||e.altKey||e.ctrlKey||e.metaKey)return;
  if(e.key==="Escape"){
    respondToApproval(false);
    confirming=null;
    if(game?.dual){sessions.A.cancelConfirm();game.notice=""}
    render();return;
  }
  if(e.repeat&&e.key==="Enter"){e.preventDefault();return}
  if(role==="A"&&sessions.B.open()&&e.key.toLowerCase()==="d"&&!e.repeat){sessions.B.disable();return}
  if(target()&&["d","x"].includes(e.key.toLowerCase())&&!e.repeat){if(dualView())stopBoth();else stop();return}
  if(e.repeat||(e.composedPath?.()[0]||e.target).matches("input,select,textarea,[contenteditable]"))return;
  if(game?.dual&&/^[012]$/.test(e.key)){e.preventDefault();pairKey(e.key);return}
  if(target()&&!linked()&&/^[0123fF]$/.test(e.key)){
    const cmd=d.commands.find(item=>item.key===e.key.toUpperCase());
    if(cmd)targetCommand(cmd);
    return;
  }
  if(!rack())return;
  const cmd=(d.commands||[]).find(item=>item.shortcut&&item.shortcut===e.key);
  if(cmd)rackCommand(cmd);
});
$("connect").onclick=async()=>{
  if(allowed("disconnect"))return disconnect();
  if(!allowed("connect"))return;
  activePort=$("port").value;report=submitted="";seen=[];stopPending=false;
  
  if(direct())return openSerial();
  const choice=ports.find(x=>x.port===activePort&&x.profile===d.id);
  if(!choice)return;
  if(target()&&!window.confirm("连接基地靶 "+activePort+" 后将在许可有效时自动先禁能 D，再使能 E 一次，可能立即运动。请确认设备与行程范围。"))return;
  const body={port:activePort};
  if(!rack()||legacy)body.profile=d.id;
  await perform("connect",body,"连接",()=>{
    owner=true;sim=choice.kind==="模拟 C 板";paused=blocked=targetReady=false;lastId=0;records=[];display();
    if(target())targetAutoPending=true;
  });
};
$("profile").onchange=()=>{$("profile").value=role};$("refresh").onclick=scan;
$("port").onchange=()=>{if(target())resetTargetFormat();render()};
$("format").onchange=$("targetBaud").onchange=render;
$("send").onclick=()=>send();$("rx").onchange=display;
$("logLevel").onchange=()=>{for(const line of $("logs").children)filterLine(line)};
$("exportLog").onclick=()=>{
  const rows=Array.from($("logs").children).filter(line=>!line.hidden).map(line=>line.textContent);
  const url=URL.createObjectURL(new Blob(["\uFEFF"+rows.join("\r\n")],{type:"text/plain;charset=utf-8"}));
  const link=document.createElement("a");
  link.href=url;link.download=d.name+"-"+Date.now()+".txt";link.click();
  setTimeout(()=>URL.revokeObjectURL(url),1000);
};
$("clearRx").onclick=()=>{records=[];display()};$("clear").onclick=()=>$("logs").replaceChildren();
document.addEventListener("visibilitychange",()=>{if(document.hidden)suspend();else render()});
window.addEventListener("pagehide",()=>{if(!paused)suspend()});
function localPage(){return location.protocol==="http:"&&location.hostname==="127.0.0.1"}
function rackSummary(board){
  if(!board)return "等待板端状态";
  const n=board.auto_state;
  if(board.estop===true)return "板端急停";
  if(n===8||board.auto_fault>0)return "故障停机";
  if(board.manual_mode===true)return "手动模式";
  if(board.manual_mode!==false)return "控制模式未知";
  const action=n>=1&&n<=5?"装填中":n===6?"装填完成，等待发射":n===7?"发射阶段":n===0?"待机":"阶段未知";
  return "自动模式 · "+action;
}

// Session B owns the coordination view. Manual recording never sends a rack command.
let game=null,view="B",usePair=false;
const linked=()=>view==="L";
const dualView=()=>linked()&&usePair;
const eventIds=["swap","launched","hit","miss","resumeMotion","home"];

const pairPlans={
  "0":"开始时请求随机固定。目视命中且仍停在随机点时，可请求换点。",
  "1":"开始时请求往返。确认释放时同步请求靶机减速。命中后可提前恢复。",
  "2":"开始时请求往返。确认释放时一并通知靶机，由靶机延时 1.2 秒后减速。",
  "3":"开始时请求固定中点。释放只操作镖架，命中只记录。",
  out:"前哨站只操作镖架。目视命中后，可切换至基地靶一次。"
};
function renderTrace(g,closed=false){
  const r=g.trace;
  $("pairTrace").hidden=!r;
  if(!r)return;
  $("traceTitle").textContent=r.title+" · "+r.time;
  $("rackWrite").textContent=traceText(r,r.a,closed);
  $("targetWrite").textContent=traceText(r,r.b,closed);
  $("pairSkew").textContent=r.a.start!=null&&r.b?.start!=null?"本机起写相差 "+Math.abs(r.a.start-r.b.start).toFixed(1)+" ms":"";
  $("pairObservation").textContent=(r.cycle?"已观察到释放流程结束（7 → 0）":r.stage7?"已观察到阶段 7":"尚未观察到阶段 7")+
    " · "+(r.observed?"已目视确认出镖":"实物出镖待核实");
}
function pairHint(g,a,v){
  if(g.job)return g.job.title+" · 等待本机写入结果";
  if(g.notice)return g.notice;
  if(a.confirm==="1")return "再次按 1 确认准备，间隔 0.5～4 秒。Esc 放弃。";
  if(a.confirm==="2"){
    const where=v.moving?"仍在往返":g.goal==="0"?"仍停在随机点":g.goal==="3"?"已固定在中点":"目标无误";
    return "目视确认"+(g.goal==="out"?"":"靶机")+where+"后，间隔 0.5～4 秒再次按 2 "+(v.moving?"请求释放并通知靶机。":"请求人工释放。")+"Esc 放弃。";
  }
  if(g.unverified)return "释放已请求。请目视核实是否出镖，确认时不会再发指令。";
  if(g.pending){
    if(now()/1000<g.earliest)return "靶机可能仍在延时或制动，待现场停稳后再记录命中。";
    if(now()/1000<g.blind)return "命中记录保护中，请核实本次结果。";
    if(v.hitCommand)return g.goal==="0"?"仅在仍停于随机点时请求换点。已回中或不确定时只记录。":"仅在靶机仍停稳保持时请求恢复。已恢复或不确定时只记录。";
    return "按目视结果记录。"+(v.moving?"已接近或超过自动恢复时间，不再发送 F。":"");
  }
  if(g.requests>=4)return "已达到本轮 4 次释放请求上限，请核对记录并结束联动。";
  if(v.waiting)return v.resumeMotion?"目视确认靶机已恢复往返，确认时不会再发指令。":"等待靶机自行恢复往返。若状态异常，请停止核查。";
  if(v.canSwitch)return v.changing?"点击「切至基地靶」提交所选模式。":"可继续准备，或选择基地靶模式并切换一次。";
  if(v.fire)return "镖架允许人工释放。请先核实目标状态，再按 2 二次确认。";
  if(g.preparing&&a.stage===6)return "等待镖架两侧开关和联锁状态一致，再确认人工释放。";
  if(g.preparing)return "已请求准备，等待镖架回报允许释放。";
  if(!a.load)return "请等待镖架回到待机下档。若流程异常，请停止核查。";
  if(g.goal==="0")return "确认靶机已停在随机点后，按 1 二次确认准备。若已回中，请结束后重新核对。";
  return (v.moving?"确认靶机正在往返":g.goal==="3"?"确认靶机已固定在中点":"核实前哨站目标")+"后，按 1 二次确认准备。";
}
function renderPair(){
  const g=game,a=sessions.A.rackLink(g),b=targetLinkIssue();
  const issue=pairProblem(g,a),v=g?pairOptions(g,a):null;
  $("pairSetup").hidden=!!g;$("pairPanel").hidden=!g;
  $("activeGoal").hidden=!g||v.canSwitch;
  $("goalLabel").hidden=!!g&&!v.canSwitch;
  if(g)$("activeGoal").textContent=({"0":"M0 随机固定","1":"M1 随机移动","2":"M2 末端移动","3":"M3 中点固定",out:"前哨站"})[g.goal];
  $("pairPlan").textContent=pairPlans[g&&!v.changing?g.goal:$("goal").value]||"请选择目标";
  $("pairPortA").textContent=bindings.A?portLabel(bindings.A):"未绑定";
  $("pairPortB").textContent=bindings.B?portLabel(bindings.B):"未绑定";
  $("pairRack").textContent=a.issue||"已连接 · "+a.phase;
  $("pairTarget").textContent=b||"已连接 · 本机心跳正常";
  $("pairSafetyA").textContent=a.issue||a.phase+"\n状态帧龄 "+a.age+" ms · 在线且已联锁";
  $("pairSafetyB").textContent=b||"本机心跳正常 · 9600 8N1\n"+(selectedMode===null?"未请求目标模式":"最近请求 M"+selectedMode)+" · 无设备回执";
  $("pairSafetyA").className=a.issue?"warn":"";
  $("pairSafetyB").className=b?"warn":"";
  for(const [id,permit] of [["pairG1",v?.load],["pairG2",v?.fire]]){
    $(id).textContent=permit&&!issue?"允许":"关闭";
    $(id).className=permit&&!issue?"ok":"";
  }
  $("matchHint").className=issue||g?.notice||a.confirm?"warn":"";
  $("goal").disabled=!!g&&!v.canSwitch;
  $("swap").hidden=!v?.canSwitch;$("swap").disabled=!v?.changing||!!issue;
  $("startRound").hidden=!!g;$("endRound").hidden=!g;$("events").hidden=!g;
  $("startRound").textContent="开始双设备联动";
  $("endRound").textContent="结束并停止两机";
  $("launched").hidden=$("home").hidden=true;
  $("launched").disabled=$("home").disabled=true;
  if(!g){
    if(issue)$("calibrated").checked=false;
    $("calibrated").disabled=!!issue;
    $("startRound").disabled=!!issue||!$("calibrated").checked;
    $("matchHint").textContent=issue||(!$("calibrated").checked?"请先核对连接和标定状态。":"可以开始。靶机可能运动，镖架仍保持待机。");
    return;
  }
  $("pairPhase").textContent=a.phase;
  $("pairAge").textContent=a.age===null?"":"回报 "+a.age+" ms 前";
  for(const [id,k,title,enabled] of [["pairLoad","1","准备",v.load],["pairFire","2","人工释放",v.fire],["pairReset","0","取消准备",v.cancel]]){
    const button=$(id),confirm=a.confirm===k;
    const label=confirm?(k==="2"&&v.moving?"确认释放并通知靶机":"确认"+title):title;
    button.disabled=!!issue||!enabled;
    button.className=confirm?"pending":enabled&&k!=="0"?"primary":"";
    if($(id+"Text").textContent!==label)$(id+"Text").textContent=label;
  }
  const hint=issue||pairHint(g,a,v);
  if($("matchHint").textContent!==hint)$("matchHint").textContent=hint;
  $("observed").hidden=!v.observed;$("observed").disabled=!v.observed||!!issue;
  $("uncertain").hidden=!g.unverified;
  $("miss").hidden=$("hit").hidden=!g.pending;
  $("hit").disabled=!v.hit||!!issue;$("miss").disabled=!v.miss||!!issue;
  $("hit").textContent=v.hitCommand?(v.moving?"停稳命中并恢复往返":"随机点命中并换点"):"目视命中";
  $("hit").className="primary";
  $("recordOnly").hidden=!g.pending||!v.hitCommand;
  $("recordOnly").disabled=!v.recordOnly||!!issue;
  $("resumeMotion").hidden=!v.waiting||g.unverified||!!g.pending||g.requests>=4;
  $("resumeMotion").disabled=!v.resumeMotion||!!issue;
  $("resumeMotion").textContent="目视确认已恢复往返";
  $("roundNote").textContent="释放请求 "+g.requests+" / 4　目视出镖 "+g.shots+"　命中 "+g.hits+"　未命中 "+(g.shots-g.hits-g.pending)+"　待判 "+g.pending;
  renderTrace(g);
}
function selectLinkMode(dual){
  if(!linked()||game||writing||busy||approval||pendingStops||usePair===dual)return;
  usePair=dual;
  $("calibrated").checked=false;
  $("pairTrace").hidden=true;$("roundNote").textContent="";
  render();
}

// The rack keeps ownership of its host state, serial writer, status decoder and confirmation.
function rackLink(scope){
  if(owner&&direct())serialSnapshot();
  checkConfirm();
  const b=latestBoard,t=now();
  const issue=!rack()||!direct()||!owner||!writer||!rackHost||!rackTimer||serialClosing?"请先用电脑蓝牙连接镖架":
    !matches()||serialPort!==bindings.A||serialPort===bindings.B?"镖架绑定不匹配":
    document.hidden||paused||busy||pendingStops||blocked||rackHost.estop?"镖架已暂停或锁定，请到镖架页核查":
    !b||!live()||t-boardAt>=650?"镖架状态缺失或已过期":
    b.estop?"镖架回报急停":b.auto_fault||b.auto_state>=8?"镖架故障 · "+(faults[b.auto_fault]||b.auto_fault):
    b.manual_mode?"请检查镖架蓝牙自动固件":
    !b.online||!b.armed?"请等待镖架在线并完成下档联锁":
    b.rx_age_ms>=300||t-rackWrittenAt>=300?"镖架控制帧过期":"";
  return {session:activeSession,issue,phase:b&&t-boardAt<650?rackSummary(b):"等待镖架状态",
    age:b?Math.round(t-boardAt):null,stage:b?.auto_state,
    load:!issue&&b.switch_left===RACK_SW_DOWN&&!b.switch_enabled&&allowed("1"),fire:!issue&&allowed("2"),cancel:!issue&&allowed("0"),
    busy:rackWriteBusy||rackForcePending||pressured(writer),
    confirm:scope&&confirming?.scope===scope?confirming.k:null};
}
function targetLinkIssue(){
  if(!direct()||!owner||!writer||serialClosing||sim)return "请先用电脑蓝牙连接基地靶";
  if(!matches()||serialPort!==bindings.B||serialPort===bindings.A)return "基地靶绑定不匹配";
  if(!framed||targetBaud!==9600)return "双设备联动要求 RM2026 六字节 SUM8、9600 8N1";
  if(!allowed("send")||!targetPulse||!targetReady)return "基地靶发送未获许可，请检查连接";
  if(targetPulse.enableAt!=null)return "等待自动使能 E";
  if(needsTargetEnable())return "请到基地靶页请求使能 E 并确认标定";
  if(targetPulse.last==null||now()-targetPulse.last>=650)return "基地靶本机心跳缺失或已过期";
  return "";
}
function pairProblem(g,a){
  if(!dualView()||foreground!=="B"||document.hidden)return "联动页不在前台";
  if(a.issue)return a.issue;
  const why=targetLinkIssue();
  if(why)return why;
  if(!g){
    if(!a.load)return "请等镖架回到待机下档，再开始联动";
    if(selectedMode!==null&&selectedMode!=="3")return "上次请求为 M"+selectedMode+"，请在基地靶页切至 M3 并核实回中";
    return "";
  }
  if(g.rack!==a.session||g.target!==activeSession||g.generation!==generation)return "蓝牙会话已经变化";
  if(g.job&&now()-g.job.at>=300)return g.job.title+"写入超时";
  if(!g.job&&g.goal!=="out"&&selectedMode!==g.goal)return "基地靶模式请求与本轮不符";
  return "";
}
function pairBusy(a){
  if(a.busy)return "镖架串口忙";
  if(writing||targetPulse?.inFlight||pressured(writer))return "基地靶串口忙";
  return "";
}
function pairNotice(g,why){
  sessions.A.cancelConfirm();
  g.notice=why+"，本次操作已取消。请核实后重新操作。";
  log(g.notice,"WARN");renderMatch();
}
function abortPair(why,skip=""){
  if(!game?.dual)return;
  // Detach the round before requesting either stop. Late writes cannot resume it.
  finishMatch(why);
  const stops=[];
  if(skip!=="A"&&sessions.A.open())stops.push(sessions.A.disable());
  if(skip!=="B"&&owner)stops.push(stop());
  render();
  return Promise.allSettled(stops);
}
function observeRack(board){
  const g=game;
  if(!g?.dual)return;
  if(!board.online||!board.armed||board.estop||board.manual_mode||board.auto_fault||board.auto_state>=8||board.rx_age_ms>=300){
    abortPair("镖架失去许可 · "+rackSummary(board)+" · 故障码 "+board.auto_fault);
    return;
  }
  // Observations are diagnostic only. Neither a stage nor a counter sends an F.
  const r=g.trace;
  if(!r||r.cycle)return;
  if(board.auto_state===7&&!r.stage7){
    r.stage7=true;log(r.title+" · 镖架回报阶段 7，实物待核实");
  }else if(board.auto_state===0&&r.stage7){
    r.cycle=true;log(r.title+" · 观察到 7 → 0，释放流程结束");
  }
}
function newJob(title,rackAction,targetAction){
  return {title,at:now(),time:clock(),a:rackAction?{}:null,b:targetAction?{}:null,cmd:targetAction};
}
function traceText(job,trace,closed=false){
  if(!trace)return "无需发送";
  if(trace.start==null)return trace.error?"未提交 · "+trace.error:"未提交";
  const offset=t=>"+"+(t-job.at).toFixed(1)+" ms";
  const start="开始 "+offset(trace.start);
  if(trace.end==null)return start+(closed?" · 结果未知":" · 写入中");
  return start+(trace.error?" · 失败 "+offset(trace.end)+" · "+trace.error:" · 本机写完 "+offset(trace.end));
}
function logJob(job,status){
  const label=job.title+" · "+job.time+" "+status;
  const level=status==="完成"?"INFO":"WARN";
  if(job.a)sessions.A.log(label+" · "+traceText(job,job.a,true),level);
  log(label+" · 镖架 "+traceText(job,job.a,true)+" · 基地靶 "+traceText(job,job.b,true),level);
}
function runPairJob(g,job,rackTask,done){
  if(game!==g)return;
  g.job=job;g.notice="";
  const tasks=[];
  if(job.a)tasks.push(rackTask||Promise.reject(Error("镖架写入未开始")));
  if(job.b&&(!job.a||rackTask&&!job.a.error)){
    writing=true;
    tasks.push(writeTarget(job.cmd,job.b));
  }
  log(job.title+" · 本机请求 "+job.time+(job.cmd?" · 基地靶 "+job.cmd:""));
  renderMatch();
  return Promise.all(tasks).then(()=>{
    if(game!==g||g.job!==job)return;
    const issue=pairProblem(g,sessions.A.rackLink(g));
    if(issue)return abortPair(issue);
    if(job.b)writing=false;
    g.job=null;
    logJob(job,"完成");done?.();
    render();
  }).catch(e=>{
    if(game===g&&g.job===job){
      log(job.title+" · "+e.message,"ERROR");
      return abortPair(job.title+"写入异常，已请求双机停止");
    }
  });
}
function beginPair(){
  if(game||!$("calibrated").checked)return;
  const a=sessions.A.rackLink();
  const goal=$("goal").value;
  if(pairProblem(null,a)||!["0","1","2","3","out"].includes(goal))return renderMatch();
  const busyReason=pairBusy(a);
  if(busyReason){
    $("roundNote").textContent=busyReason+"，未开始联动。请重新点击。";
    return;
  }
  sessions.A.cancelConfirm();
  const g=game={dual:true,rack:a.session,target:activeSession,generation,goal,shots:0,requests:0,hits:0,
    pending:0,blind:0,earliest:0,resumeAt:Infinity,preparing:false,unverified:false,job:null,trace:null,notice:""};
  $("calibrated").checked=false;
  $("roundNote").textContent="";
  const cmd=goal==="out"?null:goal;
  return runPairJob(g,newJob("开始联动",false,cmd),null);
}
function pairOptions(g,a){
  const t=now()/1000;
  const moving=g.goal==="1"||g.goal==="2";
  const waiting=moving&&Number.isFinite(g.resumeAt);
  const idle=!g.job&&!g.unverified&&!g.pending;
  const canSwitch=g.goal==="out"&&g.outHit&&g.requests<4&&idle&&!g.preparing&&a.load&&!a.confirm;
  const changing=canSwitch&&$("goal").value!=="out";
  const next=idle&&!waiting&&!changing&&g.requests<4;
  const canHit=!g.job&&g.pending===1&&t>=g.blind&&t>=g.earliest;
  // Leave a margin before the firmware's 10 s automatic resume. A late F can brake again.
  const hitCommand=g.goal==="0"||waiting&&t<g.resumeAt-.3;
  return {moving,waiting,canSwitch,changing,hitCommand,
    load:next&&!g.preparing&&a.load,fire:next&&g.preparing&&a.fire&&(!moving||canEvent()),
    cancel:!g.job&&(g.preparing||!!a.confirm)&&a.cancel,
    observed:!g.job&&g.unverified,miss:!g.job&&g.pending===1,
    hit:canHit&&(!hitCommand||canEvent()),recordOnly:canHit&&hitCommand,
    resumeMotion:idle&&waiting&&t>=g.resumeAt};
}
function pairKey(k){
  const g=game;
  if(!g?.dual||g.job||!["0","1","2"].includes(k))return;
  const a=sessions.A.rackLink(g);
  const problem=pairProblem(g,a);
  if(problem)return abortPair(problem);
  const v=pairOptions(g,a);
  if(!(k==="1"?v.load:k==="2"?v.fire:v.cancel))return;
  if(k==="0"&&!g.preparing){sessions.A.cancelConfirm();g.notice="";renderMatch();return}
  const fire=k==="2";
  const job=newJob(fire?"第 "+(g.requests+1)+" 次释放请求":k==="1"?"准备":"取消准备",true,fire&&v.moving?"F":null);
  const result=sessions.A.pairKey(k,{scope:g,session:g.rack,trace:job.a,preflight(){
    const freshA=sessions.A.rackLink(g);
    const issue=pairProblem(g,freshA);
    if(issue||game!==g){if(game===g)abortPair(issue);return false}
    if(!(k==="1"?freshA.load:k==="2"?freshA.fire:freshA.cancel)){
      pairNotice(g,"镖架许可已变化");return false;
    }
    const busyReason=pairBusy(freshA);
    if(busyReason){
      if(k==="0")abortPair("取消时写入忙，已请求双机停止");
      else pairNotice(g,busyReason);
      return false;
    }
    job.at=now();job.time=clock();
    return true;
  }});
  if(!result){
    if(game===g&&sessions.A.rackLink(g).confirm)g.notice="";
    renderMatch();return;
  }
  if(fire){
    g.requests++;g.unverified=true;g.trace=job;
    if(v.moving)g.resumeAt=job.at/1000+10;
  }
  g.preparing=k==="1";
  const task=runPairJob(g,job,result.task,()=>{
    if(fire){
      // A conservative UI guard, never evidence that the target is stationary.
      g.earliest=job.b?job.b.end/1000+(g.goal==="2"?1.8:.6):0;
    }
  });
  sessions.A.log(job.title+" · "+result.action);
  return task;
}
function pairEvent(id){
  const g=game;
  if(!g?.dual)return;
  if(id==="uncertain"&&g.unverified)return abortPair("出镖情况不确定，已请求双机停止");
  if(g.job)return;
  const a=sessions.A.rackLink(g),issue=pairProblem(g,a);
  if(issue)return abortPair(issue);
  const v=pairOptions(g,a),t=now()/1000;
  if(id==="swap"){
    const next=$("goal").value;
    if(!v.changing||!["0","1","2","3"].includes(next))return;
    const why=pairBusy(a);if(why)return pairNotice(g,why);
    return runPairJob(g,newJob("切至基地靶 M"+next,false,next),null,()=>{g.goal=next;g.blind=0});
  }
  if(!["observed","hit","recordOnly","miss","resumeMotion"].includes(id)||!v[id])return;
  g.notice="";
  if(id==="observed"){
    g.unverified=false;g.shots++;g.pending=1;g.trace.observed=true;
    log(g.trace.title+" · 目视确认已出镖，等待结果");
  }else if(id==="resumeMotion"){
    g.resumeAt=Infinity;log("目视确认已恢复往返，未发送 F");
  }else if(id==="miss"){
    g.pending=0;log(g.trace.title+" · 目视未命中");
  }else{
    const sendF=id==="hit"&&v.hitCommand;
    if(sendF){
      const why=pairBusy(a);if(why)return pairNotice(g,why);
    }
    g.pending=0;g.hits++;g.blind=t+2;
    if(g.goal==="out")g.outHit=true;
    log(g.trace.title+" · 目视命中"+(sendF?" · 确认靶机仍在保持":" · 仅记录"));
    if(sendF){
      return runPairJob(g,newJob(g.goal==="0"?"命中换点":"命中后请求恢复往返",false,"F"),null,()=>{
        if(v.moving)g.resumeAt=0;
      });
    }
  }
  renderMatch();
}
function otherOpen(){return Object.values(sessions).some(p=>p.role!==role&&p.open())}
function chooseView(next){
  if(foreground!==role||!canVisit(next))return;
  confirming=null;$("calibrated").checked=false;
  foreground=next==="L"?"B":next;
  host.hidden=foreground!==role;
  sessions[foreground].show(next);
}
function summary(){
  for(const id of ["A","B","L","C"])$("view"+id).disabled=!canVisit(id);
  for(const id of ["A","B"])$("session"+id).textContent=(id==="A"?"镖架":"基地靶")+" · "+(sessions[id]?.describe()||"未连接");
  $("stopA").hidden=role!=="B"||!sessions.A?.open()||dualView();
  $("stopB").hidden=role!=="A"||!sessions.B?.open();
}
function matchView(g,t){
  const moving=["1","2"].includes(g.goal);
  const base=g.goal!=="out";
  const switched=!base&&g.outHit&&g.shots<4&&!g.pending;
  const judging=!g.returned&&g.pending>0;
  const waiting=moving&&Number.isFinite(g.resumeAt);
  const valid={
    swap:switched&&$("goal").value!=="out",
    launched:!g.returned&&g.shots<4&&t>=g.lastShot+.25&&!(g.firmwareResumes&&waiting&&t>=g.resumeAt),
    hit:judging&&t>=g.blind&&t>=g.earliest,
    miss:judging,
    resumeMotion:!g.returned&&waiting&&t>=g.resumeAt,
    home:!g.returned&&["0","1","2"].includes(g.goal)
  };
  return {valid,moving,base,switched,waiting};
}
function setGoal(g,goal,t){
  g.goal=goal;
  g.station=["1","2"].includes(goal)?"已请求往返":"等待发出";
  g.earliest=t;g.resumeAt=Infinity;
  return goal==="out"?null:goal;
}
function applyEvent(g,id,t){
  const v=matchView(g,t);
  if(!v.valid[id])return false;
  let cmd=null;
  switch(id){
    case "swap":
      g.pending=0;g.blind=0;
      cmd=setGoal(g,$("goal").value,t);break;
    case "launched":
      g.shots++;g.pending++;g.lastShot=t;
      if(v.moving&&!v.waiting){
        g.station="已提交靶机事件";g.resumeAt=t+10;
        g.earliest=t+(g.goal==="2"?1.2:0);cmd="F";
      }
      break;
    case "miss":g.pending--;break;
    case "hit":
      g.hits++;g.pending--;g.blind=t+2;
      if(!v.base)g.outHit=true;
      else if(g.goal==="0"){g.station="已请求换点";cmd="F"}
      else if(g.firmwareResumes&&v.valid.resumeMotion){
        // RM2026 resumes patrol on its own. A late F would request another stop.
        g.station="已记录命中，请目视核实是否已恢复往返";
      }else if(v.waiting){g.station="已请求恢复往返";g.resumeAt=Infinity;cmd="F"}
      break;
    case "resumeMotion":
      g.station=g.firmwareResumes?"已目视确认恢复往返":"已请求恢复往返";
      g.resumeAt=Infinity;
      if(!g.firmwareResumes)cmd="F";
      break;
    case "home":g.station="回中待核实";g.returned=true;cmd="3";break;
  }
  return cmd;
}
function matchReady(){
  return linked()&&direct()&&owner&&writer&&serialPort===bindings.B&&!sim&&!needsTargetEnable()&&!writing&&targetPulse?.enableAt==null&&allowed("send");
}
async function beginMatch(){
  if(dualView())return beginPair();
  if(game||approval||!matchReady())return;
  const token=generation,goal=$("goal").value;
  if(!await confirmTarget("确认基地靶已完成标定且位于中点？开始联动将提交所选目标模式，可能使靶机移动。","确认开始"))return;
  serialSnapshot();
  if(game||dualView()||token!==generation||$("goal").value!==goal||!matchReady())return;
  game={shots:0,hits:0,pending:0,blind:0,lastShot:-1,returned:false,firmwareResumes:framed};
  await submitMatch(game,"开始联动",setGoal(game,$("goal").value,now()/1000));
}
function finishMatch(why){
  if(!game)return false;
  const g=game;game=null;
  if(g.dual){
    sessions.A.cancelConfirm();$("calibrated").checked=false;
    if(g.job){writing=false;logJob(g.job,"中止时")}
    renderTrace(g,true);
  }
  const line=why+(g.dual?" · 释放请求 "+g.requests+" · 目视出镖 "+g.shots+(g.unverified?" · 另有 1 次待核实":""):" · 发出 "+g.shots+" 枚")+" · 目视命中 "+g.hits+" · 未命中 "+(g.shots-g.hits-g.pending)+" · 待判定 "+g.pending;
  log(line,"WARN");$("roundNote").textContent=line;
  return true;
}
async function endMatch(){
  if(game?.dual)return abortPair("联动结束，已请求镖架急停和靶机禁能");
  if(finishMatch("联动结束")&&owner)await stop();
  render();
}
async function matchEvent(id){
  const g=game;
  if(g?.dual)return pairEvent(id);
  if(!g||!matchReady())return;
  if(["1","2"].includes(g.goal)&&["launched","hit","resumeMotion"].includes(id)&&!canEvent())return;
  if(g.goal==="0"&&id==="hit"&&!canEvent())return;
  const cmd=applyEvent(g,id,now()/1000);
  if(cmd!==false)await submitMatch(g,$(id).textContent,cmd);
}
async function submitMatch(g,title,cmd){
  log(title+" · "+(g.goal==="out"?"前哨站":"M"+g.goal)+(cmd?" · 靶机 "+cmd:""));
  if(cmd){
    writing=true;render();
    try{await writeTarget(cmd)}
    catch(e){
      log("联动发送未确认 "+e.message,"ERROR");
      if(game===g){blocked=true;finishMatch("联动中止");await stop()}
    }finally{writing=false}
  }
  render();
}
function renderMatch(){
  for(const id of ["A","B","L","C"]){
    const btn=$("view"+id);

    btn.setAttribute("aria-pressed",String(view===id));
  }
  $("title").textContent=linked()?(game?.dual?"双设备联动":"飞镖与基地靶联动"):d.name;
  $("tag").hidden=true;
  $("matchBox").hidden=!linked();
  $("single").hidden=linked();
  const dual=dualView();
  $("sessionsBar").hidden=dual;
  $("linkChoice").hidden=!!game?.dual;
  $("safetyHeading").textContent=dual?"双设备状态":"安全状态";
  $("pairSafety").hidden=!dual;
  $("fault").hidden=$("flags").hidden=$("settings").hidden=dual;
  if(target())$("stop").textContent=dual?"◉　双机急停　Space":"◉　基地靶禁能　D";
  if(!linked())return;
  $("dualMode").setAttribute("aria-pressed",String(dual));
  $("manualMode").setAttribute("aria-pressed",String(!dual));
  $("dualMode").disabled=$("manualMode").disabled=!!game||writing||busy||!!pendingStops||!!approval;
  $("manualIntro").hidden=dual;
  $("pairPlan").hidden=$("pairLimit").hidden=!dual;
  if(dual)return renderPair();
  $("activeGoal").hidden=true;$("goalLabel").hidden=false;
  for(const id of ["pairSetup","pairPanel","pairTrace","observed","uncertain","recordOnly"])$(id).hidden=true;
  $("launched").hidden=$("miss").hidden=$("hit").hidden=false;
  $("startRound").textContent="开始联动";$("endRound").textContent="结束联动并禁能";
  $("hit").textContent="目视命中";$("matchHint").className="";
  const g=game,ready=matchReady(),v=g?matchView(g,now()/1000):null;
  $("goal").disabled=!!approval||!!g&&!v.switched;
  $("startRound").hidden=!!g;
  $("startRound").disabled=!!approval||!ready;
  $("endRound").hidden=!g;
  $("events").hidden=!g;
  for(const id of eventIds)$(id).disabled=!ready||!v?.valid[id];
  if(g&&!canEvent()){
    if(v.moving)for(const id of ["launched","hit","resumeMotion"])$(id).disabled=true;
    if(g.goal==="0")$("hit").disabled=true;
  }
  $("swap").hidden=!v?.switched;
  $("resumeMotion").hidden=!v?.waiting||g?.returned;
  $("resumeMotion").textContent=g?.firmwareResumes?"目视确认已恢复往返":"请求恢复往返";
  $("home").hidden=!v?.valid.home;
  $("hit").className=g?.pending?"primary":"";
  $("launched").className=g?.pending?"":"primary";
  $("matchHint").textContent=approval?"请在上方核对目标和标定状态。":!g?ready?"选好目标后，点击「开始联动」。":needsTargetEnable()&&targetPulse?.enableAt==null?"请在「基地靶」页请求使能 E，确认标定完成后再开始联动。":"请连接已绑定的基地靶，并在「基地靶」页完成标定。":
    g.returned?"已请求回中，请核实状态并结束联动。":
    (g.goal==="out"?"前哨站":"M"+g.goal)+" · "+g.station+
    (v.switched?" · 可切换至基地靶":g.pending?(now()/1000<g.earliest?" · M2 延时中":now()/1000<g.blind?" · 命中保护中":" · 请按目视结果记录"):v.valid.resumeMotion?" · 可确认恢复往返":g.shots===4?" · 本轮已记录完毕":"");
  if(g)$("roundNote").textContent="已发出 "+g.shots+" / 4　　目视命中 "+g.hits+"　　未命中 "+(g.shots-g.hits-g.pending)+"　　待判定 "+g.pending;
}
async function init(config){
  for(const id of ["A","B","L","C"])$("view"+id).onclick=()=>chooseView(id);
  $("approveYes").onclick=()=>respondToApproval(true);
  $("approveNo").onclick=()=>respondToApproval(false);
  $("manualMode").onclick=()=>selectLinkMode(false);
  $("dualMode").onclick=()=>selectLinkMode(true);
  $("goRack").onclick=()=>chooseView("A");
  $("goTarget").onclick=()=>chooseView("B");
  $("calibrated").onchange=renderMatch;
  $("goal").onchange=()=>{if(game?.dual){game.notice="";sessions.A.cancelConfirm()}renderMatch()};
  $("pairLoad").onclick=()=>pairKey("1");
  $("pairFire").onclick=()=>pairKey("2");
  $("pairReset").onclick=()=>pairKey("0");
  $("startRound").onclick=beginMatch;
  $("endRound").onclick=endMatch;
  for(const id of [...eventIds,"observed","uncertain","recordOnly"])$(id).onclick=()=>matchEvent(id);
  setInterval(()=>{
    if(dualView()){
      if(game){
        const issue=pairProblem(game,sessions.A.rackLink(game));
        if(issue){abortPair(issue);return}
      }
      renderMatch();return;
    }
    if(!game)return;
    if(!owner||!writer||blocked||paused||!fresh()||!matches()){
      finishMatch("连接状态异常，联动中止");
      if(owner)stop();else render();
    }else renderMatch();
  },100);
  phases.forEach((name,i)=>{
    const el=document.createElement("div");el.dataset.n=i;el.textContent=name;$("steps").append(el);
  });
  devices=config.devices;
  devices.forEach(x=>$("profile").add(new Option(x.id+" · "+x.name,x.id)));
  $("profile").value=role;
  $("logTitle").textContent=devices.find(x=>x.id===role).name+" · 事件日志";
  $("stopA").onclick=()=>sessions.A.disable();
  $("stopB").onclick=()=>sessions.B.disable();
  switchPanel();await scan();
  setInterval(poll,200);
  setInterval(()=>{if(confirming||owner&&!fresh()||rack()&&s?.board&&!live())render()},80);
  let sending=false;
  setInterval(async()=>{
    if(role!==foreground||direct()||!legacy||sending||!owner||paused||document.hidden||!fresh()||!s.connected||!s.mock)return;
    sending=true;const token=epoch;
    try{await api("/api/heartbeat",{profile:d.id})}
    catch(e){if(token===epoch){blocked=true;log("心跳失败，已锁定 "+e.message,"ERROR");suspend()}}
    finally{sending=false}
  },350);
}
return {
  role,init,summary,ready:()=>!!d,open:()=>owner,disable:stop,
  log,rackLink,observeRack,abortPair,paired:()=>!!game?.dual,
  cancelConfirm:()=>{confirming=null},
  cancelApproval:()=>respondToApproval(false),
  pairKey:(k,pair)=>key(k,undefined,pair),
  canLeave(dest){
    if(!d||busy||scanning||pendingStops||game||writing||approval)return false;
    return !owner||dest===role||(direct()&&dest!=="C");
  },
  describe(){
    if(!owner)return bindings[role]?portLabel(bindings[role])+" · 未连接":"未连接";
    if(rack()&&direct()&&blocked)return live()&&s.board.estop?"板端已回报急停":"急停未确认，请现场检查";
    if(paused||blocked)return "已暂停或锁定";
    if(!direct())return "本机服务";
    return portLabel(serialPort)+" · "+(rack()?(live()?rackSummary(s.board):"等待新状态"):"串口已开，无回执");
  },
  show(next){
    host.hidden=false;view=next;
    if(!owner&&direct()){fillPorts();$("port").value="@serial"}
    if(owner&&direct())serialSnapshot();
    render();
    if($("follow").checked)$("logs").scrollTop=$("logs").scrollHeight;
  }
};
}

async function boot(){
  const original=document.getElementById("consoleRoot");
  const style=document.querySelector('style,link[rel="stylesheet"]');
  sessions.B=createSession("B",document,original);
  for(const role of ["A","C"]){
    const host=document.createElement("div");
    host.hidden=true;
    const root=host.attachShadow({mode:"open"});
    root.append(style.cloneNode(true),original.cloneNode(true));
    document.body.append(host);
    sessions[role]=createSession(role,root,host);
  }
  if(!window.profileData&&(location.protocol!=="http:"||location.hostname!=="127.0.0.1"))throw Error("开发版请从本机服务打开");
  const config=window.profileData||await (await fetch("/devices.json",{mode:"same-origin",redirect:"error"})).json();
  await Promise.all(Object.values(sessions).map(p=>p.init(config)));
  foreground="A";original.hidden=true;sessions.A.show("A");
  syncSessions();
}
boot().catch(e=>document.getElementById("identity").textContent=e.message);
