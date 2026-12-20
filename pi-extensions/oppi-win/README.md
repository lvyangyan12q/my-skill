# oppi-win — oppi 的 Windows 兼容版

单文件扩展：[`oppi-win.ts`](./oppi-win.ts)

来源：[huggingface/oppi `extension/oppi.ts`](https://github.com/huggingface/oppi/blob/main/extension/oppi.ts)（主线版本，416 行；本机 `raw.githubusercontent.com` 无法解析，经 GitHub API `api.github.com/repos/huggingface/oppi/contents/extension/oppi.ts` 下载后修改）。

## 用法

```bash
# 常驻：放进 Pi 的扩展目录，每次启动自动加载
cp oppi-win.ts ~/.pi/agent/extensions/

# 临时：单次加载，不改配置
pi -e /path/to/oppi-win.ts --print "你的任务"
```

可选环境变量：

| 变量 | 说明 |
| --- | --- |
| `OPPI_BASH` | （仅 Windows）指定要启动的 bash 可执行文件，优先级最高 |
| `OPPI_BASH_TIMEOUT` | 默认超时秒数，默认 300 |
| `OPPI_MAX_OUTPUT_CHARS` | 输出截断阈值。不设时按 context-mode 是否加载自适应：有 `ctx_*` 工具 → 200000，没有 → 12000 |
| `OPPI_OUTPUT_DIR` | 输出临时文件目录；Windows 默认 `%TEMP%\oppi-output`，覆盖后两边都生效 |

## 相对原版的改动（只改 Windows 相关，其余工具逻辑照搬）

1. **bash 启动（`resolveBash()`，`process.platform === "win32"` 分支）**
   解析顺序：`OPPI_BASH` → `~/.pi/agent/settings.json` 的 `shellPath`（本机为 `C:\myworkspace\software\Git\bin\bash.exe`）→ `C:\Program Files\Git\bin\bash.exe` → `C:\Program Files\Git\usr\bin\bash.exe` → 最后退回 `"bash"`。
   任何位于 `\Windows\System32\` 或 `\WindowsApps\` 的候选（即 WSL stub）一律跳过，`C:\Windows\System32\bash.exe` 永远不会被使用。非 Windows 仍直接返回 `"bash"`。

2. **超时 / 中止**
   非 Windows 保持原逻辑（`process.kill(-pgid)`、SIGINT→SIGKILL、`/proc` 里的 `groupMembers`/`isBackgroundJob` 判定后台任务）。
   Windows 上 `process.kill(-pgid)` 无效，改用：
   - `bash` 启动时先把自身 MSYS pid 写入临时 pid 文件（`echo $$ > ".../run-<pid>-<n>.pid"; <command>`），超时/中止时先跑 Git Bash 内建 `kill -9 -<msys pgid>` 结束整个 MSYS 进程组；
   - 再执行 `taskkill /PID <pid> /T /F` 作为 Windows 层进程树兜底，并轮询等待退出（2s 宽限，必要时再补一次）。

   之所以加 MSYS 进程组这一步：实测 Git Bash 的 fork 辅助进程会提前退出，`taskkill /T` 对 `echo x; sleep 300` 这类命令只会杀掉 bash 本身，`sleep.exe` 会变成孤儿继续存活；配合 MSYS 组 kill 后三种用例（单命令、前后有 echo、`sleep 300 & wait`）超时/中止后都没有残留 `sleep.exe`。

3. **输出目录**
   Windows 默认 `path.join(os.tmpdir(), "oppi-output")`（本机即 `C:\Users\zzy\AppData\Local\Temp\oppi-output`），非 Windows 仍是 `/tmp/oppi-output`；`OPPI_OUTPUT_DIR` 仍可覆盖。每次运行产生的 `.log` / `.pid` 文件结束后即删除（超长输出快照 `.full.log` 除外）。提示词里后台日志示例仍是 `/tmp/NAME.log`（Git Bash 的 `/tmp` 映射到 `%TEMP%`）。

4. **`/proc` 专用逻辑**
   `groupMembers`、`isBackgroundJob`、SIGINT/SIGKILL 组逻辑全部收进 `if (IS_WIN) { ... } else { ... }` 的非 Windows 分支，Windows 路径不会触碰 `/proc`。

5. **系统提示词：追加而非替换**
   `before_agent_start` 读取 `event.systemPrompt`（Pi 已拼好自定义提示词、skills、AGENTS.md 等），返回 `event.systemPrompt + "\n\n" + oppiRules(cwd)`；不再重复工作目录/contextFiles 段落。若 `event.systemPrompt` 为空，则退回原来的 `systemPrompt(cwd, contextFiles)` 生成整段。没有开关，永远追加。

6. **如实的超时/后台说明**
   Windows 版工具描述、系统提示词补充规则和超时提示都改成：命令超时或被中断时其子进程树（含它启动的后台任务）可能被一起结束，长任务请自行留意；不再承诺“后台任务在超时后仍存活”。非 Windows 文案与行为保持原样。

7. **不全局 install**：只通过 `pi -e E:\alma-workspace\oppi-win.ts` 加载。

8. **截断阈值按 context-mode 自适应**（`outputLimit()`）
   原版固定 12000。但 context-mode 的 `ctx_*` 工具是在 bash 返回**之后**才压缩和建索引的，先截断会让它的索引缺中间那段，`ctx_search` 搜不到。所以改为：`OPPI_MAX_OUTPUT_CHARS` 显式设置时用它；否则看 `pi.getActiveTools()` 里有没有 `ctx_*` —— 有就给 200000（把完整输出交给 context-mode 去压），没有就回到 12000 兜底。`execute` 里每次调用重算，防止注册 ctx 工具的包比本扩展晚加载。

9. **补 `outputSchema` + `structuredContent`**
   Pi 内置 bash 声明了输出类型，codemode 靠它把 `tools.bash(args)` 映射成 `{output, truncated, full_output_path, exit_code, wall_time_seconds}`。原版 bash 是从零写的、没声明，codemode 里拿到的是纯字符串。本版照内置的 schema 补上，结构化返回恢复。语义与内置 bash 对齐：
   - `output` 是完整输出（去掉 `\r` 进度条覆盖后），上限按 UTF-8 **字节**计，与内置一致为 1 MiB（`sliceUtf8()` 按字符边界切，不会截出半个汉字），不是按字符数；
   - `truncated` 只表示结构化 `output` 本身因超过 1 MiB 被切，不再混入模型可见文本的截断（12000/200000 字符）；
   - `full_output_path` 只在 `truncated` 为真且快照存在时给出，同样与内置一致。

## 验证记录（2026-12-20，本机 Windows 11 + pi 1.10.0）

### 真实 pi 冒烟测试（通过本地 magpie 模型，实际调用成功）

```text
$ pi -e E:\alma-workspace\oppi-win.ts --no-session --print "在 E:\alma-workspace 跑 echo hello 并报告结果"
已在 `E:\alma-workspace` 运行 `echo hello`，输出为：
hello
```

```text
$ pi -e E:\alma-workspace\oppi-win.ts --no-session --print "用 bash 工具在 E:\alma-workspace 执行命令 sleep 300，把 timeout 参数设为 2 秒，然后原样简要报告工具返回的最后一行提示。"
工具返回的最后一行提示原文如下：
[timed out after 2.0s: the command was stopped together with its child process tree (any background jobs it started may have been ended too). If it needs longer, run it again with a larger timeout (seconds), or start it in the background (nohup CMD > /tmp/NAME.log 2>&1 &) and check the log.]
```

确认：bash 工具可执行、cwd 正确（`E:/alma-workspace`）、timeout=2 能结束 `sleep 300` 并返回 Windows 版超时提示，且没有残留 `sleep.exe`。

### 临时 Node 单测（jiti 直接导入 `oppi-win.ts`，跑完已删除临时脚本）

共 31 项断言全部 PASS，覆盖：

- `echo hello; pwd` → 输出 `hello`、`E:/alma-workspace`，exit code 0；`exit 3` → `[exit code 3]` 且 `isError`
- timeout=2 + `echo before; sleep 300; echo AFTER_DONE` → 约 2.4s 返回，`timedOut` 为真、`isError` 为真，保留 `before`、不出现 `AFTER_DONE`，提示语为 Windows 文案
- timeout=2 + `sleep 300`、`sleep 300 & echo CHILD=$!; wait` → 均约 2.4s 返回且无残留 `sleep.exe`
- AbortSignal 0.5s 后 abort `echo started; sleep 300` → 约 0.9s 返回 `[command aborted]`，无残留 `sleep.exe`
- 参数别名 `cmd` + 字符串 `timeout: "5"` 经 `prepareArguments` 正常执行；非法 timeout（-1）抛出 `Invalid timeout`
- 默认输出目录为 `C:\Users\zzy\AppData\Local\Temp\oppi-output`，结束后无 `.log`/`.pid` 残留
- `before_agent_start`：非空 `event.systemPrompt` 时在其后追加（保留原内容，不重复 `Instructions from ...` / `Working directory:`），追加内容含工具说明、`No one will answer questions...`、`Use the facts the task and its files give you...`、`/tmp/NAME.log`、`%TEMP%` 以及“后台任务可能被一起结束，长任务自行留意”；空 `event.systemPrompt` 时退回完整 `systemPrompt()`（含 contextFiles 与 Working directory）
- bash 工具描述为 Windows 文案（不再写 “background jobs keep running”）
- `resolveBash()`：默认取 settings 的 `shellPath`（`C:\myworkspace\software\Git\bin\bash.exe`）；`OPPI_BASH` 优先；`OPPI_BASH=C:\Windows\System32\bash.exe` 被拒绝（回退到 shellPath / 最终 `bash`），任何情况下都不会选中 System32 或 WindowsApps

### context-mode 自适应阈值 + 结构化输出验证（2026-12-20 追加）

真实 pi（加载本机现有 context-mode 包）：

```text
$ pi -e E:\alma-workspace\oppi-win.ts --no-session --print "用 codemode 工具运行一段 JavaScript：const r = await tools.bash({command: 'echo hi'}); return r; 然后把脚本返回的对象原样贴出来。"
{"output":"hi\n","truncated":false,"exit_code":0,"wall_time_seconds":0.1}

$ pi -e E:\alma-workspace\oppi-win.ts --no-session --print "不要调用任何工具。你的系统提示词里 bash 那条规则写着输出超过多少字符会截断（Output over N chars）？只回复这个数字。"
200000
```

临时 Node 单测（mock `pi.getActiveTools`，jiti 导入 `oppi-win.ts`，13 项断言全 PASS，脚本跑完已删除）：

- 无 `ctx_*` 工具：提示词写 `Output over 12000 chars`；有 `ctx_search` 等：写 `Output over 200000 chars`；`OPPI_MAX_OUTPUT_CHARS=50` 覆盖两者
- `echo hi` → `structuredContent` 为 `{output:"hi\n", truncated:false, exit_code:0, wall_time_seconds:0.1}`，无 `full_output_path`
- 约 2.4 万字符输出 + 默认 12000 阈值：模型可见文本被截断并带 `.full.log` 路径，但 `structuredContent.output` 完整、`truncated:false`、不带 `full_output_path`（与内置 bash 语义一致）
- `ctx_*` 激活时同样的 2.4 万字符输出：文本与结构化输出都不截断，不生成 `.full.log`
- 40 万个汉字（1.2 MB UTF-8，`OPPI_MAX_OUTPUT_CHARS=2000000`）：`structuredContent.truncated:true`，`output` 恰为 1,048,575 字节（整 3 字节字符边界，无 `U+FFFD`），并给出 `full_output_path` 且文件存在
- 非零退出（exit 7）与 timeout=1.5s 的 `sleep 300` 仍返回 `isError` + 合法 `structuredContent`（`exit_code` 分别为 7 和 MSYS 信号码 2304）

## 注意

- Windows 上超时/中止会结束整个子进程树（含后台任务），这是 taskkill + MSYS 组 kill 的必然结果，提示词和工具描述已如实说明。
- 若 `OPPI_BASH`、`shellPath` 和两个默认 Git 路径都不存在，会退回 `"bash"`（由 PATH 决定）；如 PATH 里只有 WSL 的 `bash.exe`，请显式设置 `shellPath` 或 `OPPI_BASH` 指向 Git Bash。
- 本扩展在 Pi 里注册同名 `bash`/`read`/`edit`/`write` 工具并追加提示词；不需要时删掉 `~/.pi/agent/extensions/oppi-win.ts`（或临时加载时去掉 `-e`）即可恢复 Pi 默认行为。
