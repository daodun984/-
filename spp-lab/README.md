# SPP Lab · 镖架与基地靶控制台

下载仓库并解压，用桌面版 Chrome 或 Edge 打开 [bt_web.html](bt_web.html)。此文件已包含样式、脚本与设备配置。

- [操作说明](怎么用这个遥控器.md)
- [前端接入与协议对照](项目资料/前端接入.md)
- [开发源码与测试](项目资料/开发版/)

镖架蓝牙直连为只读监测。镖架的控制与急停请求需要原工程提供的同源本机 HTTP 服务，仓库中的 Python 模拟器不能代替实机服务。基地靶直连会写入指令，使用前请核对设备和固件格式。页面不提供物理安全保证。

## 构建与测试

在本目录下的 `项目资料/开发版` 内执行以下命令。构建脚本会更新本目录的单文件页面。

```sh
node build_frontend.cjs
node test_frontend.cjs
node test_match.cjs
node test_bluetooth.cjs
python -B -m unittest -v
```

这些测试使用模拟串口或内存状态。未对真实硬件进行验证。
