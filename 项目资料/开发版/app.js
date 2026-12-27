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
        this.lastAction="发射完成（本次累计 "+this.sessionShots+" 发）！已回待机，按 [1] 进行下一发上弹";
        return;
      }
      if(prev&&prev.auto_state!==6&&st.auto_state===6)this.lastAction="★ 上弹流程完毕！现在可以按 [2] 发射（或按 [0]/空格 取消）";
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
      return !!(this.ready(t)&&st.auto_state===6&&!this.rockerL1&&this.switchRight===st.switch_right&&this.switchRight===RACK_SW_UP);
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
        this.lastAction="已下发 [2] 发射指令！正在释放扳机...";return true;
      }
      return false;
    }
  };
}
let devices=[],ports=[],d,s=null,stamp=-Infinity,epoch=0,busy=false,owner=false,paused=false;
let blocked=false,pendingStops=0,lastId=0,records=[],lastEvent="",polling=false;
let service=false,legacy=false,sim=false,confirming=null,report="",seen=[],submitted="",scanning=false;
let selectedMode=null,lastF=-Infinity,m0Expiry=Infinity;
function clearMode(){selectedMode=null;m0Expiry=Infinity}
function canEvent(){return selectedMode!==null&&now()-lastF>=100}
function noteCommand(ch){
  if(/^[0-3]$/.test(ch)){selectedMode=ch;m0Expiry=Infinity}
  if(ch==="D")clearMode();
  if(ch==="F"){
    lastF=now();
    if(selectedMode==="0")m0Expiry=lastF+11200;
    if(selectedMode==="3")log("M3 固定中点，靶机不响应 F","WARN");
  }
}
let targetReady=false,writing=false,lastPing=0,activePort="",stopPending=false;
let rackHost=null,rackTimer=null,rackSeq=0,rackTx=0,rackWriteBusy=false,rackForcePending=false,rackWrite=Promise.resolve(),rackNextTx=0,serialClosing=false;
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
  const list=ports.filter(x=>x.profile===d.id);
  const bluetooth=(rack()||target())&&bluetoothPage();
  $("port").replaceChildren(new Option(list.length?"请选择串口":"无匹配端口",""),
    ...list.map(x=>new Option(x.port+(x.kind?" · "+x.kind:""),x.port)));
  if(bluetooth){
    if(!list.length)$("port").replaceChildren();
    $("port").add(new Option(bindings[d.id]?d.name+" · "+portLabel(bindings[d.id]):"电脑蓝牙 · SPP","@serial"),0);
    $("port").value=rack()&&list.length?"":"@serial";
  }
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
  $("format").value="byte";
  $("tag").textContent=d.id; $("title").textContent=d.name;
  for(const p of ["stages","sensor","terminal"]) $(p).hidden=d.panel!==p;
  $("stream").hidden=d.panel==="stages";
  $("auxReset").hidden=d.panel==="stages";
  root.querySelector(".gates").hidden=d.panel!=="stages";
  $("commands").replaceChildren();
  $("auxReset").hidden=true;
  $("stop").textContent=rack()?"◉　镖架急停　Space":target()?"◉　基地靶禁能　D":"◉　终端断开";
  $("metrics").replaceChildren();
  renderRackCommands();
  if(target())for(const cmd of d.commands||[]){
    const btn=document.createElement("button");
    btn.textContent=(/^\d$/.test(cmd.key)?"M":"")+cmd.key+"　"+(cmd.key==="E"?"使能 / 标定":cmd.label);btn.title="HEX "+cmd.hex; btn.onclick=()=>targetCommand(cmd);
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
  if(k==="connect")return foreground===role&&(!otherOpen()||direct())&& !game&&!owner&&(direct()?serialAvailable()&&!!bindings[d.id]:service)&&!!$("port").value&&(direct()||ports.some(x=>x.port===$("port").value&&x.profile===d.id));
  if(k==="disconnect")return owner;
  if(!fresh()||!matches()||s.connected!==true||paused)return false;
  if(k==="0")return rack()&&(direct()?owner&&!!writer&&!paused:live()&&typeof s.host?.estop==="boolean"&&typeof s.board?.estop==="boolean")&&!stopPending;
  if(reason())return false;
  if(k==="send")return !rack()&&(!target()||targetReady);
  return rack()&&submitted!==k&&((k==="1"&&s.board.auto_state===0)||(k==="2"&&s.board.auto_state===6));
}
function pendingType(k){
  return k==="0"?(s?.host?.estop||s?.board?.estop||blocked?"解除急停":"取消"):k==="1"?"准备":"人工释放";
}
function checkConfirm(){
  if(confirming&&(now()-confirming.time>=4000||!allowed(confirming.k)||pendingType(confirming.k)!==confirming.type))confirming=null;
}
function key(k,api="/api/key"){
  checkConfirm();
  if(!allowed(k))return;
  const type=pendingType(k);
  if(type!=="取消"){
    if(confirming?.k!==k){confirming={time:now(),k,type};render();return}
    if(now()-confirming.time<500)return;
  }
  confirming=null;
  if(rack()&&direct()){
    const ok=rackHost?.handleKey(k,now());
    if(ok){
      submitted=k==="0"?"":k;
      if(k==="0")blocked=false;
      report=rackHost.lastAction;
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
  const lock=owner||busy||pendingStops>0||scanning||!!game;
  renderMatch();
  for(const id of ["profile","port","refresh"])$(id).disabled=lock;
  $("connect").textContent=owner?"断开连接":direct()?busy?"正在连接…":"连接电脑蓝牙":"连接设备";
  const needBinding=direct()&&!bindings[d.id]&&!owner;
  $("bindTip").textContent=!serialAvailable()?"当前浏览器不支持 Web Serial，请在电脑上使用 Chrome 或 Edge。":"先在电脑上配对，建议只给"+d.name+"上电。选择同名设备后核对连接灯，再确认绑定。";
  $("currentBinding").textContent=bindings[d.id]?d.name+" · "+portLabel(bindings[d.id]):d.name+" · 未绑定";
  $("quickBind").hidden=!needBinding;
  $("quickBind").disabled=lock||!serialAvailable();
  $("connect").hidden=needBinding;
  $("bindTip").hidden=!!bindings[d.id];
  $("quickBind").textContent=identifying?"识别中…":"识别"+d.name;
  $("refresh").hidden=!localPage();
  $("btGuide").hidden=!!game||owner||!direct();
  for(const role of ["A","B"]){
    $("bind"+role).hidden=$("binding"+role).hidden=role===d.id;
    $("bind"+role).disabled=lock||!serialAvailable()||!!bindings[role];
    $("binding"+role).textContent=(role==="A"?"镖架":"基地靶")+" · "+(bindings[role]?portLabel(bindings[role]):"未绑定");
  }
  $("forget").hidden=!bindings.A&&!bindings.B;
  $("forget").disabled=lock||(otherOpen()||!bindings.A&&!bindings.B);
  $("verify").hidden=!probe?.ready;
  $("connect").disabled=!allowed(owner?"disconnect":"connect");
  $("mode").textContent=direct()?rack()?"蓝牙 · 直连控制":"电脑蓝牙":!localPage()?"需要本机服务":rack()&&owner?(sim?"模拟会话":"实机会话"):sim?"模拟会话":legacy?"本地调试":"本地服务";
  $("link").textContent=owner?(v?.connected?"串口已开":"状态未知"):"未连接";
  $("heartbeat").textContent=rack()?"帧龄 "+(fresh()&&Number.isFinite(age())?Math.round(age()*1000)+" ms":"—"):"心跳 "+(owner&&!paused&&!blocked&&(!target()||targetReady&&lastPing>0&&now()-lastPing<650)?"运行中":"—");
  $("lost").textContent=v?.rx_lost!=null?"丢包 "+v.rx_lost:"";
  $("loss").textContent="";
  $("status").textContent=rack()&&direct()&&!b?(owner?(latestBoard?"状态过期":"等待状态"):"SPP · 9600 8N1"):rack()?enums[b?.auto_state]??"—":target()?"无设备回执":v?.online?"在线":"—";
  if(rack())renderBoard(b);
  $("phase").textContent=!owner?"等待连接镖架":rackSummary(b);
  [...$("steps").children].forEach((el,i)=>el.className="step"+(!b?"":i===b.auto_state?" active":i<b.auto_state&&b.auto_state<8?" done":""));
  for(const cmd of rack()?d.commands||[]:[])if(cmd.button&&!isEstop(cmd))$(cmd.button).disabled=!allowed(cmd.key);
  $("send").disabled=!allowed("send");
  if(!game&&now()>=m0Expiry){clearMode();log("M0 换点与检测时间已到（估算），请核实位置后重新选模式")}
  $("modeHint").textContent=selectedMode===null?"先选模式，再发送单次事件 F。":"已请求 M"+selectedMode+(selectedMode==="3"?" · 固定中点，不响应 F":" · 请现场核实运动状态");
  [...$("commands").children].forEach((btn,i)=>{
    const k=d.commands[i].key;
    btn.disabled=!!game||!allowed("send")||writing||(k==="F"&&!canEvent());
    if(/^[0-3]$/.test(k))btn.setAttribute("aria-pressed",String(selectedMode===k));
  });
  $("commands").hidden=!!game;
  $("protocol").hidden=!(direct()||target()&&sim&&legacy);$("format").disabled=lock&&!(target()&&sim&&legacy);
  $("reading").textContent=(target()&&sim&&legacy?"仅预览 · ":"")+targetNotice();
  $("confirm").textContent=confirming?"再次按 "+confirming.k+" 确认"+confirming.type+"，间隔 0.5～4 秒。Esc 放弃。":rack()?"准备、人工释放、解除急停需二次确认。进度仅表示软件阶段。":"";
  $("confirm").className=confirming?"warn":"";
  const code=b?.auto_fault,why=reason();
  $("fault").textContent=(rack()?"故障 "+(code==null?"—":code+" · "+(faults[code]??"未知故障"))+"\n":"")+(why||"当前操作仍需遵守设备联锁");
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
  if(latestBoard&&rackHost.switchRight!==RACK_SW_DOWN&&t-boardAt>1500){
    rackHost.cancelToIdle("C板状态帧超时(>1.5s)，已自动回待机");
    report=rackHost.lastAction;log(report,"WARN");render();
  }
  sendRackFrame(false);
}
function sendRackFrame(force){
  if(!owner||!rack()||!direct()||!rackHost||!writer)return;
  if(rackWriteBusy){if(force)rackForcePending=true;return;}
  const t=now();
  if(!force&&t<rackNextTx)return;
  rackSeq=(rackSeq+1)&0xFF;
  const pkt=encodeRackCtrl(rackSeq,rackHost);
  rackNextTx=force?t+50:Math.max(t+25,rackNextTx+50);
  rackTx++;
  rackWriteBusy=true;
  rackWrite=Promise.resolve().then(()=>writer.write(pkt)).catch(e=>{
    rackForcePending=false;
    if(!owner)return;
    blocked=true;report="直连控制写入失败，请断开检查 · "+e.message;log(report,"ERROR");render();stopRackControl();
  }).finally(()=>{
    rackWriteBusy=false;
    if(rackForcePending){rackForcePending=false;sendRackFrame(true);}
  });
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
  sendRackFrame(true);
}
async function stop(){
  if(rack()&&direct()&&pendingStops)return;
  finishMatch("联动停止");
  if(identifying){++epoch;finishProbe(false);if(!rack())return}
  confirming=null;blocked=true;submitted="";pendingStops++;epoch++;
  report=rack()?"急停请求中，板端未确认":target()?"禁能请求中":"请求断开";render();
  try{
    if(rack()){
      if(direct()){
        const hadBoard=!!latestBoard;
        await requestRackStop();
        report=hadBoard?"直连急停帧已写入，请核对板端回报和现场状态":"直连急停帧已写入，但尚未收到有效板端状态，请核对现场";
        log(report,"WARN");return;
      }
      stopPending=owner;
      const cmd=estopCommand();
      const r=await api(cmd.api||"/api/key",{key:cmd.key},true);
      report=(r.msg||"主机已处理急停请求")+(owner?"":" · 板端未确认");
    }else if(target()){
      await disableTarget();report=sim?"模拟禁能 · 仅预览":"已提交禁能，设备未确认";
    }else if(owner){await api("/api/disconnect",{},true);owner=false;report="终端已断开"}
    else report="终端未连接";
    log(report,"WARN");
  }catch(e){report="请求未确认，请检查现场 · "+e.message;log(report,"ERROR")}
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
    finishMatch("蓝牙连接关闭");
    const wasRack=owner&&rack()&&direct();
    generation++;owner=false;targetReady=false;s=null;
    stopRackControl();
    if(wasRack&&writer){
      try{
        await rackWrite;
        await writer.write(rackSafeStopPacket());
        await new Promise(resolve=>setTimeout(resolve,120));
      }catch(e){log("直连安全停止帧写入失败 "+e.message,"WARN")}
    }
    const port=serialPort,w=writer,cancel=monitor;
    monitor=null;latestBoard=null;boardAt=-Infinity;received=crcErrors=0;clearMode();
    rackHost=null;rackSeq=0;rackTx=0;rackNextTx=0;rackWriteBusy=false;rackForcePending=false;rackWrite=Promise.resolve();
    serialPort=writer=null;
    try{await cancel?.();w?.releaseLock();await port?.close()}catch(e){log("串口关闭异常 "+e.message,"WARN")}
    framed=false;render();
  }finally{serialClosing=false;}
}
async function openSerial(){
  if(!direct()||!serialAvailable())return log("请使用本机 Chrome 或 Edge","WARN");
  framed=$("format").value==="frame";
  const token=++epoch;
  busy=true;lastPing=0;render();
  try{
    const selected=bindings[d.id];
    if(!selected||selected===bindings[rack()?"B":"A"])throw Error("请重新识别"+d.name);
    if(navigator.serial.getPorts&&!(await navigator.serial.getPorts()).includes(selected)){
      bindings[d.id]=null;fillPorts();throw Error("授权已失效，请重新识别"+d.name);
    }
    if(document.hidden||token!==epoch)throw Error("连接已取消");
    if(target()&&!window.confirm("连接已绑定基地靶 "+portLabel(selected)+"。请核对固件支持"+(framed?"六字节帧。旧固件可能误执行帧中字节！":"单字节命令。")+"连接后将先发送禁能 D。"))return;
    const serialToken=++activeSession;
    serialPort=selected;
    await serialPort.open(serialOptions);
    if(document.hidden||token!==epoch)throw Error("连接已取消");
    if(target()||rack())writer=serialPort.writable.getWriter();
    if(rack()){
      rackHost=createRackHost();rackSeq=0;rackTx=0;rackWriteBusy=false;rackForcePending=false;rackWrite=Promise.resolve();rackNextTx=now();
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
    await disableTarget();
    log("靶机串口已打开，未自动使能");
  }catch(e){
    report=({NotFoundError:"未选择蓝牙串口。请在系统中先配对 SPP 设备。",SecurityError:"浏览器禁止串口访问，请检查站点串口权限。",NetworkError:"打开蓝牙串口失败，请确认设备已上电且未被其他串口软件占用。"})[e.name]||e.message;
    log(report,"ERROR");await closeSerial()
  }
  finally{busy=false;render()}
}
const targetNotice=()=>(((direct()||sim&&legacy)&&$("format").value==="frame")?"六字节 SUM8":"单字节")+" · 9600 8N1 · P 每 200 ms · 先禁能 D，再手动使能"+(!navigator.serial?"。直连需要支持 Web Serial 的 Chrome / Edge。":"");
let chain=Promise.resolve(),generation=0,initializing=false;
function writeTarget(ch){
  const cmd=d.commands.find(x=>x.key===ch);
  const g=generation;
  if(!cmd||!"0123EDFP".includes(ch)||ch.length!==1)return Promise.reject(Error("命令无效"));
  const task=chain.then(async()=>{
    if(g!==generation||!owner||!target())throw Error("会话已更换");
    if(ch==="F"&&!canEvent())throw Error("请先选择模式，F 事件间隔至少 100 ms");
    if(ch!=="D"&&(!allowed("send")||document.hidden))throw Error("当前状态未授权");
    const bytes=targetBytes(ch,direct()?framed:sim&&legacy&&$("format").value==="frame");
    const hex=Array.from(bytes,n=>n.toString(16).toUpperCase().padStart(2,"0")).join(" ");
    if(sim&&legacy){
      noteCommand(ch);
      if(ch!=="P"){record("模拟 TX",hex);log("模拟 "+ch+" · "+hex+"，仅预览")}
      return;
    }
    if(direct()){
      if(!writer)throw Error("串口未打开");
      await writer.write(bytes);
    }else{
      const r=await api("/api/send",{profile:"B",hex},ch==="D");
      if(r.ok!==true)throw Error("无主机确认");
    }
    if(g!==generation)return;
    noteCommand(ch);
    if(ch!=="P"){record("TX",hex);log(ch+" 已提交，靶机无回执")}
  });
  chain=task.catch(()=>{});
  return task;
}
async function disableTarget(){
  if(!target()||!owner||!matches())throw Error("未建立靶机会话");
  generation++;targetReady=false;clearMode();
  await writeTarget("D");
  targetReady=true;blocked=false;
}
async function targetCommand(cmd){
  if(game)return;
  if(cmd.key==="D")return stop();
  if(!allowed("send")||writing||(cmd.key==="F"&&!canEvent()))return;
  writing=true;
  try{await writeTarget(cmd.key)}
  catch(e){blocked=true;log(e.message,"ERROR")}
  finally{writing=false;render()}
}
setInterval(async()=>{
  if(!target()||!owner||!fresh()||paused||document.hidden||!matches()||busy||pendingStops||blocked||writing||initializing)return;
  if((!direct()&&s.online!==true)||s.can_send!==true||s.profile!=="B")return;
  initializing=true;
  try{
    if(!targetReady)await disableTarget();
    else if(now()-lastPing>=190){lastPing=now();await writeTarget("P")}
  }catch(e){blocked=true;log("靶机发送失败 "+e.message,"ERROR")}
  finally{initializing=false}
},25);
async function disconnect(){
  finishMatch("主动断开");
  if(!owner)return;
  confirming=null;paused=true;
  if(rack()&&direct()){
    report="正在断开直连，安全停止帧将尝试写入，请核对现场";
    return closeSerial();
  }
  if(target()){
    try{await disableTarget()}catch(e){log("禁能未确认 "+e.message,"ERROR")}
    if(direct())return closeSerial();
    
  }
  await perform("disconnect",{},"断开会话",()=>{owner=false;report="已断开，实际状态待核实";sim=false});
}
function suspend(){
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
  }else if(target())disableTarget().catch(()=>log("禁能未确认","ERROR"));
  report="会话已暂停，请断开后重新核对";render();
}
$("stop").onclick=$("halt").onclick=stop;
document.addEventListener("keydown",e=>{
  if(role!==foreground)return;
  if(e.isComposing||e.altKey||e.ctrlKey||e.metaKey)return;
  if(e.key==="Escape"){confirming=null;render();return}
  if(e.code==="Space"&&e.composedPath?.()[0]!==$("data")&&e.target!==$("data")){
    e.preventDefault();if(!e.repeat){stop();if(role==="A"&&sessions.B.open())sessions.B.disable();if(role==="B"&&sessions.A.open())sessions.A.disable()}return;
  }
  if(role==="A"&&sessions.B.open()&&e.key.toLowerCase()==="d"&&!e.repeat){sessions.B.disable();return}
  if(target()&&["d","x"].includes(e.key.toLowerCase())&&!e.repeat){stop();return}
  if(e.repeat||(e.composedPath?.()[0]||e.target).matches("input,select,textarea,[contenteditable]"))return;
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
  const body={port:activePort};
  if(!rack()||legacy)body.profile=d.id;
  await perform("connect",body,"连接",()=>{
    owner=true;sim=choice.kind==="模拟 C 板";paused=blocked=targetReady=false;lastId=0;records=[];display();
  });
};
$("profile").onchange=()=>{$("profile").value=role};$("refresh").onclick=scan;$("port").onchange=()=>{$("format").value="byte";render()};$("format").onchange=render;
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

// Only manually observed events are recorded. No commands go to the rack here.
let game=null,view="B";
const linked=()=>view==="L";
const eventIds=["swap","launched","hit","miss","resumeMotion","home"];
function otherOpen(){return Object.values(sessions).some(p=>p.role!==role&&p.open())}
function chooseView(next){
  if(foreground!==role||!canVisit(next))return;
  confirming=null;
  foreground=next==="L"?"B":next;
  host.hidden=foreground!==role;
  sessions[foreground].show(next);
}
function summary(){
  for(const id of ["A","B","L","C"])$("view"+id).disabled=!canVisit(id);
  for(const id of ["A","B"])$("session"+id).textContent=(id==="A"?"镖架":"基地靶")+" · "+(sessions[id]?.describe()||"未连接");
  $("stopA").hidden=role!=="B"||!sessions.A?.open();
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
    launched:!g.returned&&g.shots<4&&t>=g.lastShot+.25,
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
      else if(v.waiting){g.station="已请求恢复往返";g.resumeAt=Infinity;cmd="F"}
      break;
    case "resumeMotion":g.station="已请求恢复往返";g.resumeAt=Infinity;cmd="F";break;
    case "home":g.station="回中待核实";g.returned=true;cmd="3";break;
  }
  return cmd;
}
function matchReady(){
  return linked()&&direct()&&owner&&writer&&serialPort===bindings.B&&!sim&&!writing&&allowed("send");
}
async function beginMatch(){
  if(game||!matchReady())return;
  if(!window.confirm("确认基地靶已完成标定且位于中点？开始联动将提交所选目标模式，可能使靶机移动。"))return;
  serialSnapshot();
  if(!matchReady())return;
  game={shots:0,hits:0,pending:0,blind:0,lastShot:-1,returned:false};
  await submitMatch(game,"开始联动",setGoal(game,$("goal").value,now()/1000));
}
function finishMatch(why){
  if(!game)return false;
  const g=game;game=null;
  const line=why+" · 发出 "+g.shots+" 枚 · 目视命中 "+g.hits+" · 未命中 "+(g.shots-g.hits-g.pending)+" · 待判定 "+g.pending;
  log(line,"WARN");$("roundNote").textContent=line;
  return true;
}
async function endMatch(){
  if(finishMatch("联动结束")&&owner)await stop();
  render();
}
async function matchEvent(id){
  const g=game;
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
  $("title").textContent=linked()?"飞镖与基地靶联动":d.name;
  $("tag").hidden=true;
  $("matchBox").hidden=!linked();
  $("single").hidden=linked();
  if(!linked())return;
  const g=game,ready=matchReady(),v=g?matchView(g,now()/1000):null;
  $("goal").disabled=!!g&&!v.switched;
  $("startRound").hidden=!!g;
  $("startRound").disabled=!ready;
  $("endRound").hidden=!g;
  $("events").hidden=!g;
  for(const id of eventIds)$(id).disabled=!ready||!v?.valid[id];
  if(g&&!canEvent()){
    if(v.moving)for(const id of ["launched","hit","resumeMotion"])$(id).disabled=true;
    if(g.goal==="0")$("hit").disabled=true;
  }
  $("swap").hidden=!v?.switched;
  $("resumeMotion").hidden=!v?.waiting||g?.returned;
  $("home").hidden=!v?.valid.home;
  $("hit").className=g?.pending?"primary":"";
  $("launched").className=g?.pending?"":"primary";
  $("matchHint").textContent=!g?ready?"选好目标后，点击「开始联动」。":"请连接已绑定的基地靶，并在「基地靶」页完成标定。":
    g.returned?"已请求回中，请核实状态并结束联动。":
    (g.goal==="out"?"前哨站":"M"+g.goal)+" · "+g.station+
    (v.switched?" · 可切换至基地靶":g.pending?(now()/1000<g.earliest?" · M2 延时中":now()/1000<g.blind?" · 命中保护中":" · 请按目视结果记录"):v.valid.resumeMotion?" · 可确认恢复往返":g.shots===4?" · 本轮已记录完毕":"");
  if(g)$("roundNote").textContent="已发出 "+g.shots+" / 4　　目视命中 "+g.hits+"　　未命中 "+(g.shots-g.hits-g.pending)+"　　待判定 "+g.pending;
}
async function init(config){
  for(const id of ["A","B","L","C"])$("view"+id).onclick=()=>chooseView(id);
  $("goal").onchange=renderMatch;
  $("startRound").onclick=beginMatch;
  $("endRound").onclick=endMatch;
  for(const id of eventIds)$(id).onclick=()=>matchEvent(id);
  setInterval(()=>{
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
  canLeave(dest){
    if(!d||busy||scanning||pendingStops||game||writing)return false;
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
