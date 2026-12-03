# Automotive Dashboard

基于 Tauri 的 macOS 汽车仪表盘。通过 CANable 2.0 和 OBD 接口读取车辆实时数据，提供中文仪表、最近 60 秒趋势和演示模式。

## 连接车辆

1. 通过 USB 把 CANable 接到 Mac，再通过 OBD 线接到车辆，打开车辆点火。
2. 打开客户端。检测到唯一串口时会尝试连接，也可在右上角选择串口后手动连接。
3. 默认使用 **通用 OBD-II** 配置。选择其他车辆配置前，先断开当前连接。

通用配置查询车辆声明支持的标准 PID，包括发动机转速、车速、冷却液温度、机油温度、进气温度、油箱液位、歧管压力和控制单元电压。可用项目随车辆变化。支持 ISO 15765-4 的 11 位与 29 位经典 CAN 地址，自动探测 500 和 250 kbit/s。

**Audi A5 扩展**是可选车辆配置，可读取已验证的变速箱油温、四轮轮速、方向盘转角和蓄电池数据。扩展值依赖年款与控制单元版本。读取只使用 OBD-II Mode 01 和 UDS ReadDataByIdentifier。

## 构建与启动

需要 macOS、Rust、Tauri 1.x CLI 和 Xcode Command Line Tools。当前使用 Rust 1.89.0 与 Tauri CLI 1.6.6。界面使用静态 HTML/CSS/JavaScript。

```bash
cargo +1.89.0 tauri dev
cargo +1.89.0 tauri build --debug --bundles app
```

应用包位于 `src-tauri/target/debug/bundle/macos/Automotive Dashboard.app`。在浏览器打开 `ui/index.html` 可体验演示模式。

## 数据来源

- 适配器命令参考 [CANable 2.0 固件文档](https://github.com/normaldotcom/canable2-fw)。
- 可选 Audi 配置参考 [OBDb/Audi-A5](https://github.com/OBDb/Audi-A5)，信号定义使用 [CC BY-SA 4.0](https://creativecommons.org/licenses/by-sa/4.0/)。
