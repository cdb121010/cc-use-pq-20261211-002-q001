

# 标本成像台架物证

成像台试验组件处理一个合成图块。组件先记入准备区，在满足质量门槛时把图块编号和统计值发布到结果区。台架用于复核升级前后的一次实际执行，以及组件异常退出前是否已经改写结果区。现场为了保住成像头的会话状态，同一实例还可以按给定顺序连续处理下一张图块；每轮进入前和退出后的三个区域都单独留证。所有输入都是人工构造的整数样本。

## 运行

使用 Linux、Node.js 24.22.2 和 npm 11.19.1。执行、构建及校验均使用 Node.js 内置功能。构件字节由仓库内的台架样本生成。

```sh
npm run build
npm test
npm run acceptance
```

`build` 对源码执行语法检查，解析并验证台架的 Wasm 构件。`test` 覆盖执行边界、调用点、结果判定、会话连续性、重放及存档。`acceptance` 走真实命令行，同时核对运行结果、证物大小和采集进程的峰值内存。工况选项可通过 `node tests/acceptance.mjs trap` 单独复演，会话工况用 `node tests/acceptance.mjs session`。产出只写调用方指定的本地存档，集成验收使用临时目录。

```sh
node src/cli.mjs catalog
node src/cli.mjs run --store ./build/witnesses --artifact reference --case fixtures/bright.json
node src/cli.mjs run --store ./build/witnesses --artifact early --case fixtures/bright.json --metrics
node src/cli.mjs session --store ./build/witnesses --artifact interrupted \
  --case fixtures/session-first.json --case fixtures/session-second.json --on-trap continue
node src/cli.mjs list --store ./build/witnesses
```

`run` 打印完整证物编号，可用于下面的 `ID`。带 `--metrics` 时，一并返回墙钟耗时、该 Linux 进程峰值 RSS、采样次数和规范证物的字节数。计量不参与证物编号。`session` 接受重复的 `--case`，在同一 Wasm 实例内按顺序处理 1 至 16 张图块；`--on-trap` 决定发生陷阱后继续会话还是就地结束，缺省为 `end`。

| 命令 | 用途 |
| --- | --- |
| `verify --store DIR ID` | 复算编号、原始字节身份与报告，输出校验后的摘要 |
| `inspect --store DIR ID` | 查看全部报告及函数表；会话证物显示逐轮摘要 |
| `inspect --store DIR ID --round N` | 查看会话中第 N 轮的报告，可继续叠加下面的细查视图 |
| `inspect --store DIR ID [--round N] --stage K` | 回查当次采样的函数、指令文件偏移、附近原字节和指令 |
| `inspect --store DIR ID [--round N] --function K` | 按二进制内的函数编号查看观测和终止位置 |
| `inspect --store DIR ID [--round N] --region ZONE` | 查看进入前、运行前和运行后的区域快照及连续变化区间 |
| `compare --store DIR LEFT RIGHT [--left-round N --right-round N]` | 核对选定轮次的阶段或字节分歧、终点和发布区，并列出两侧进入前边界 |
| `replay --store DIR ID` | 在相同本地构件与运行时重做整段会话或单次执行并比较原编号 |
| `list --store DIR --limit N --after ID` | 按证物编号翻页检查存档，单条损坏会显示其状态 |
| `sweep --store DIR --artifact NAME --case FILE --radius N` | 扫描给定上限周围的一组实际工况，存下每轮证物并标出跨越和缺证区间 |

工况文件为 UTF-8 JSON，schema 为 1，`name` 是短标签，`pixels` 是 4–32 个 0 到 255 的合成字节，`limit` 在 1–8160，`slot` 在 1–65535。比较使用像素、限制及槽位，标签不影响工况等价性。组件使用单页线性内存，输入区始于 16，草稿区始于 128，发布区始于 256。草稿与发布区按小端 32 位字记录元素数、总量、槽号和发布标志。准备完成且总量不超过阈值时可发布。正常拒绝后发布区仍保持原样。

运行只接受仓库内的构件。每次执行创建独立 worker 和 Wasm 实例；会话的各轮共用同一实例和同一段线性内存，只重新初始化输入区，因此上一轮留在草稿区或发布区的字节可以在下一轮的边界快照里原样看到。观测到达上限时记录未完成，执行超时直接失败且不封存。程序使用受控回调捕获实际 Wasm 帧和指定内存。帧只有在与原字节的指令起点、调用目标及入口相符时才可为阶段归因。项目反汇编器支持台架所用的 Wasm 1.0 指令子集。 `verify` 可离线检查证物内部一致性，包括相邻轮次的内存边界是否首尾相接； `replay` 还要求本地构件与运行时精确对应，SHA‑256 用于一致性和不可混淆的引用。

可证明的正常结果为 `published` 和 `declined`。其它运行可能在保持发布区清洁时发生 `trapped`，也可能在异常前已经留下字节而成为 `unsafe-publication`，或因阶段证据不足显示 `incomplete`。每轮还会给出草稿区和发布区的来源判定：`fresh`/`confirmed` 表示本轮有经现场归因的准备或发布动作，`residue`/`inherited` 表示字节原样沿用上一轮的残留，`changed` 表示未经观测的改写，`empty` 表示该区既没有字也被触碰。即使第二轮得到的字节与上一轮残留完全相同，`fresh` 与 `residue` 也能把「重新准备」和「只沿用残留」分开。本轮若未重新确认发布区，即使返回成功也不会签发，而是给出 `stale-publication`；`issued` 只在 `published` 时为真。`afterPublication` 可用于查验实际残留。

普通本地文件系统内，每条证物先完整写入暂存文件，再原子接入摘要路径。相同结果复用原文件，损坏对象需要人工核对。单轮证物上限 256 KiB；一次 16 轮、每轮 32 像素的会话证物整体上限为 96 KiB，实际约 24 KiB。证物内携带该次实际模块字节和运行方法所需的输入。完整证物用于本地读取与验证；会话中的任一轮都可凭编号单独复核，不依赖在跑实例。

