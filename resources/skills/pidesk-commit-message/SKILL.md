---
name: pidesk-commit-message
description: 按 Conventional Commits 撰写中文提交信息。当用户说「写 commit message / 提交信息 / 帮我总结这次改动 / 这个 diff 怎么提交 / changelog 条目」时使用。产出 `type(scope): 中文描述` 形式的标题（≤ 72 字符），正文说明「为什么改、改了什么、影响与验证」，并给出可选的 BREAKING CHANGE 与关联 issue 写法。不要一次提交混入多个不相关改动；不确定 type/scope 时先问或按仓库既有历史取齐。
version: 1.2.0
---

# 提交信息撰写（Commit Message）

## 一、先读改动，再写字

1. 看改动清单：`git status --short` + `git diff --stat`（必要时看具体 diff）。
2. 看仓库既有历史：`git log --oneline -20`，**沿用它的 type 集合、scope 命名与语言**。
   仓库历史用英文就写英文；本项目历史是中文，就写中文。
3. 判断「这是一件事还是几件事」：
   - 一次提交只做一件事。重构与行为变更必须分开（重构不改行为，才敢单独回滚）。
   - 如果 diff 里同时有「修 bug + 顺手格式化 + 升级依赖」，拆成多个提交并分别给信息。

## 二、标题（第一行）

格式：`type(scope): 描述`

`type` 取值：

| type       | 用于                                                      |
| ---------- | --------------------------------------------------------- |
| `feat`     | 新增用户可见能力                                          |
| `fix`      | 修复缺陷                                                  |
| `refactor` | 不改行为的结构调整                                        |
| `perf`     | 性能优化（有数据支撑）                                    |
| `test`     | 只改测试                                                  |
| `docs`     | 只改文档                                                  |
| `build`    | 构建脚本 / 依赖 / 打包配置                                |
| `ci`       | CI 配置                                                   |
| `chore`    | 杂项（版本号、格式化、注释）                              |
| `revert`   | 回滚（标题写 `revert: <被回滚标题>`，正文写 commit hash） |

`scope`：改动落点，用仓库既有词（如 `main`、`ipc`、`settings`、`onboarding`、`skills`）。
跨多个模块时选最主要的那个；实在没有合适 scope 时可省略括号。

硬性要求：

- 标题 ≤ 72 个字符（中文按 2 个宽度算，尽量控制在 30 个汉字内）。
- 描述用**祈使/陈述**语气，说做了什么，不加句号，不写「修改了一些东西」。
- 不要写 `update code` / `fix bug` / `优化` 这类无信息量的描述。
- 不把 issue 号塞进标题（放正文 footer）。

## 三、正文（必需，除极小的 chore）

固定三段，每段一个小标题：

```text
type(scope): 一句话说明做了什么

为什么：
<触发的场景 / 用户遇到的问题 / 需求编号。让半年后的自己看懂动机。>

改了什么：
- <要点 1：具体到文件或行为>
- <要点 2>
- <不兼容变化 / 迁移要求，如有>

验证：
<跑了什么：npm run test:unit / typecheck / 手动步骤；结果如何。
 没验证的部分要写明「未验证：……」。>
```

可选 footer：

```text
Refs: A48 S3
Closes #123
BREAKING CHANGE: <旧行为 → 新行为；调用方需要怎么改>
```

## 四、判定示例

好：

```text
feat(skills): 内置技能按版本原子播种并支持删除后不再恢复

为什么：
A48 要求安装包自带少量自研技能，直接解压覆盖会冲掉用户改过的内容。

改了什么：
- 新增 skill-seeder：staging → 校验 → rename，用户改过则跳过
- tombstone 只作用于清单内技能，避免误伤用户自装技能

验证：
npm run test:unit（seed-skills 用例全绿）、typecheck 通过
```

坏（信息量为零）：

```text
update
fix bug
优化技能播种逻辑
feat: 改了 skill-seeder.ts
```

## 五、自检

- [ ] 标题能单独看懂，且能判断 type
- [ ] 一次提交只有一件事；重构与行为变更已分开
- [ ] 正文写了「为什么」，不只是把 diff 翻译一遍
- [ ] 写了验证方式；没验证的明确写出
- [ ] 有不兼容变化时写了 `BREAKING CHANGE`
- [ ] 语言、type、scope 与仓库既有历史一致
