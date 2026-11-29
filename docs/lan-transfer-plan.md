# 局域网线速传输三层架构升级方案（LAN Line-Rate Transfer Plan）

> 目标：在 100% 保留外网 Tailscale 保底、`.ame-upload` 临时文件原子落盘、断点续传与整文件 CRC-32 校验的前提下，打通 **2.5GbE（~285–294 MB/s）** 与 **10GbE（~800–1,100 MB/s）** 局域网满速传输。

---

## 一、架构总览与三层降级链路

```mermaid
flowchart TD
  A["mesh_transfer / 网页文件上传下载"] --> B{"是否同网段跨机 mesh_transfer\n且双端支持 p2pFs:1 ?"}
  B -- "是 (192.168.114.0/24)" --> C["第 3 层：Agent 点对点 HTTP 裸流直传\n(优先 Linux 侧开一次性随机端口 + 32B 单次令牌)"]
  C -- "握手成功" --> D["零群晖 CPU · 跑满 2.5GbE (~290MB/s) / 10GbE (~1GB/s)\n.ame-upload 续传 + 空间预检 + CRC-32 原子转正"]
  C -- "1.5s 连接超时 / 防火墙拦截" --> E["第 2 层：WebSocket 原生 Binary Frame 流转\n(零 Base64 · 局域网 2MB×16=32MB 滑动窗口)"]
  B -- "否 (网页上传下载 / 跨网段)" --> E
  E --> F{"第 1 层：Agent 接入链路类型"}
  F -- "局域网直连 192.168.114.6:8788" --> G["群晖万兆口原生二进制转发 (~250-600 MB/s)"]
  F -- "外网回退 100.65.10.90:8788" --> H["Tailscale 保守窗口 (512KB×8=4MB) 弱网续传"]
```

---

## 二、核心协议与数据契约（Contract Lock）

### 1. 二进制帧编解码规范（`remote/agent/fs-wire.js` & `remote/public/js/fs-wire.js`）
控制消息（`fs-res` / `fs-ack` / `fs-end` / `fs-up-open` / `fs-up-ack` / `fs-up-done`）继续走 JSON 文本帧；文件分块数据在双端握手声明 `binFs: 1` 时走 WebSocket 原生二进制帧（`isBinary === true`）：

| 字节偏移 | 长度 | 字段名 | 说明 |
| :--- | :--- | :--- | :--- |
| `0` | `1 B` | `magic` | 固定 `0x41`（`'A'`） |
| `1` | `1 B` | `version` | 固定 `0x01` |
| `2` | `1 B` | `kind` | `1` = `KIND_CHUNK`（读取返回块），`2` = `KIND_UP`（上传写入块） |
| `3` | `1 B` | `ridLen` | `rid` ASCII 字节长度（`1..64`） |
| `4` | `ridLen` | `rid` | 请求 ID（ASCII） |
| `4 + ridLen` | `8 B` | `value` | `BigUint64BE`：`kind=1` 时为块序号 `i`；`kind=2` 时为文件字节偏移 `off` |
| `12 + ridLen` | 剩余全部 | `data` | 原始文件二进制切片（`Buffer` / `Uint8Array` `subarray`，零拷贝） |

**导出函数签名（`remote/agent/fs-wire.js`，CJS；前端 `remote/public/js/fs-wire.js` 对齐导出 ESM）**：
- `KIND_CHUNK = 1`, `KIND_UP = 2`
- `LAN_CHUNK = 2 * 1024 * 1024`, `LAN_WINDOW = 16`（32 MB 局域网窗口）
- `WAN_CHUNK = 512 * 1024`, `WAN_WINDOW = 8`（4 MB 外网保守窗口）
- `encodeFsFrame(kind, rid, value, dataBuf)` → `Buffer`
- `decodeFsFrame(buf)` → `{ kind, rid, value: Number, data: Buffer } | null`
- `isPrivateLanIp(ip)` → `boolean`（匹配 `192.168.0.0/16`、`10.0.0.0/8`、`172.16.0.0/12`，排除 `127.0.0.0/8`、`169.254.0.0/16` 与 Tailscale `100.64.0.0/10`）
- `listLocalLanIps()` → `string[]`（枚举本机非虚拟物理网卡私网 IPv4，过滤 `tailscale` / `docker` / `vEthernet` / `wsl` / `virbr`）
- `sameSubnet24(ipsA, ipsB)` → `{ ipA, ipB } | null`（匹配同 `/24` 局域网段的最佳 IP 对）

---

### 2. 第 1 层：Agent 双栈连接底座（`server.js` + `agent.js`）
1. **群晖服务端（`remote/server/server.js`）**：
   - `wssAgent` 与 `wssBrowser` 将 `maxPayload` 提升至 `8 * 1024 * 1024`（8 MB）；`wssBrowser` 对普通 JSON 文本帧仍维持 `<= 64 KB`（`fs-up` 除外），但放行 `0x41, 0x01, 0x02` 开头的 `KIND_UP` 二进制帧。
   - 在 `AGENT_SPLIT` 分支中，除监听原有的 `cfg.agent.host`（`127.0.0.1:8788`）外，当 `cfg.agent.lan !== false` 时自动枚举群晖本机 `listLocalLanIps()`（或采用显式 `cfg.agent.lanHost`）额外监听 `ws://<lanIp>:<port>/agent`（监听出错仅打日志不中断启动，且校验入站源 IP 必须满足 `isPrivateLanIp` + 原有 Agent `Bearer` Token）。
   - 连接建立时标记 `ws.isLan = isPrivateLanIp(req.socket.remoteAddress)`；在 `sync` 消息中附带 `lanEndpoints: string[]`。
   - `hello` 消息记录 `ws.binFs = d.binFs === 1`、`ws.p2pFs = d.p2pFs === 1`、`m.platform = d.platform || ''`、`m.lanIps = ...`。
2. **工作站 Agent（`remote/agent/agent.js`）**：
   - 收到服务端 `sync.lanEndpoints` 后持久化至 `~/.ametyping/lan-endpoint.json`（权限 `0600`）。
   - `connect()` 优先读取 `cfg.lanServer` 或缓存的 `lanEndpoints[0]`（若与 `cfg.server` 不同），以 **1200 ms** 握手超时尝试直连群晖 LAN 口；超时或失败立即无感回退 `cfg.server`（Tailscale）。
   - `hello` 上报 `{ binFs: 1, p2pFs: 1, isLan, platform: process.platform, lanIps: listLocalLanIps() }`。
   - `socket.on('message', (raw, isBinary) => ...)` 识别二进制帧并转交 `fsServe.handleBinary(frame)`。

---

### 3. 第 2 层：WebSocket 原生二进制帧流转（Agent + Server + Browser）
1. **Agent 文件读写（`remote/agent/fs-serve.js`、`remote/agent/fs-upload.js`）**：
   - `fs-serve.js`：当请求含 `bin: true` 时，按连接是否局域网选择 `2 MB × 16` 或 `512 KB × 8`，发送 `KIND_CHUNK` 二进制帧；否则保持 512 KB Base64 JSON 100% 兼容。
   - `fs-upload.js`：单块上限 `MAX` 放宽至 `4 * 1024 * 1024`（4 MB），新增 `handleBinary(frame)` 处理 `KIND_UP` 二进制帧，保留 `.ame-upload` 续传、`statfs` 空间检查与 `fileCrc` 心跳校验。
2. **群晖中转层（`remote/server/fs-relay.js`、`remote/server/mesh/transfer.js`）**：
   - `fs-relay.js`：前端发 `{ t: 'hello-web', binFs: 1 }` 声明能力；双端均支持 `binFs` 时启用二进制帧直通转发，局域网 `DRAIN` 提升至 `16 MB`。
   - `mesh/transfer.js`：双端均支持 `binFs` 时，源机发 `KIND_CHUNK` 二进制帧 → 群晖直接对 `frame.data` 增量计算 `crc32Of` 并封装 `KIND_UP` 二进制帧发往目标机（零 Base64 编解码）。
3. **浏览器前端（`remote/public/js/net.js`、`fs-wire.js`、`fs.js`、`fs-upload.js`）**：
   - `net.js` 设置 `ws.binaryType = 'arraybuffer'`，连接打开即发 `{ t: 'hello-web', binFs: 1 }`，收到二进制帧解码后触发 `'fs-bin'`，并导出 `sendBinary(u8)`。
   - `fs.js` 与 `fs-upload.js` 支持原生二进制收发（上传块升至 `1 MB × 16`），保留全部断线重试与 CRC-32 校验。

---

### 4. 第 3 层：同网段 Agent 点对点 HTTP 裸流直传（`remote/agent/lan-p2p.js` + `transfer.js`）
1. **触发条件**：`mesh_transfer` 为 `auto` 模式，且源/目标机器均在线、开启文件/上传权限、均声明 `p2pFs: 1`，且 `sameSubnet24(fromM.lanIps, toM.lanIps)` 命中同网段 IP 对。
2. **防弹窗选边策略**：
   - 一端 Linux + 一端 Windows：**固定由 Linux 端执行 `http.createServer().listen(0, linuxLanIp)`**（源为 Linux 则 Windows 发 `GET` 拉流；目标为 Linux 则 Windows 先 `HEAD` 查 `.ame-upload` 已有字节 `X-Have-Bytes`，再发 `PUT` 从 `have` 偏移续传推流并带 `X-Expected-Crc` 或尾校验）。
   - 同系统互传：默认目标端开临时端口监听 `PUT`，源端主动连接。
3. **安全与秒级降级兜底**：
   - 群晖生成 32 字节 `crypto.randomBytes(32).toString('hex')` 一次性令牌（绑定 `rid`、路径与大小，单次请求消费后立即关闭 `server`，最长空闲 15 秒自动销毁）。
   - 连接端设置 **1500 ms** TCP 连接超时；一旦 P2P 监听或连接失败（如两台 Windows 之间防火墙未放行），服务端收到 `p2p-fallback`（或 3s 握手超时）后**立即无缝切换至第 2 层 WebSocket 二进制帧中转**，对上层调用者完全透明。

---

## 三、无碰撞模块拆分与角色编制（AmeMesh Swarm）

遵循 `ame-team` 紧凑编队与零重叠 `boundaries` 铁律，拆分为 **2 名并行实现 Worker + 1 名独立只读 Verifier**：

| 节点别名 | 角色 & 模型池 | 允许修改边界（`boundaries`） | 核心职责 |
| :--- | :--- | :--- | :--- |
| `worker-core` | `worker` (`flagship`) | `remote/agent/fs-wire.js`<br>`remote/agent/lan-p2p.js`<br>`remote/agent/agent.js`<br>`remote/agent/fs-serve.js`<br>`remote/agent/fs-upload.js`<br>`remote/server/server.js`<br>`remote/server/fs-relay.js`<br>`remote/server/mesh/transfer.js`<br>`remote/server/mesh.js` | 实现 `fs-wire.js` 编解码、第 1 层双路 LAN 优先接入、第 2 层服务端/Agent 二进制帧中转、第 3 层 `lan-p2p.js` 点对点裸流直传与 1.5s 自动回退 |
| `worker-web-test` | `worker` (`fast-coder`) | `remote/public/js/fs-wire.js`<br>`remote/public/js/net.js`<br>`remote/public/js/fs.js`<br>`remote/public/js/fs-upload.js`<br>`remote/test/lan-transfer.test.js` | 实现浏览器端 `fs-wire.js` 与 WebSocket 二进制上传下载，编写覆盖 P2P Pull/Push、1.5s 防火墙回退、断点续传、CRC-32 防篡改与旧版 Base64 兼容的完整测试集 |
| `verifier-net` | `verifier` (`flagship`, `readOnly=true`) | `[]`（严格只读） | 审查 `gitAudit` 边界对账，实跑 `check-static.js`、`lan-transfer.test.js`、`mesh.test.js`、`e2e-mesh.js`、`e2e-upload.js` 并核验吞吐与降级安全性 |

---

## 四、量化验收红线（Stop & Review Gates）
1. `node remote/test/check-static.js` 全量 CJS/ESM 语法与导入导出零错误通过；
2. 新增 `node --test remote/test/lan-transfer.test.js` 覆盖：① Linux-Pull / Linux-Push 双方向 P2P 大文件传输与 `.ame-upload` 续传 + CRC-32 校验；② P2P 端口不通 1.5s 内自动无感回退第 2 层二进制帧；③ 第 1 层 LAN 端点 1.2s 超时自动回退 Tailscale；④ 旧版 Base64 JSON 客户端兼容；
3. 既有回归测试 `mesh.test.js`、`e2e-mesh.js`、`e2e-upload.js` 全绿通过；
4. 部署后在 `huatanshaonian (7920) ↔ dell97` 实测真实跨机大文件传输速度（MB/s）与 CRC-32 完整性。
