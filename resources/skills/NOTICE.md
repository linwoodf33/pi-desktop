# 内置技能来源与许可（NOTICE）

本目录下的技能随 pi-desktop 安装包分发。**只允许**收录可自由再分发的自研 /
MIT / Apache-2.0 / CC0 内容，并且必须有两个文件：`SKILL.md` 与 `LICENSE.txt`。

校验由 `scripts/build-skill-bundle.mjs` 在构建期强制执行（缺条目 / 条目重复 /
许可证文本命中黑名单都会让构建失败），不依赖人工记忆。

## 登记表

每个技能**必须且只能**有一行。`名称` 必须与技能目录名、`SKILL.md` frontmatter 的
`name` 完全一致；`来源` 写上游仓库或「本项目自研」；`许可` 写 SPDX 标识或明确名称；
`版权` 写版权行（含年份与权利人）。

| 名称                  | 来源       | 许可 | 版权                                       |
| --------------------- | ---------- | ---- | ------------------------------------------ |
| pidesk-code-review    | 本项目自研 | MIT  | Copyright (c) 2026 pi-desktop contributors |
| pidesk-meeting-notes  | 本项目自研 | MIT  | Copyright (c) 2026 pi-desktop contributors |
| pidesk-commit-message | 本项目自研 | MIT  | Copyright (c) 2026 pi-desktop contributors |

## 永不收录（点名）

- `docx` / `xlsx` / `pptx`：上游为 Anthropic 专有许可（`All rights reserved`，禁止留存
  副本与再分发），**不得**随包分发，也不得复制到用户目录。正确形态是「检测到已装则复用，
  未装则给官方来源与手动安装说明」。
- 依赖全局运行时包的技能（需要 pip / npm 全局包、playwright 等）：装完即「有」、一用就报
  缺依赖，比不装更糟。
