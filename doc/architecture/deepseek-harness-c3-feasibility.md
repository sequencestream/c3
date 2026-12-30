# DeepSeek Harness 适配边界

DeepSeek Harness（DSH）是独立的智能体运行时。需要使用它的会话、工具和插件时，选用 DSH 厂商。只需调用 DeepSeek 模型时，可以通过[模型中继](relay-architecture.md)接入，工具和会话仍由所选智能体管理。

## 进程与版本

c3 将实验性的 DSH 运行时隔离在宿主子进程中。每轮启动一个 `dsh --profile sdk`，经标准输入输出交换逐行 JSON-RPC 消息。这样，DSH 的插件加载、运行环境和故障都留在子进程内，c3 无需在服务进程中嵌入 Cordis。

DSH 预览版的协议和持久化格式可能变化。托管 CLI、SDK 客户端和协议包锁定同一版本，独立于其他厂商升级。宿主 PATH 上的 Node.js 须满足 **≥ 24.9.0**。即使使用 c3 独立二进制，也由宿主 Node.js 运行 DSH。版本与验证记录见 [#506](https://github.com/sequencestream/c3/issues/506)。

## 会话与审批

适配器用工作区专属的持久化目录和稳定的会话标识衔接各轮。运行时事件转换成统一消息，工具调用与审批请求通过调用标识关联，让权限网关能依据真实参数裁决。停止一轮时关闭客户端并回收子进程。

会话恢复、历史回放和团队协作的支持范围见 [DSH 能力边界](../domains/core/agent-session.md#dsh-能力边界实验性)。共用契约见 [厂商中立抽象](adr/0011-vendor-neutral-agent-abstraction.md) 与 [宿主程序探测与能力门控](adr/0012-host-binary-probe-first-capability-gate.md)。
