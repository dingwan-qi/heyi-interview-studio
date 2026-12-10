# 合议 · AI 群面训练室

一个人也能练的无领导小组面试。可以选一道预设题，也可以输入自己的面试题，分别设定三位队友的性格。限时讨论中可以插话，结束后从复盘跳回自己的原话。

## 本地运行

需要 Node.js 22.13 或更新版本，项目已在 Node.js 24 上验证。没有第三方运行依赖，首次克隆后可以直接启动：

```sh
git clone https://github.com/dingwan-qi/heyi-interview-studio.git
cd heyi-interview-studio
npm start
```

在浏览器打开 <http://127.0.0.1:4173>。Windows PowerShell 如限制 npm.ps1，可用 `npm.cmd start`。按 Ctrl+C 停止服务。

初次体验可以选择「校园公共设施预算怎么分？」，等一位队友发言，再提出自己的排序标准。点名一位队友可以请对方接话。随时可以提前结束并查看复盘。

想练自己的题目时，在训练准备页选择自定义题目，粘贴题干及背景材料（最多 2000 字）。也可以给每位队友分别写一段性格描述（每人最多 200 字），例如「先肯定对方，再追问他的判断依据」。留空时使用该队友的默认性格。每场练习单独保存这些设置，刷新房间后可以接着练。

## 用自己的项目练技术讨论

在准备页的「讨论资料」中粘贴公开 GitHub 仓库的首页地址，再点「开始本场训练」，系统会先读取仓库，成功后才进入讨论。想先看队友能读到什么，可以点「导入仓库」，预览摘录并移除无关文件。也可以直接上传 UTF-8 文档、依赖清单或源码，例如 `README.md`、`package.json`、`go.mod` 或 `Dockerfile`。

房间和复盘会显示本场的资料数量。还没选题时，导入文件会填入一道可编辑的技术栈讨论题。你也可以直接问「从这些文件能确认哪些依赖？如果用户量增加，哪项技术选择最先需要重新评估？」

仓库导入使用 GitHub 的公开只读接口，按默认分支的具体提交选取最多 8 个文件（合计最多 24000 字符），不克隆或执行项目。私有仓库可以手动选择适合分享的本地文件。上传文件每个最多 256 KiB，每批最多 512 KiB。每场最多保留 12 份摘录，每份最多 6000 字符，总计最多 32000 字符；预览展示实际保留的内容。目前支持纯文本项目资料，PDF、Word 和图片请先转为文本。

模型会收到本场选中的摘录。后端会核对模型提供的文件引用和引文。点击讨论或复盘里的文件名，可以打开原文并核实技术判断。资料保存在本机的会话记录里。请选择可以分享给模型的内容，训练室会拦截常见密钥文件名和部分密钥格式。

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
- 服务端决定讨论的结束时间。会话记录保存在本机 `.data/`，刷新后可以继续。模型模式会把本次练习的讨论文本传给所配置的服务。每场练习沿用创建时的模式，后来配置密钥也不会把旧的本地演练记录发给模型。

## 工程实现

- `server.mjs` 提供本地 HTTP API 和静态页面。`lib/room.mjs` 负责房间计时、队友选择、发言次序和保存记录。每次提交带请求 ID，避免重试时重复记入同一发言；房间版本号用来丢弃打断前的旧回复。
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
