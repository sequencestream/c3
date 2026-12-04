# c3

<p align="center">
  <strong>Code Creative Center</strong><br>
  A local-first workbench for coding agents.<br>
  One console. Every vendor. The path from an idea to the mainline, on the record.
</p>

<p align="center">
  <a href="https://github.com/sequencestream/c3/releases"><img alt="GitHub release" src="https://img.shields.io/github/v/release/sequencestream/c3?style=flat-square&label=release"></a>
  &nbsp;
  <a href="LICENSE"><img alt="Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-blue?style=flat-square"></a>
</p>

<p align="center">
  <a href="handbook/README.md#简体中文">简体中文手册</a>
  &nbsp;·&nbsp;
  <a href="handbook/README.md#english">English handbook</a>
  &nbsp;·&nbsp;
  <a href="doc/features.md">Feature index</a>
  &nbsp;·&nbsp;
  <a href="doc/develop.md">Build from source</a>
</p>

<p align="center">
  <img src="handbook/images/c3-agents.png" alt="Agent profiles, providers, and role routing" width="49%" />
  <img src="handbook/images/c3-intent-work.png" alt="An intent moving through development" width="49%" />
</p>

c3 runs Claude Code, Codex, Cursor, and an experimental DeepSeek Harness (DSH) from one browser. Discussions, intents, specs, implementation, review, pull requests, and delivery share a ledger you can reopen after a refresh. The agents stay on your machine. c3 is the control plane in front of them.

Sensitive tools stop at a permission gateway. A saved rule or the session mode may decide before you are asked. What remains arrives in the browser, with the tool and its input, and you allow or deny it. With consensus enabled, several agents vote first, and the prompt reaches you when they do not settle it.

```
┌────────────┐      /ws       ┌──────────────────────────────┐
│  Browser   │ ─────────────► │  c3                          │
│  Vue 3     │ ◄── websocket  │  sessions · intents · gate   │
└────────────┘                └──────────────┬───────────────┘
                                             │ host CLIs
                     ┌───────────────┬───────────────┬───────────────┐
                     ▼               ▼               ▼               ▼
                  Claude           Codex          Cursor            DSH
                   Code             CLI        cursor-agent    experimental
```

## Quick start

**Homebrew** (macOS / Linux)

```bash
brew install sequencestream/tap/c3
brew upgrade sequencestream/tap/c3
c3 --port 3000
```

**Install script**

```bash
# macOS / Linux — ~/.local/bin  (C3_INSTALL_DIR, C3_VERSION)
curl -fsSL https://raw.githubusercontent.com/sequencestream/c3/main/install.sh | sh
```

```powershell
# Windows — %LOCALAPPDATA%\c3\bin
irm https://raw.githubusercontent.com/sequencestream/c3/main/install.ps1 | iex
```

Open <http://localhost:3000>.

c3 listens on **127.0.0.1**. Pass `--host` to choose another interface. `c3 --port 3000` is shorthand for `c3 start --port 3000`. `--db` relocates the instance database (default `~/.c3/c3.db`) and the configuration stored with it.

```bash
c3 --port 3000 --daemon            # background process, pid file, log file
c3 --port 3000 --host 0.0.0.0      # accept connections beyond loopback
```

Archives are published on [GitHub Releases](https://github.com/sequencestream/c3/releases): `.tar.gz` for macOS and Linux, `.zip` for Windows. Verify the checksum, then extract.

```bash
shasum -a 256 -c c3-cli-<version>-macos-arm64.tar.gz.sha256
shasum -a 256 -c SHA256SUMS
```

```powershell
(Get-FileHash c3-cli-<version>-windows-x64.zip -Algorithm SHA256).Hash
```

A manual macOS download can be blocked as an unverified developer. System Settings → Privacy & Security → Open Anyway clears it. Homebrew installs skip that prompt.

The same release includes a desktop installer. Double-click to launch; c3 stays in the tray and opens its own window. The desktop shell and the CLI binary share one instance directory.

First workspace, first session, first intent: [Getting started](handbook/en/getstart/c3-get-start.md) · [入门指南](handbook/zh-cn/getstart/c3-get-start.md).

## How work moves

```mermaid
flowchart LR
  Disc["Discussion<br/>several agents, and you"]
  Auto["Automation<br/>schedule or system event"]
  Ledger["Intent ledger<br/>one tracked unit of work"]
  Work["Develop"]
  Del["Delivery<br/>one branch, many intent PRs"]
  Main["Mainline"]

  Disc -->|conclusions become intents| Ledger
  Auto -->|can open intents and discussions| Ledger
  Ledger --> Work
  Work -->|intent pull request| Del
  Del -->|you verify, then one delivery PR| Main
```

<p align="center">
  <img src="handbook/images/c3-consensus.png" alt="Multi-agent consensus on a permission" width="49%" />
  <img src="handbook/images/c3-automation-list.png" alt="Automations registered for a workspace" width="49%" />
</p>

**Discussion.** You and the agents you invite take turns on a topic. A conclusion can become one or more intents. A research session beforehand stays read-only, and you can replay it. You can also write an intent directly.

**Intent.** One tracked unit: its sessions, its dependencies, and its branch, commit, and pull request. Spec-driven development is selectable per intent. High-impact work requires a spec and a human approval. When a spec is required, a read-only review judges the current text, and editing that text invalidates the verdict. Machine approval is its own switch, and high-impact intents stay on human approval. After a pull request exists, review and repair can run from the queue or from the intent title bar. Pull requests open on GitHub or GitLab.

**Worktree.** The workspace default gives each intent its own Git worktree, so parallel work keeps separate checkouts. A workspace can instead stay on the current branch. Intents then share one checkout, the queue runs one of them at a time, and delivery is an aggregate view.

**Delivery.** Many intents point at one delivery branch. Their pull requests land there. When those pulls are merged and you have verified the result, one delivery pull request carries the batch to the mainline. c3 opens that pull request and leaves the merge with you. A delivery belongs to a single repository.

**Automation and the queue.** An automation fires on a schedule (with an optional daily window), on a system event, or from another automation. Each run has its own session. With the workbench tools mounted, that run can open intents and discussions. The intent queue then develops every intent marked `automate`, by priority and then by dependency. A failure backs off and parks that intent, and anything waiting on it stays blocked. A permission wait that times out is parked as your to-do; the decision stays yours.

## What you work with

<p align="center">
  <img src="handbook/images/c3-sessions.png" alt="Sessions in a workspace" width="49%" />
  <img src="handbook/images/c3-model-provider.png" alt="Named model providers" width="49%" />
</p>

**Console.** Two views: Workspace for one project's sessions and ledgers, Workcenter for the cross-workspace overview, the notification inbox, and chat robots. The activity stream shows text, tool use, permission prompts, and consensus. The composer accepts slash commands, voice, and images, and holds a queue you can edit. The interface is localized in English, Simplified Chinese, Japanese, Korean, and Russian.

**Agents.** A profile is a vendor, a model, and a connection: a named model provider, or that vendor's CLI login. Cursor always uses CLI login. Unspecified work uses the default profile. Intent, spec, review, work, automation, and the other roles can each name their own. Same-vendor profiles fall back in list order, and a fallback chain can degrade further. A vendor whose host CLI cannot be found cannot start a new run.

**Memory.** A work session can record a preference, a constraint, or a lesson for later work sessions in the same workspace. Workspace settings list those memories and can remove one.

**Code browser.** Inside a registered workspace you can list the worktree, read text, run a bounded search, and see changes, staged files, and untracked files. An embedded work session answers questions about that code. The browser itself stays read-only; edits go through the session and the permission gateway.

**Sandbox.** Off until a workspace enables it, then applied to the session kinds you select. Runs enter process-level isolation through [arapuca](https://github.com/sergio-correia/arapuca): deny-by-default paths, no container, no injected vendor secret. A missing driver fails the run.

**Accounts.** Off by default. With no accounts, the local principal sees every workspace. The first account you create is the sole administrator and the only one who changes global configuration. Binding a non-loopback address waits until that administrator exists; the settings panel recommends turning authentication on before you expose the port.

Every user-visible capability is indexed, one line each, in [`doc/features.md`](doc/features.md).

## Single binary

One native executable per platform. Vendor CLIs are not inside it.

| Vendor      | How c3 finds it                                                                     |
| ----------- | ----------------------------------------------------------------------------------- |
| Claude Code | Installed under `~/.c3/vendor/claude`, or `$CLAUDE_PATH`, or `claude` on `PATH`     |
| Codex       | Installed under `~/.c3/vendor/codex`, or `$CODEX_PATH`, or `codex` on `PATH`        |
| Cursor      | `cursor-agent` from Cursor's installer, or `$CURSOR_PATH`                           |
| DSH         | Experimental. Under `~/.c3/vendor/dsh`, or `$DSH_PATH`. Needs Node.js 24.9 or newer |

The header shows self-update progress and offers restart. The download is checksum-checked, and the restart follows how this process is already owned: service, daemon, or foreground. A package-manager install is upgraded by that manager, and console self-update stands aside. The desktop channel replaces the whole app, shell and binary together.

```bash
c3 upgrade              # download, verify, replace — the process keeps running
c3 upgrade --check
c3 restart              # the service or the daemon loads the new binary
```

### OS service

`c3 install` registers a per-user service, with no root step. The unit runs `c3 start` with the `--port`, `--host`, and `--db` you pass at install time. `--daemon` is the background process for when you skip the service manager.

| Platform | Registration                                                  |
| -------- | ------------------------------------------------------------- |
| Linux    | systemd user unit `~/.config/systemd/user/c3.service`         |
| macOS    | launchd agent `~/Library/LaunchAgents/center.c3.server.plist` |
| Windows  | a logon task in Task Scheduler                                |

```bash
c3 install --port 3000
c3 uninstall    # removes the service and keeps your data; repeating it is safe
```

On Linux, `loginctl enable-linger` keeps the user service alive after logout. Desktop login-at-boot is independent of this service. Enable one of them.

## External MCP

An agent c3 did not start — another Claude Code or Codex session, a CI job, a script — can call this deployment over MCP. The URL carries no secret. The key is `Authorization: Bearer`. The workspace is `X-C3-Workspace`.

```bash
export C3_MCP_KEY='c3k_…'   # copied from the one-time reveal

claude mcp add --transport http c3 "http://<host>:3000/mcp" \
  --header "Authorization: Bearer $C3_MCP_KEY" \
  --header "X-C3-Workspace: <workspace-name>"
```

```toml
# Codex CLI — ~/.codex/config.toml
[mcp_servers.c3]
url = "http://<host>:3000/mcp"
bearer_token_env_var = "C3_MCP_KEY"
env_http_headers = { "X-C3-Workspace" = "C3_MCP_WORKSPACE" }
```

```jsonc
// Cursor — ~/.cursor/mcp.json
{
  "mcpServers": {
    "c3": {
      "url": "http://<host>:3000/mcp",
      "headers": {
        "Authorization": "Bearer ${C3_MCP_KEY}",
        "X-C3-Workspace": "<workspace-name>",
      },
    },
  },
}
```

Create the key under **Personal settings → External MCP keys**. The plaintext appears once and is stored as a salted scrypt hash. A new key receives the read-only default: `find_intents`, `view_intent`, `find_discussions`, `view_discussion`, `publish_event`, `list_workspaces`, and `whoami`. That page creates, resets, and revokes keys, and leaves this tool set in place.

The workspaces a key can reach are the owning account's scope. An administrator edits that scope in **System settings → Users and access**, and every call resolves it again. **Workspace settings → Access** is the read-only list of who currently reaches that workspace.

While c3 is bound to loopback and authentication is off, a local client may call `/mcp` without a key. Binding any other address before an administrator exists makes `/mcp` answer 503, including for loopback callers, until you configure one or bind loopback again. Revoking a key applies on the next request and closes sessions that key already held.

`X-C3-Workspace` is selected at initialize and fixed for the session. It is a c3 header, so a client that cannot send one cannot use the endpoint. Claude.ai custom connectors require an OAuth authorization server; this endpoint uses a static key.

c3 does not terminate TLS. Place your own HTTPS proxy in front of any listener that leaves the machine, and keep `Authorization` out of the proxy log. c3 omits that header value from its own logs.

## Feishu

In **Workcenter → Chat robots**, an administrator connects a Feishu bot. A bound person `@`s it in a group, c3 runs one unattended turn in the robot's own directory, and the reply comes back to that chat. While the turn runs, the chat sees a fixed progress notice. When the turn ends, it receives the final answer. Tool calls, intermediate reasoning, file contents, and the transcript stay in c3.

1. **Create the app.** On Feishu's China region, **Create Feishu app** walks an administrator through the official device-authorization QR. c3 registers a bot-only app with `im:message:send_as_bot`, `im:message.group_at_msg:readonly`, `im:message.p2p_msg:readonly`, `application:bot.basic_info:read`, and the event `im.message.receive_v1`, then switches the subscription to a long connection. If that last step stops short, the credentials are already in the form and the robot sits in `manual_setup_required`. You can also create the app at open.feishu.cn and paste the App ID and App Secret.
2. **Long connection.** The subscription method is a long connection, with `im.message.receive_v1` added. A hand-created app needs that event checked; otherwise the bot connects and receives nothing.
3. **Vendor, agent, and tools.** Pick who runs the turn. A new robot is read-only. Write and exec tools are separate administrator ticks.
4. **Enable.** A new robot is created disabled. Enabling records an administrator's confirmation of which chats and direct messages it may answer. Skipping that confirmation leaves the robot disabled.
5. **Bind.** Each sender links their Feishu account once, from **Personal settings → IM identity**. Until they do, the bot answers only with the instruction to bind.
6. **Talk.** Group messages require an `@mention`. Direct messages stay closed until you switch them to an allowlist or to open.

## Documentation

- **Handbook** — [简体中文](handbook/README.md#简体中文) · [English](handbook/README.md#english). Install, intents, spec-driven development, delivery, discussions, consensus, and automation.
- **Feature index** — [`doc/features.md`](doc/features.md). Every user-visible capability, one line each. Domain contracts live beside it under [`doc/`](doc/).
- **Development** — [`doc/develop.md`](doc/develop.md). Build, test, and release from this tree.

## License

[Apache-2.0](LICENSE).
