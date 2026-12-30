# 厂商 SDK 与宿主 CLI

c3 通过宿主 CLI 驱动四个厂商。适配器负责启动与消息转换，编排层使用统一的会话、审批和存储接口。见 [系统架构](architecture.md) 与 [厂商中立抽象](adr/0011-vendor-neutral-agent-abstraction.md)。

- **Claude** — c3 分发 `claude`，官方 SDK 驱动常驻子进程。见 [Claude 适配边界](claude-agent-sdk-guide.md)。
- **Codex** — c3 分发 `codex`，适配器直接启动 CLI，按官方 SDK 的事件契约读取输出。见 [Codex 适配边界](codex-sdk-guide.md)。
- **Cursor** — 厂商分发 `cursor-agent`，c3 直接启动并探测能力。见 [Cursor 能力边界](../domains/core/agent-session.md#cursor-能力边界)。
- **DSH（实验性）** — c3 分发与 SDK 同版本的 `dsh`，通过标准输入输出与 SDK 子进程通信。见 [DeepSeek Harness 适配边界](deepseek-harness-c3-feasibility.md)。

找不到宿主程序或运行环境不满足要求时，对应厂商不可用。见 [宿主程序探测与能力门控](adr/0012-host-binary-probe-first-capability-gate.md)。

SDK 升级评估见 [Claude #485](https://github.com/sequencestream/c3/issues/485)、[Codex #486](https://github.com/sequencestream/c3/issues/486) 与 [DSH #506](https://github.com/sequencestream/c3/issues/506)。
