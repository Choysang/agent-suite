---
name: handoff
description: 跨 Agent 会话接力。当用户输入 /handoff（或 $handoff）封存当前会话、输入 /handoff [编号] 接手继续干，或面临换会话、换模型、上下文将满、里程碑存档、并行拆 lane 与汇合 lane 时触发。不要用于普通代码提交或单次问答。
allowed-tools: Bash(handoff *)
---
<!-- handoff:skill -->
# handoff：封存与接手

参数：$ARGUMENTS
（若上一行显示字面量 `$ARGUMENTS`，参数即用户消息中 `/handoff` 或 `$handoff` 之后的文本。）

按参数分流：空 → **封存**；`7`、`myapp-7` → **接手**；`join …` → **汇合**；`recover`、`take`、`ls`、`show …`、`sync` → 运行 `handoff <参数>` 并如实转述结果。

**会话参数规则（跨宿主兼容）**：仅当当前宿主确实提供了非空 `CLAUDE_SESSION_ID` 环境变量时，才在命令后追加 `--session <id>`；在 Codex、Antigravity、WorkBuddy 或 Windows PowerShell 等无该变量的环境下，**必须省略 `--session`**，让 `handoff` 自动识别当前会话，禁止传入字面量 `${CLAUDE_SESSION_ID}` 或空字符串。

`handoff` 是确定性工具：从宿主原始记录逐字抽取用户原话、从 Git 生成账本、做快照与编号，不调用模型；判断由你完成。

## 封存

1. 运行 `handoff prepare`（有非空会话 ID 时加 `--session <id>`）。它在 `.handoff/draft/` 生成 `brief.md`、`state.md` 及只读参考 `_voice.md`、`_ledger.md`。
2. 编辑 `brief.md`（≤120 行，项目稳定上下文）：
   - 目标、范围（做/不做）、最终验收标准（命令或可观察结果）；
   - 用户的持久要求：按主题归并，每条末尾引用 `_voice.md` 或更早交接里真实存在的原话编号（如 `[v3.2]`）；
   - 被否决的方案：方案 — 原因 — 谁否决；
   - 架构与约定：冻结接口、目录所有权、命名与提交约定。
3. 编辑 `state.md`（≤200 行，当前动态状态）：
   - front matter 的 `next`（接手者无需读其他文件即可动手的下一步）与 `accept`（本步完成标准）每次封存必须重写；
   - 进度（完成 / 进行中 / 未开始，每项附提交/测试/输出证据）；
   - 决定：每条带 `[user]`（必引原话）、`[proven]`（附测试/运行证据）、`[agent]`（未验证判断）或 `[open]`（待决）；
   - 现场（运行中后台任务、远程作业、临时环境；分支/HEAD/未提交改动由工具自动记录）；
   - 知识引用（实际采用卡片的 vault、路径、`kb read` revision、稳定 task ID、结论、证据、状态；仅命中不算采用）；
   - 摩擦与异常（错误摘要、被纠正假设、根因状态、修复验证及脱敏出处）；只写事实，不确定写「未验证」。
4. 若 `prepare` 报告新增原话 0 条而用户本会话说过话，将关键原话逐字写入 `.handoff/draft/recalled.md`（一段一条）。
5. 并行拆 lane 前先提交，参照 `_fork.example.md` 写 `fork.md`：每条 lane 写清 `next`、`accept` 与唯一 `owns:`（空为只读，相对路径支持 `/**`，lane 间不可重叠，共享文件归单一负责人）。
6. 运行 `handoff seal`（有非空会话 ID 时加 `--session <id>`）。**失败处理**：校验不通过时按错误逐条修 `.handoff/draft/` 后重跑，禁止绕过校验或 `git reset --hard`；若封存/分叉中途崩溃留下未完成快照或 lane 状态，运行 `handoff recover` 续跑恢复。
7. 将 `seal` 输出原样交给用户（含编号与接手命令）。
8. 阶段完成且有可复用证据时按已配置 vault 的 `sink` 沉淀；单纯换会话、缺结果或 vault 不可用时，把待评价项留给接手者，不阻塞交接。

## 接手

1. 运行 `handoff load <参数>`（跨目录用 `项目-编号`；有非空会话 ID 时加 `--session <id>`）。
2. 通读输出：以可核验文件、测试和原始记录为事实依据；旧实现不覆盖用户新要求。
3. 现场差异（HEAD 移动或工作区有改动）是信息不是关卡：检查 `git status`/`git diff` 判断与下一步的关系，无需停下询问，也不擅自覆盖他人工作。
4. 核对输出中的目标目录与分支；目录不匹配时先切换过去重新 `load`。用三行告诉用户：载入了什么、现场如何、从哪一步开始，随后直接动手。
5. 查阅原话与历史：`handoff show v7.3`（单条）、`handoff show 7 voice`（全量）、`handoff show 7 history`（账本）。

## 汇合

1. 运行 `handoff join <分叉点编号或各 lane 末端编号>`（有非空会话 ID 时加 `--session <id>`）。
2. 按 `.handoff/draft/_lanes.md` 合并分支（`git merge lane/…`），解冲突并跑各 lane 与总体验收。
3. 写汇合后的 `brief.md`、`state.md` 并执行 `handoff seal`。
