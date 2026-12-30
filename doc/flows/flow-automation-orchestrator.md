# Flow — 自动化队列(确定性调度内核)

**场景。** 用户对要构建的意图勾选 `automate` 并启动队列。按工作区划分的调度内核逐条开发、评判、提交推送,再按影响范围驱动评审 → 修复 → 复审;单意图失败隔离(`park`),队列不停。

**领域。** intent-management · agent-session · permission-gateway · git。

本流程是 [意图 → 开发](flow-intent-to-development.md) 的队列路径,复用同一套运行循环与闸门;规则见 [intent-management](../domains/core/intent-management.md)。它是 `RM-R9` 的显式 opt-in 例外,且仍受监督(`RM-A9`、`C-SEC-3`)。与 [自动化执行](flow-automation-execution.md) 无关。[确定性对账](../architecture/adr/0031-deterministic-queue-reconcile-kernel.md)维护队列事实。工作区[调度会话](../domains/core/intent-management.md#automation-queue)管理唤醒与派发时机。

## 流程图

```mermaid
flowchart TD
    P[启动恢复、节拍或事件] --> M[对账与维护]
    M -- 首次启动或待命后入队 --> W
    S[同一调度会话休眠] -- 截止、提前唤醒或立即检查 --> W[检查最新队列]
    W -- 清空 --> D[待命]
    D -- 新意图入队 --> W
    W -- 仅等待或阻塞 --> S
    W -- 有候选 --> A[续接工具 Agent，提交计划和休眠请求]
    A --> K{回合结束且认领成功}
    K -- 否 --> H[暂停或等待恢复]
    H -- 恢复 --> W
    K -- 是 --> G[重读事实并复核闸门]
    G -- 安排下次检查 --> S
    G -- 挂接、启动或续跑 --> DEVT[开发回合]
    G -- 评审或修复 --> REV
    G -- 有效提议且合并资格仍成立 --> MERGE[合并意图 MR]
    MERGE -- 成功 --> P
    MERGE -- 失败 --> HB[交回人]
    DEVT --> J{judge}
    J -- done --> CP[commit & push]
    J -- in_progress --> CONT[continue]
    J -- stuck / 不可用 --> FAIL[该意图失败]
    CONT --> DEVT
    FAIL --> BO{连续失败?}
    BO -- 否 --> BACK[退避]
    BO -- 是 --> PARK[park]
    CP -- 同步结果与评审需求 --> P
    REV[评审与修复接力] --> RS{结论}
    RS -- 无结论 --> FAIL
    RS -- approved --> P
    RS -- rejected --> RB{预算耗尽?}
    RB -- 是 --> PARKX[park]
    RB -- 否 --> FIX[Fix]
    FIX -- fixed --> P
    FIX -- 否 --> FAIL
    BACK --> P
    PARK --> P
    PARKX --> P
```

## 步骤

1. **web-console → intent-management。** `start_workflow` 启动该工作区队列;每工作区至多一个,启停持久化,重启按意愿恢复(`RM-A2`)。唤醒后检查队列快照，快照不可读或回合无法认领时不派发(`RM-A15`、`RM-A20`)。
2. **挑选。** 仅 `automate` 为候选(`RM-A1`)。并发闸门约束共享检出与工作区上限,存活探测释放悬空占用(`RM-A12`、`RM-A10`)。合格者按优先级再按最早创建挑选,闸门给出原因、不静默跳过(`RM-A3`)。SDD 下先完成规格撰写；是否审核由工作区策略决定(`RM-R34`、`RM-R35`、`RM-R51`)。仍有退避、`park` 或被挡住的候选时队列不得呈现完成(`RM-A7`)。
3. **派发。** 调度会话释放本轮资源后才派工，普通派工不依赖模型可用性。发起新合并还须有本轮有效提议。有存活回合则挂接;否则续跑或新开。新回合是新准入,挂接不是(`RM-A21`)。开发走标准门控循环;权限提示等人作答,运行不停、队列不代答(`RM-A9`、`C-SEC-3`)。
4. **评判 → 提交。** 回合结束由判定器给出 `done` / `in_progress` / `stuck`;判定不可用按该意图失败记,不伪装成人介入(`RM-A4`)。`done` 则提交推送:无 PR 阶段标 `done`,worktree 进入 `reviewing` 再等 `RM-R48`(`RM-A5`);预提交钩子拒绝允许一次自愈(`RM-A13`)。`in_progress` 续跑至上限(`RM-A8`)。失败只隔离到该意图:退避,连续失败则 `park`,下游仍被挡住(`RM-A6`、`RM-A17`)。
5. **评审接力。** `reviewing` 且仍有活跃 PR 时,同一套闸门驱动评审/修复;仅 `L5` 可跳过首次评审;共享检出不接力(`RM-A24`)。结论只由工具调用产生(`RM-A26`)。修复预算触顶则 `park` 交人(`RM-A25`)。仅队列自己评审并通过的 PR 可由工作台落地;失败交回人、不重试(`RM-A27`)。

## 分支与异常

- **检查点共识。** 多数表决开启时,投票可覆盖 `stuck` 并自动继续;从不代答澄清问题(`RM-A14`)。
- **人工评审/修复。** 队列之外人可发起同一阶段(`RM-R53`)。
- **顾问。** 决策点可唤起顾问;不得批准规格,不得把意图标 `done`(`RM-A22`)。
- **不得碾过人工决策。** 不代答权限,不续跑未回答的澄清;运行保持存活(`RM-A9`、`RM-A11`、`C-SEC-3`)。
- **回合结束 ≠ 完成;空证据不否决可信报告**(`RM-A4`、`RM-A5`)。
- **丢事件只延迟;快照不可读则 fail closed**(`RM-A15`、`RM-A20`)。
- **跳过/覆盖不能绕过硬闸门;`park` 与跳过都不是 `done`**(`RM-A17`、`RM-A19`)。
- **每轮取舍可查询;写入失败不放宽闸门**(`RM-A18`)。
