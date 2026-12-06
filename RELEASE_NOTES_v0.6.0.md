# QQ-Agent LocalAgent 0.6.0 — Project Coding Agent

## 本次发布

0.6.0 将 LocalAgent 从单一工作区辅助工具扩展为支持多个预先授权项目目录的本地项目编程辅助 Skill。

## 新增与重点能力

- `projectRoots`：配置多个 `别名=绝对路径` 项目目录。
- `list_projects`：列出配置的项目别名。
- `project_tree_in_project`：扫描授权项目目录结构。
- `read_project_file`：读取授权项目中的文本文件。
- `search_project_code`：在受支持的源码和文本文件类型中搜索关键词。
- `propose_project_edit`：生成精确文本替换提案和差异预览。
- `apply_project_edit`：按提案编号及确认口令应用修改。
- 应用修改前核对原文件 SHA-256，并尝试创建原文件备份。

## 安装

1. 下载 `QQ-Agent_LocalAgent_0.6.0_ProjectCodingAgent.zip`。
2. 退出 QQ-Agent 并备份旧的 `qq_localagent` Skill 目录。
3. 将压缩包内的 `qq_localagent` 文件夹复制到 `resources/app/skills/qq_localagent`。
4. 检查 Skill 设置，配置 `ownerId`、`workSecret` 和 `projectRoots`。
5. 重新加载 Skill 或重启 QQ-Agent。

## 配置示例

```text
tts=D:\Projects\TTS
mybot=D:\Projects\MyBot
```

## 安全说明

确认口令是工作流软门，不是独立 QQ 身份认证；Skill 运行在 QQ-Agent 进程权限下，不是 OS 级沙箱。当前版本不执行任意 Shell、PowerShell 或用户提供的 Python 源码，不安装依赖，也不运行项目自定义测试脚本。请只授权必要的项目目录，并先在测试项目中验证。

## 校验

发布前请在实际目标 QQ-Agent 版本中按 README 的安装和验收步骤测试。不要仅凭压缩包可解压就认为所有运行环境均已验证。
