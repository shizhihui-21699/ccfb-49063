# Dubline QC · 多语种配音时间轴校对工具

译制片厂做多语种配音时，不同语言译文字数差异很大，而演员「张嘴—合嘴」的口型窗口是片方锁定的；
字数超窗就要压缩措辞或硬塞，又会破坏换气点；压混 BGM 段留给台词的空间更窄；
演员补录的句子还必须与前后已录好的音量、语速衔接；各语言重音落点不同，口型误差容忍度也不同。

本工具把这些约束做成一个可交互的校对工作台：**Ruby 标准库后端负责贴合度/冲突/衔接计算与持久化，
原生 JavaScript 页面负责时间轴可视化、实时测算、导演决策与录音波形分析**。
「塞不进时改译文还是改时间轴」始终由译制导演在界面上拍板，所有决策写入审计记录。

## 快速开始

要求：Ruby 2.6+（仅用标准库 WEBrick，**无需 `gem install`**）；现代浏览器。

```bash
ruby server.rb
# => Dubline QC running: http://127.0.0.1:4567
```

打开 <http://127.0.0.1:4567> 即可。端口可用 `PORT=8080 ruby server.rb` 覆盖。

- 首次启动自动从 `lib/dubline/seed.rb` 生成一份完整演示项目并写入 `data/studio.json`（JSON 文件存储，原子写入）。
- 页面右上角「重置演示数据」或 `curl -X POST http://127.0.0.1:4567/api/reset` 可随时恢复种子数据。
- 自检引擎判定（不启动服务器）：`ruby scripts/check_engine.rb`
- 浏览器端到端冒烟（需要本机 Chrome，自动跑通三个视图 + 决策 + 补录提交流程并截图到 `/tmp/dubline-shots/`）：
  `node scripts/browser_smoke.mjs`

> 页面「载入本地画面」可选择片方视频/音频（如源片 `.mov`），用浏览器本地播放并驱动时间轴播放头；
> 文件不会上传。补录音频同样只在本机用 Web Audio 分析时长/峰值/RMS/波形，响度字段可按棚内 DAW 的 LUFS 读数修正。

## 演示剧本（内置数据已覆盖全部典型冲突）

项目《北境列车 · 站台告别》S07：8 个固定口型窗口 × 4 个语言版本（普通话 / 日本語 / Español / العربية），
含 2 个压混音乐区段（其中 M1 带 4 个锁定重拍）、23 条棚内录音与 6 条历史决策。

推荐体验路径：

1. **总览**：6 张统计卡 + 12 条「待导演决策」队列，按严重度排序；顶部是两条补录衔接告警
   （`T-C04-ZH-2` 林岚补录偏轻 2.5 LU、语速快 27%，判定「衔接突兀」；`T-C05-ES-1` 偏轻 1.8 LU 预警）。
2. **时间轴校对**：切换语言（默认普通话），查看口型窗口（虚线框）、译文需求时长条（绿/橙/红）、
   口型菱形锚点、粉色换气点、紫色压混音乐段与锁定重拍；缩放后点击任意台词块进入抽屉。
3. **C02 / 普通话（头条案例）**：现译 15 字，压混段 A 把语速上限压到 5.1 汉字/s，
   极限塞入仍超 640ms → 红色「塞不进」。三张压缩候选中「我知道，可我今晚得走。」(9 字) 可自然容纳；
   也可在编辑器改稿，停止输入 0.35s 后实时测算。
4. **C06 / 普通话**：长句 + 压混段边缘，时间轴推荐「后延 850ms」；
   把 Δend 改成 `2000` 点「校验调整」，会同时报出**撞 C07 安全间隙**和**撞 M2 锁定重拍 00:28.0**。
5. **C04 / Español**：已有一条导演批准的时间轴决策（起点 −300ms / 终点 +1000ms），
   有效窗口 2600→3900ms，长译文转为可容纳——展示「改时间轴」路径及其冲突校验。
6. **C02 / 日本語**：导演已选择「强行塞入」（±90ms 最严容忍带 + 加速风险已记录）。
7. **补录衔接**：在 C04/普通话 分组查看 `T-C04-ZH-2` 的响度/语速双仪表与增益/放慢建议；
   点「填入『校正补录』示例」→ 提交，得到与 C03/C05 已录句「衔接合格」的新 take，可「设为采用」。
   也可以载入自己的录音文件走真实 Web Audio 分析。

## 核心模型

### 语言画像（`languages`）

每种语言独立配置：计时单位与计数口径（汉字 / 日语モーラ（汉字按 2 拍、假名 1 拍）/ 拉丁语音节（元音连续段）/
阿拉伯字母）、自然语速 `rate`、可听懂语速上限 `max_rate`、**口型误差容忍带** `lip_tolerance_ms`
（日语 ±90 最严，普通话 ±130，西语 ±170，阿拉伯语 ±200）、最小换气间隙、标点停顿表、重音/口型说明、RTL。

### 贴合度判定（`lib/dubline/fit_engine.rb`）

```
natural_need_ms = 单位数 / rate * 1000 + 标点停顿之和
cram_need_ms    = 单位数 / (max_rate * 相交压混段 cap_factor) * 1000 + 标点停顿 * 0.65
```

- `ok`：自然需求 ≤ 窗口，且余量 ≥ 该语言口型容忍度；
- `tight`：自然放不下但极限压缩可塞入（并计算句读平均间隙是否低于最小换气量 → 换气风险）；
- `overflow`：到语速上限仍超时，必须压缩译文或调整时间轴。

同时输出：所需语速与语速比、自然/极限溢出毫秒、**至少需压缩的单位数**、建议延长毫秒、
相交音乐段及其清晰度系数与锁定重拍、候选稿各自的判定。

### 时间轴冲突校验与方案（同文件 `check_adjustment / propose`）

调整按**语言轨独立**生效（各语种有自己的配音时间轴），`timeline_override = {delta_start_ms, delta_end_ms}`：

- 与相邻 cue 的有效窗口保留 ≥ 120ms 安全间隙（邻居若已有同语言调整也计入）；
- 延长/移动区间不得越过压混段 `locked_beats_ms` 锁定重拍；
- 方案生成器给出「仅后延 / 仅前移 / 前后分摊」三种建议并逐一校验，自动推荐第一个无冲突方案。
- 导演批准时间轴决策时后端会再次校验，冲突返回 422 与完整冲突列表，决策不会落库。

### 补录衔接（`lib/dubline/continuity.rb`）

每条 take 与**同语言、前后相邻 cue 的「采用中」录音**均值比较（并对照本句旧采用条）：

- 响度差 `ΔLUFS`：≥1.5 预警、≥2.5 判定突兀，给出增益 dB 建议；
- 语速差 `Δ%`（单位/秒）：≥8% 预警、≥15% 突兀，给出目标语速与速度倍率/时长变化；
- 报告含逐维度说明、仪表数据与可执行建议；全部 take 的报告随 `/api/state` 下发，驱动总览与补录页告警。

### 导演决策（`POST /api/decisions`）

四种决策，均带导演署名、说明、时间戳并进入 `decisions` 审计流与 `activity` 动态：

| choice | 含义 | 落库效果 |
|---|---|---|
| `compress` | 压缩译文 | 采用候选稿 `candidate_id`，或把编辑器文本存为「导演定稿」候选并替换现译 |
| `timeline` | 调整时间轴 | 校验通过后写入该语言 `timeline_override` |
| `force` | 强行塞入 | 记录风险接受 `risk_accepted`，不改文本/时间轴 |
| `defer` | 暂缓/退回 | 仅记录，等待编剧或片方 |

直接保存译文（`POST /api/translations`）会使该语言旧决策失效（决策仍保留在审计流），回到待决策队列。

## HTTP API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/state` | 全量状态：项目/语言/音乐段/8 cue（含每语言 fit、候选 fit、时间轴方案）/takes（含衔接报告）/决策/动态/统计 |
| POST | `/api/fit` | `{cue_id, lang, text?}` 任意草稿实时测算，返回 fit 报告 |
| POST | `/api/timeline/check` | `{cue_id, lang, delta_start_ms, delta_end_ms}` 返回 `{ok:true, check:{ok, conflicts, window_ms,…}}`（信封 ok=请求成功，`check.ok`=无冲突） |
| POST | `/api/translations` | `{cue_id, lang, text}` 保存译文草稿 |
| POST | `/api/decisions` | `{cue_id, lang, choice, director?, note?, candidate_id?/text?, timeline?}` 导演决策；时间轴冲突返回 422 |
| POST | `/api/timeline/reset` | 撤销某语言时间轴调整 |
| POST | `/api/takes` | 提交补录 `{cue_id, lang, actor, label, duration_ms, lufs, peak_db, rms_db, pace_units_per_s, peaks[]}`，返回含衔接报告的 take |
| POST | `/api/takes/:id/activate` | 设为该句该语言当前采用录音（同组其他 take 取消采用） |
| POST | `/api/takes/:id/delete` | 删除录音（WEBrick ProcHandler 不分发 DELETE，故删除也用 POST） |
| POST | `/api/reset` | 恢复种子数据并返回 state |

静态资源：`/` → `public/index.html`，`/app.js`、`/styles.css`、`/favicon.svg` 由 WEBrick 直接服务。

## 目录结构

```
server.rb                     # WEBrick 入口、路由、静态文件、错误处理
lib/dubline/
  seed.rb                     # 演示项目种子（8 cue × 4 语言 + 音乐段 + 23 takes + 决策/动态）
  store.rb                    # JSON 文件存储 + Mutex + 原子落盘
  fit_engine.rb               # 计数/贴合判定/冲突校验/时间轴方案
  continuity.rb                # 补录音量/语速衔接审计
  presenter.rb                # 状态装配、报告字符串化、统计
public/
  index.html                  # 单页骨架（总览/时间轴/补录三视图 + 校对抽屉）
  styles.css                  # 全部样式（响应式）
  app.js                      # 前端状态、渲染、CDP 之外的全部交互、Web Audio 分析
scripts/
  check_engine.rb             # 引擎离线自检（打印 32 个判定与衔接报告）
  browser_smoke.mjs           # Chrome CDP 端到端冒烟 + 截图
data/studio.json              # 运行时数据（自动生成，已加入 .gitignore）
```

## 设计说明与可演进点

- 零 gem 依赖、零前端构建、零外部 CDN：内网/离线译制棚机器上 `ruby server.rb` 即可跑。
- 计数与语速模型是**可解释的工程估算**（按语言画像参数化），数值口径在 `check_engine.rb` 中可逐一核对；
  接入真实 TTS/语音识别或 DAW 导出的精确时长/响度后，可把 `FitEngine` 的需求时长替换为实测值。
- 当前持久化为单文件 JSON（单机单导演工具足够）；多用户/多项目时可把 `Store` 换成 SQLite/PostgreSQL
  （环境中已有 sqlite3 gem 与 Rails），路由与引擎无需改动。
- 压缩措辞目前提供人工预置候选 + 编辑器实时测算；后续可在 `POST /api/fit` 旁接入 LLM 压缩建议
  （按语言画像的单位预算与保留信息点约束生成候选，再经同一 fit 引擎打分）。
- 视频同步目前用浏览器本地文件 + `currentTime` 驱动播放头；生产化可加媒体上传/转码与服务端波形提取
  （环境内有 ffmpeg），take 的音频文件落对象存储、`peaks` 由服务端生成。
