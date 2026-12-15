---
name: example-skill
description: 示例技能，用来验证 deepseekRuntime 能否发现并加载 SKILL.md。当用户说“演示技能”“测试技能”“example skill”或想知道技能系统是否生效时使用。
---

# Example Skill

这是一个可直接改写的示例技能。技能被加载后，你可以：

1. 在当前工作区（workspace）里读写文件。
2. 运行受沙箱约束的 shell 命令。
3. 调用已挂载的 MCP 工具（以 `mcp__<serverName>__<tool>` 命名）。

## 使用方式

当用户要求“演示技能”时，按下面步骤回复：

1. 用一句话说明：这个技能来自 `runtime/shared-skills/example-skill/SKILL.md`。
2. 列出当前目录下的文件（例如 `ls`），证明工作区可访问。
3. 向用户确认：技能、工作区、命令执行都工作正常。

## 自定义

- 复制本目录（`example-skill/`）为新的 kebab-case 目录名，例如 `my-report-helper/`。
- 修改 frontmatter 的 `name`（必须与目录名一致、全小写 kebab-case）和 `description`。
- 在正文写具体的操作步骤、可用脚本、注意事项。
- 放到 `runtime/shared-skills/`（所有用户共享）或某个用户的
  `<data>/workspaces/<key>/.dsh/skills/`（仅该用户可见）。
