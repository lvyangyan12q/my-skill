# My Skills

可复用的 AI 编程助手技能集合。每个技能位于 `skills/<技能名称>/`，通过 `SKILL.md` 定义用途和操作指引。

## 技能列表

| 技能 | 用途 |
| --- | --- |
| [ssh-connect](skills/ssh-connect/SKILL.md) | 直接连接 SSH 执行只读任务，失败时提示具体缺失条件；禁止删除等危险操作。 |
| [herdr](skills/herdr/SKILL.md) | 在 Herdr 环境中管理终端窗格、标签页和工作区；仅在明确要求使用 Herdr 时启用。 |
| [azure-devops-pr-code-review](skills/azure-devops-pr-code-review/SKILL.md) | 固定 Azure DevOps PR 迭代，按项目规则和需求双轨审查，单列缓存、多线程、定时任务和锁的人工审核项。 |
| [karate-api-testing](skills/karate-api-testing/SKILL.md) | Karate 接口测试、JUnit/HTML 报告与按需只读数据库验证。 |
| [output-design](skills/output-design/SKILL.md) | 将复杂内容转为清晰中英文、图示或离线交互 HTML，保留事实、条件与来源。 |
| [tb-query](skills/tb-query/SKILL.md) | 复用浏览器登录态查询 Teambition 项目、需求与 bug，按功能和阶段统计工时及缺陷数。 |
| [meeting-minutes-md](skills/meeting-minutes-md/SKILL.md) | 将钉钉 AI 听记、会议转写或历史纪要整理为标准中文会议纪要 Markdown。 |
| [work-summary](skills/work-summary/SKILL.md) | 按公司日报标准写工作总结：上午下午分段、编号、带功能标签、附思考与建议；可从 Claude Code / Codex / Antigravity 日志抽取，也可从口述整理。 |

## Pi 扩展

`pi-extensions/` 下是给 Pi coding agent 用的扩展，不是 skill。每个扩展一个目录，含源文件和说明。

| 扩展 | 用途 |
| --- | --- |
| [oppi-win](pi-extensions/oppi-win/README.md) | oppi 的 Windows 兼容版：替换 Pi 的 bash/read/edit/write，补默认超时、超时杀进程树、长输出保头尾、参数别名；截断阈值按 context-mode 是否加载自适应，并补回 codemode 依赖的结构化返回。 |

## 目录结构

```text
my-skill/
├── README.md
├── pi-extensions/
│   └── oppi-win/
│       ├── oppi-win.ts
│       └── README.md
└── skills/
    ├── ssh-connect/
    │   └── SKILL.md
    ├── herdr/
    │   └── SKILL.md
    ├── azure-devops-pr-code-review/
    │   ├── SKILL.md
    │   └── references/（环境、取证与专项检查）
    ├── output-design/
    │   ├── SKILL.md
    │   ├── LICENSE
    │   ├── references/
    │   ├── scripts/
    │   └── examples/
    ├── tb-query/
    │   ├── SKILL.md
    │   └── references/（接口出入参与统计口径）
    ├── karate-api-testing/
    │   ├── SKILL.md
    │   └── references/environment.md
    ├── meeting-minutes-md/
    │   ├── SKILL.md
    │   └── references/（钉钉输入模板与纪要格式）
    └── work-summary/
        └── SKILL.md
```

## 环境依赖

安装 skill 只提供操作指引，不会自动安装运行时、配置认证或启动服务。

| 技能 | 必需环境 | 可选依赖与配置 |
| --- | --- | --- |
| ssh-connect | OpenSSH Client、网络及可用 SSH 认证 | 服务端 sshd、公钥和主机指纹信任，详见技能说明 |
| herdr | Herdr CLI，且当前会话处于 Herdr 管理环境 | HERDR_ENV=1；普通终端不能替代 Herdr 会话 |
| azure-devops-pr-code-review | PAT 与 REST 客户端；Git 仅回退/本地测试时需要 | 按被审查项目根目录加载 .claude/rules；不强制 Python/uv，详见[环境配置](skills/azure-devops-pr-code-review/references/environment.md) |
| karate-api-testing | 匹配版本的 JDK、构建工具、Karate/JUnit、runner 和测试服务 | 数据库验证可用 PostgreSQL MCP；仅所选 MCP 要求时配置 uv/uvx、Python、Node 或 Docker，详见[环境配置](skills/karate-api-testing/references/environment.md) |
| output-design | 文字与图示按宿主能力使用；生成离线 HTML 需要 Python 3，仅用标准库 | 浏览器用于视觉与交互验证；生成器无需网络或前端依赖 |
| tb-query | 支持操作已有会话的浏览器工具、可访问 TB 的网络及目标浏览器登录态 | 工具明确支持同源会话请求时可按接口参考读取；否则使用页面查询，无需单独凭据文件 |
| meeting-minutes-md | 可读取会议材料和 Markdown 模板 | 提供 DOCX 模板时需要能读取 DOCX |
| work-summary | 无；按口述整理只需文字输入 | 从日志抽取时读取本机 Claude Code / Codex / Antigravity 会话记录，Codex 目录以 CODEX_HOME 为准 |

新加入的两个技能不依赖 dcom 的 .specify 脚本、固定服务器或内部知识库。使用前检查目标项目版本和实际命令；不要为了安装 skill 自动升级项目依赖。

## 使用 magpie 安装

skill 统一由 magpie 的 Library 管理，它会用软链把库里的 skill 接到各个 agent（Claude Code、Codex、Pi 等），改一处全部生效。

在 magpie 的 **Library › Skills** 页面添加本仓库：

| 字段 | 值 |
| --- | --- |
| 仓库 | `https://github.com/lvyangyan12q/my-skill` |
| 分支 | `main` |
| 子目录 | `skills` |

添加后刷新，勾选要装给哪些 agent。远程读取的是 GitHub 上的内容，本地改动需要提交并推送后才能被扫到。

装完后的日常维护走 CLI：

```bash
magpie library skill update          # 从 GitHub 重新拉取所有 skill
magpie library skill auto-update on # 源头变了自动跟进（本地改过的保持不动）
magpie library skill agents <name> claude,codex,pi   # 改某个 skill 给哪些 agent
magpie library                      # 看当前每个 agent 拿到了什么
```

两点注意：

- **不要**手工往 agent 的 skills 目录里放东西，magpie 同步时会把实体目录换成软链，手放的会被覆盖。
- `pi-extensions/` 不是 skill，不进 Library。它要复制到 `~/.pi/agent/extensions/` 才生效。

## 手动安装

将需要的单个技能文件夹复制到目标应用的技能目录，例如：

- Claude Code：`~/.claude/skills/ssh-connect/SKILL.md`
- Codex：`~/.codex/skills/ssh-connect/SKILL.md`

Windows 上 `~` 对应当前用户目录，例如 `C:\Users\你的用户名`。若应用使用自定义配置目录，以实际设置为准。保持技能文件夹完整，不要把整个仓库作为一个技能复制进去。

如果这台机器的 skills 目录已经由 magpie 管理（里面是指向 `~/.config/magpie/library/skills/` 的软链），手工复制进去的会被下次同步覆盖。这种情况改用：

```bash
magpie library skill take-over <name>   # 把 agent 里已有的 skill 收进库，之后统一管理
```

## 添加技能

在 `skills/` 下创建独立文件夹，并添加带有 YAML 元数据的 `SKILL.md`：

```markdown
---
name: example-skill
description: 说明这个技能的用途以及何时使用。
---

# Example Skill

写明完成任务需要的操作指引。
```

技能名称使用小写字母、数字和连字符。添加技能后同步更新上方列表。仓库中不存放私钥、口令或其他凭据。
