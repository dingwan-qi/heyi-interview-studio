# 合议 · AI 群面训练室

一个人也能练的无领导小组面试。可以选一道预设题，也可以输入自己的面试题，分别设定三位队友的性格。限时讨论中可以插话，结束后从复盘跳回自己的原话。

## 本地运行

需要 Node.js 22.13 或更新版本，项目已在 Node.js 24 上验证。首次克隆后先安装锁文件中固定的依赖，再启动服务。

```sh
git clone https://github.com/dingwan-qi/heyi-interview-studio.git
cd heyi-interview-studio
npm ci
npm start
```

在浏览器打开 <http://127.0.0.1:4173>。Windows PowerShell 如限制 npm.ps1，可用 `npm.cmd start`。按 Ctrl+C 停止服务。

初次体验可以选择「校园公共设施预算怎么分？」，等一位队友发言，再提出自己的排序标准。点名一位队友可以请对方接话。随时可以提前结束并查看复盘。

想练自己的题目时，在训练准备页选择自定义题目，粘贴题干及背景材料（最多 2000 字）。也可以给每位队友分别写一段性格描述（每人最多 200 字），例如「先肯定对方，再追问他的判断依据」。留空时使用该队友的默认性格。每场练习单独保存这些设置，刷新房间后可以接着练。

## 用自己的项目练技术讨论

在准备页的「讨论资料」中粘贴公开 GitHub 仓库的首页地址，再点「开始本场训练」。系统会按默认分支的具体提交下载源码快照，收录其中可用的 UTF-8 文本。想先看范围，可以点「导入仓库」，搜索文件路径，打开源码全文。每场最多可以添加四个仓库。

三位队友共用本场的仓库目录。每次发言和复盘会从全文中挑选相关片段，结合当轮问题给出回答。可以直接点名文件、函数或行号，例如「`lib/room.mjs` 中的 `nextTurn` 如何处理迟到的回复？请引用实现」。房间和复盘分别显示可查文件数和本场已用文件数，点引用可打开原文。

仓库导入覆盖源码、测试、配置和文档。二进制文件、常见敏感文件、构建产物、外部子模块和 Git LFS 大文件会被跳过。单个文本文件最多 2 MiB，整个快照最多收录 10000 个文件、32 MiB 正文。下载上限是 32 MiB，展开上限是 128 MiB。超过整仓上限时，页面会提示导入失败。

快照保存在本机 `.data/repositories/`，重新打开房间仍使用同一版本。模型会收到本轮选中的源码片段，后端核对模型提供的引文。旧版正在进行的讨论可在资料栏点「读取完整仓库」，按当时的提交补全目录。

也可以手动上传适合分享给模型的项目文件，包括私有仓库中的文档和源码。上传支持 UTF-8 文本，每个文件最多 256 KiB，每批最多 512 KiB。每场最多添加 12 份手动摘录，每份最多 6000 字符，合计最多 32000 字符。

## 两种练习模式

| 模式 | 队友如何发言 | 复盘如何生成 |
| --- | --- | --- |
| 本地演练（默认） | 根据题目、角色及用户发言的关键词，选择预设话术 | 根据已记录的发言给出规则反馈 |
| 模型模式 | 后端调用兼容 Chat Completions 的模型服务，发送题目、角色和近期发言 | 模型提供观察、建议和原文引用，后端校验每个引用均能在对应的真人发言中找到 |

## 配置 DeepSeek

把 `.env.example` 复制为 `.env`，填写 `DEEPSEEK_API_KEY`。配置项 `TEAM_MODEL_MODE=deepseek` 让三位队友和复盘使用同一个 DeepSeek 模型，`DEEPSEEK_MODEL` 可以指定账户可用的模型。已通过官方 DeepSeek 地址配置 `LLM_BASE_URL`、`LLM_API_KEY` 和 `LLM_MODEL` 的项目可以直接沿用这些值。

重启服务并刷新准备页，右上角会显示 DeepSeek。三位队友共享本场的公开发言，每位队友按自己的性格回应。

## 语音和会话

- 支持语音合成的浏览器可以朗读队友发言。语音输入取决于浏览器的中文语音识别、麦克风权限和设备支持，也可以全程打字。浏览器的语音识别服务可能需要联网。
- 打断会停止当前播报并取消服务端尚在生成的回复。两次真人发言之间，队友最多连续接话两次，随后等你加入。
- 服务端决定讨论的结束时间。默认会话记录保存在本机 `.data/`，配置 MySQL 后从数据库读取，刷新后可以继续。模型模式会把本次练习的讨论文本传给所配置的服务。每场练习沿用创建时的模式，后来配置密钥也不会把旧的本地演练记录发给模型。

## 长对话、流式发言与存储

- 浏览器对 `POST /api/sessions/:id/next` 使用 `Accept: text/event-stream`，逐段显示模型的发言草稿。只有完整输出通过引用、版本校验后才入库和播报。普通 JSON 客户端沿用原接口。复盘一次性校验后展示。
- 第 24 条消息之后，下一次生成会把前 12 条压缩为摘要。之后每积累 12 条旧消息增量更新一次。模型模式会额外请求一次摘要，失败时改用本地摘录。最近 12 至 23 条原话和按问题召回的早期消息同时送入模型。摘要不作为复盘证据。原始消息保留。
- 仓库按重叠片段计算向量相似度，结合文件路径和关键词排序。超过 96 片时先用词法匹配和均匀抽样选候选，完整文本仍可通过工具查询。默认使用字符二元组稀疏向量。启用中文语义检索时，请在 Python 环境安装 `sentence-transformers` 和 `torch`，预先下载 BAAI/bge-small-zh-v1.5，再按 .env.example 设置模型和解释器。Python 仅离线推理。模型冷启动超时或不可用时回退到稀疏向量。
- MySQL 8 使用 `MYSQL_URL` 指向已创建的数据库。应用账户需要 CREATE、SELECT、INSERT、UPDATE 权限，可通过 `HEYI_SQL_PUBLIC_KEY` 指向服务端公钥。应用自动创建 `heyi_rooms` 表，按房间 ID 和 revision 条件更新 JSON 快照。首次访问旧房间会从本机文件导入，不删除旧文件，也不会把后续更新回写到旧文件。仓库快照仍在本机，备份时须一并保存。MySQL 故障会报错，避免切回旧数据。
- `REDIS_URL` 开启 Redis 缓存，房间按版本缓存 15 分钟，向量缓存 24 小时。Redis 不可用时直接查主存储。缓存中可能含有讨论内容，请使用受控的本地实例。访问 `/api/status` 可查看实际存储、缓存和向量模型状态。
- 本机 Windows 专用模式 `HEYI_LOCAL_SERVICES=1` 与外部连接配置互斥。它依赖已安装的 MySQL 8 以及 Ubuntu WSL 中已解包至 `~/.local/share/heyi/redis` 的 Redis 和 liblzf。端口为 13316 和 16389，绑定本机。数据及随机凭据位于 `%LOCALAPPDATA%/HeyiStudio/services`，请勿分享。数据库进程可在关闭网页服务后继续运行。

## 工程实现

- `server.mjs` 提供本地 HTTP API 和静态页面。`lib/room.mjs` 负责计时、插话、版本检查和保存记录。每次提交带请求 ID，避免重试时重复记入同一发言；房间版本号用来丢弃打断前的旧回复。
- `lib/discussion-graph.mjs` 使用 LangGraph.js 编排群面。继续讨论时先选择队友再生成发言，结束时走复盘分支。每次调用推进一个动作，跨请求恢复由房间存储层负责。
- `lib/coach.mjs` 包含题目、三类角色、本地规则和模型适配。复盘的每条建议对应具体消息 ID，界面可定位原话。校验能阻止引用不存在的原话；对原话的解读仍由练习者判断。
- 浏览器端在 `public/`。文字模式可独立运行，语音输入与播报均由浏览器提供。

在项目目录运行 `npm test` 执行回归测试。测试使用本地数据和模拟模型响应，无需密钥。

<details>
<summary>首页插画素材</summary>

使用内置 imagegen 生成，交付文件为 [public/assets/discussion.webp](public/assets/discussion.webp)。生成提示如下：

> Use case: illustration-story. Asset for the right half of a calm modern Chinese interview practice app's dark forest teal hero card. Editorial paper cut style relief illustration viewed from high above, four simplified students of different hairstyles gathered around a rounded cream/seafoam oval seminar table, natural gestures, small simple paper notes and one peach notebook, quiet convivial learning space. Flattened graphic 3D paper-cut shapes, subtle tactile print grain, sophisticated restricted palette of mint greens, forest teal, ivory and one burnt orange accent. Beautiful balanced compact silhouette, all subjects completely in frame, wide landscape ~3:2 composition, transparent surroundings for blending into a dark teal card. No text, no letters, no words, no logos, no watermark, no rectangular background panel.

</details>

## 许可证

本项目使用 [MIT 许可证](LICENSE)。
