# SPP Lab 本地蓝牙串口调试台

单文件入口为 [index.html](../../index.html)。实验室使用「联动 → 双设备联动」可复用两路直连。默认「手工记录」只操作基地靶。[使用说明第 8.2 节](../../怎么用这个遥控器.md)列出了模式差异和故障处理。

改动源码后，在本目录运行 `node build_frontend.cjs` 和 `node test_linked.cjs`。后者读取实际单文件，用两路内存串口检查五种目标、并发提交、目视记录、写入失败、超时和急停。不会连接设备。HTTP Mock 仍限定单会话。

## 1. 目录和扩展方式

- index.html 定义公共栏、三个面板和日志区。
- style.css 提供自适应布局，不加载外部字体或资源。
- app.js 集中处理 HTTP、直连串口控制、轮询、门控、快捷键、回传和日志。镖架直连由页面按 RM2027 蓝牙协议每 50 ms 发送 17 字节 CTRL 帧并维护自动状态机（`createRackHost` / `encodeRackCtrl`），服务模式仍走 HTTP `/api/key`。修改接口时先看 api、normalize、scan、perform、openSerial 和 init。
- devices.json 是设备表。每个 id 必须唯一，panel 可复用 stages、sensor 或 terminal。
- A 镖架的 commands 是独立的 HTTP 命令表：key 是 POST /api/key 的字符串值，button 绑定面板按钮 id，shortcut 为键盘快捷键，api 为请求路径。B 基地靶的 commands 仍是串口单字符和 HEX 配置，两者不要共用。
- mock.py 使用 Python 3.9+ 标准库提供本地静态文件和内存设备，不打开任何串口。
- test_mock.py 直接调用模拟器，以虚拟时间测试状态转换。
- 基地靶直连按 RM2026-FBsimulating 默认发送 6 字节 SUM8，`targetBytes` 将命令字符封装成帧。单字节供旧固件手选。P 在设备表标为 `automatic`，不显示按钮。正式连接先发 D，约 100 ms 后请求 E 一次。心跳目标 5 ms，在本工程 9600 8N1 下按 8 ms 调度。详见 [前端接入](../前端接入.md)。
- 改动后执行 `node build_frontend.cjs` 更新根目录单文件。用 `node test_target_session.cjs` 验证心跳、写入阻塞、断线重连和许可，用 `node test_bluetooth.cjs` 验证打包后的页面与双设备，用 `node test_match.cjs` 验证联动。

在 devices 数组末尾追加以下对象，注意与上一项用逗号分隔。重启 Mock 后刷新页面，串口列表自动增加 SIM-D。

```json
{"id":"D","name":"计分板二号","panel":"sensor","commands":[
  {"label":"读分","hex":"01"},
  {"label":"点亮","hex":"AA 02 01 55"}
]}
```

单字节和完整帧都写成 HEX，配置中应包含实际协议要求的帧头、长度和校验。示例字节只用于模拟。新协议需要在后端实现处理器和允许列表。全新交互布局还需在 HTML 加面板并扩展 switchPanel、render、allowed 和后端权限。

## 2. 运行与验证

在当前目录运行 `py mock.py`，访问 http://127.0.0.1:8765/ 。可用 `py mock.py 8766` 更换端口。其他系统可用 python3。前台进程按 Ctrl+C 停止。测试命令为 `py -B -m unittest -v`。HTTP/Mock 调试请通过 `http://127.0.0.1` 打开；电脑蓝牙直连可用桌面 Chrome/Edge 直接打开 `index.html`（需要 Web Serial）。直连控制由页面自身发送 CTRL 帧并解析 STATUS，测试命令还包括 `node test_rack_direct.cjs`。

1. 选择 A 连接，阶段 0 只能启动。按 1 进入 1～5，约 3.5 秒后 READY 才允许 2。执行后经过 7、8 回到 0。按 0 取消或复位。
2. 点击红色按钮或按 Space 只发 estop，Mock 回到阶段 0 并锁定。确认安全后单独点取消复位。终端输入框保留空格输入。数字快捷键仅在 A 面板且焦点离开输入框、下拉框时有效。
3. 点击中断链路，立即离线，约 300 ms 后看门狗锁定。恢复链路后需复位。暂停心跳约 1.5 s 后自动待机并断开，重新连接才能操作。注入坏帧只影响 rx_bad。Mock 按每 50 ms 一个模拟包估算断链期间丢包。
4. 断开再换 B，读分和灯控会更新计分、指示灯与 RX。换 C，发送 ASCII 或 HEX 如 41 00 FF，切换显示格式查看回显。清屏仅清当前显示记录。
5. 同时仅控制一个设备，建议用一个标签页。页面隐藏时停止网页心跳。状态轮询不会续期。真正关闭服务时页面只能报告急停未确认，无法保证物理停机。

## 3. 现有后端对接

由同一 127.0.0.1 HTTP 服务在根目录托管 index.html、app.js、style.css 和 devices.json。禁止跨域，保留后端同源校验。所有 POST 使用 application/json，成功返回 {"ok":true} 或 204，失败返回非 2xx 和 {"error":"原因"}。除题中明确的路径、指令值和许可字段外，下表为本项目约定，真实服务有差异时在 app.js 适配。

|请求|请求或响应示例|
|---|---|
|GET /api/ports|{"ports":[{"port":"SIM-A","profile":"A"}]}，也支持字符串数组|
|POST /api/connect|{"port":"SIM-A","profile":"A"}|
|POST /api/disconnect|{}|
|GET /api/state|见下方，断开时也必须返回状态|
|POST /api/key|{"key":"1"}，值支持 1、2、0、estop，均为字符串|
|POST /api/heartbeat|{"profile":"A"}，每 350 ms 单独发送，返回成功才继续保持控制|
|POST /api/send|{"profile":"C","hex":"41 42"}，单次 1～512 字节|
|POST /api/mock|仅模拟器支持，action 为 cut、bad|

```json
{"connected":true,"online":true,"profile":"A","port":"SIM-A","stage":0,
 "can_load":true,"can_fire":false,"can_send":false,"armed":false,"fault":"",
 "rx_ok":25,"rx_bad":0,"rx_lost":0,"uptime":2,"heartbeat_ms":80,"frames":[]}
```

状态每 160 ms 轮询，超过 600 ms 失效。stage 为整数，许可字段必须是布尔值 true。fault 为无故障空串或故障码，中文映射见 faults。uptime 单位为秒，heartbeat_ms 为距最近网页心跳的毫秒数。丢包读取 rx_lost，缺失显示横线。坏帧率为 rx_bad / (rx_ok + rx_bad)。

B、C 必须返回匹配的 profile 和 can_send。frames 是最近回传数组，例如 [{"id":1,"hex":"41 42"}]，id 在每次连接内从 1 单调递增，界面按 id 去重，以浏览器收到的时间记日志。B 的 score、light 为示例字段。真实后端不要返回 mock:true。

真实服务必须独立核验设备与端口绑定、当前会话、允许的命令、状态和时序，禁止把 A 映射为透传端口。保留硬件看门狗和网页超时逻辑。Mock 的 300 ms 检测依赖操作系统调度，仅用于演示，不能证明硬件实时性。
