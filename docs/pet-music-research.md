# 桌宠音乐播放器与本地音乐系统调研备忘（2026-12-15）

## 1. 结论与当前决策

- **当前决策**：暂不在桌宠（Femme Soule）内增加音乐播放器功能，吧台左侧**留声机**继续保留为「桌宠一键静音开关」。
- **搁置原因**（依据：本机实测与方案评估）：
  1. 日常主力播放器为**网易云音乐**，但 Windows 原生媒体控制（SMTC）仅提供基础播放控制，**不支持红心/收藏、歌单选择与搜索点歌**；在桌宠上做一个无法点红心的半残遥控器意义不大。
  2. 网易云无官方开放 API，非官方接口存在登录态 Cookie、VIP/版权限制与风控失效问题，不适合为桌宠维护。
  3. 若后续希望把存量本地音乐整理成长期可控的个人曲库，可在群晖 NAS 上另起一套轻量本地音乐系统（见第 4–5 节），届时再考虑是否接入桌宠留声机。

---

## 2. 网易云音乐接入可行性（本机实测）

2026-12-15 在本机（Windows，`cloudmusic.exe` 位于 `C:\Program Files (x86)\Netease\CloudMusic\cloudmusic.exe`）通过 WinRT `GlobalSystemMediaTransportControlsSessionManager` 实测结果如下：

| 方案 | 依据类型 | 实测 / 可实现能力 | 局限与风险 | 结论 |
| :--- | :--- | :--- | :--- | :--- |
| **Windows SMTC 联动** | 本机实测 | `cloudmusic.exe` 已原生注册独立 SMTC 会话（与 Chrome 等分离），可实时读取播放状态、曲名、歌手、专辑封面，并定向发送播放/暂停、上一首、下一首 | 协议本身**无红心/收藏、歌单列表、搜索点歌**字段；网易云全局热键只能盲发，无法确认当前是否已红心，易误取消 | 暂不做 |
| **本地目录 + 游戏原声 BGM** | 包体核查 + 方案评估 | 可离线播放本地音频或游戏原声 BGM，完全可控（音量/列表/循环） | 无法访问网易云在线曲库与个人歌单 | 留作备选 |
| **非官方接口拉网易云流** | 方案评估 | 理论上可拉歌单与部分音频流 | 无官方 API，需 Cookie，VIP/无版权曲目受限且易随风控失效 | 不推荐 |

### 附：本机验证 SMTC 会话的只读命令（PowerShell 5.1）

```powershell
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]
function Await($WinRtTask, $ResultType) {
  $netTask = $asTaskGeneric.MakeGenericMethod($ResultType).Invoke($null, @($WinRtTask))
  $netTask.Wait(-1) | Out-Null; $netTask.Result
}
[Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager, Windows.Media.Control, ContentType=WindowsRuntime] | Out-Null
$mgr = Await ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager]::RequestAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionManager])
foreach ($s in $mgr.GetSessions()) {
  $info = $s.GetPlaybackInfo()
  $props = Await ($s.TryGetMediaPropertiesAsync()) ([Windows.Media.Control.GlobalSystemMediaTransportControlsSessionMediaProperties])
  Write-Output "App=$($s.SourceAppUserModelId) Status=$($info.PlaybackStatus) Title=$($props.Title) Artist=$($props.Artist)"
}
```

---

## 3. 游戏本体原声 BGM 核查（包体核查）

2026-12-15 通过 `tools/femme_pack_iostore.py` 的 `IoStoreReader` 只读扫描游戏包 `PUKEY_GODDESS_SHOT_TRICK-Windows.utoc`：

- `/Audio/BGM/` 下存在 **31 首**原声 BGM（`bgm010.ubulk` ~ `bgm210.ubulk`，含多阶段变奏）。
- 当前 `tools/build-femme-pack.py` 仅解包 `/Audio/SE/`、`/Audio/ME/` 与 `/Audio/Voice/`，**未解包 BGM**。
- 日后若需要酒吧离线背景音乐，可直接复用 `IoStoreReader` + `vgmstream-cli` 解包到本地皮肤包目录（不进 Git）。

---

## 4. 个人本地音乐系统备忘（暂不实施）

### 4.1 定位判断（方案评估）

- **替代不了**：网易云的每日推荐、私人雷达与评论区。
- **适合定位**：依托现有群晖 NAS（2.5GbE 局域网 + 外网可访问）与已有存量音乐文件，作为**永久无损唱片柜 / 同人、Vocaloid、游戏 OST 冷库**与网易云共存，避免版权下架、变灰或音源被替换。
- **未来与桌宠联动优势**：具备完整标准 API，后续若重新考虑桌宠留声机控台，可原生支持**双向红心（`star`/`unstar`）、切歌单、封面与歌词**，不受 SMTC 限制。

### 4.2 推荐组件组合

| 角色 | 推荐软件 | 部署 / 使用说明 |
| :--- | :--- | :--- |
| **曲库服务端** | **Navidrome** | 群晖 NAS 上单 Docker 容器，Go 编写、内存占用较低（约数十 MB），只读挂载现有音乐目录不改原文件结构；原生兼容 **OpenSubsonic** 标准 REST API |
| **标签与歌词整理** | **MusicTagWeb**（NAS Docker）或 **Mp3tag**（Windows） | 针对华语/日系/ACG 曲目批量补齐专辑封面、内嵌标签（Title/Artist/Album）与逐行 `.lrc` 歌词；整理完成后无需常驻 |
| **Windows 客户端** | **Feishin** / Navidrome Web | 开源桌面端，原生支持 Navidrome 歌单、红心、歌词与转码 |
| **移动端客户端** | iOS：**Amperfy** / **Arpeggi**；Android：**Symfonium** / **Tempo** | 均通过 OpenSubsonic 接口直连 NAS |

---

## 5. 网易云歌单迁移到自建库的流程与避坑

Navidrome 原生支持标准 **`.m3u8` 播放列表**（纯文本，每行一条相对于音乐根目录的路径），放入音乐目录后扫描即可按原顺序还原为歌单，无需逐首手动重建。

### 5.1 推荐迁移顺序

1. **检查文件格式**：若存量文件中混有网易云下载的加密 `.ncm`，需先用开源工具（如 `ncmdump`）一次性转回原始 `.flac` / `.mp3`；标准音频格式可直接保留。
2. **先整理本地标签**：优先用 MusicTagWeb / Mp3tag 把本地文件的内嵌 Title / Artist / Album 与封面补齐。**务必先整标签再做歌单匹配**，否则文件名不规范（如 `01.flac`、日文原名与中文译名混杂）会导致大量漏配。
3. **导出网易云歌单清单**：
   - 公开歌单：直接通过歌单分享链接中的 `id` 导出 `歌名 - 歌手` 清单。
   - 私密歌单（如「我喜欢的音乐」）：可在网易云内临时全选复制到一个新建公开歌单，导出清单后删除临时歌单，无需向第三方提供账号 Cookie；或本地只读解析网易云客户端缓存数据库。
4. **自动模糊匹配生成 `.m3u8` 与缺曲表**：
   - 脚本读取本地文件的内嵌标签与文件名，忽略 `feat.`、括号标注、全半角与繁简差异后，与歌单清单自动匹配。
   - 同时输出两份结果：
     - `歌单名.m3u8`：放入 NAS 音乐目录供 Navidrome 自动导入；
     - `missing_歌单名.txt`：列出本地尚未收录的曲目，后续按需补齐即可。

### 5.2 分步试水建议

日后打算启用时，不必一次性处理全部存量：先拿 1–2 个常听文件夹只读挂载到 NAS 上的 Navidrome 试跑一周，确认手机/电脑客户端体验顺手后，再批量补标签和导歌单。
