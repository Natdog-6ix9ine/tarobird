# Explicit engine skills

The direct-message composer accepts `$name` on an owner connection. The
[Host inventory](skills-mcp.md#meaning-of-the-states) is a bounded metadata scan,
not proof of session availability. Only the verified Host owner's own direct
text blocks can select skills. Forwarded or quoted messages, file labels,
member messages, groups and automated prompts remain model context, not skill
requests. Only the engine-bound prompt changes. The App history and outgoing
message retain the original text. The headless Host uses the same gateway and
adapters; there is no extra CLI command or separate execution path.

The picker sends the conversation ID even in an unpinned direct chat:
`GET /api/bots/:botId/capabilities?conversationId=...`. The Host checks owner
access and the Bot binding, then resolves the engine and workspace using the
conversation's saved session and the same workspace precedence as dispatch.
Clients cannot supply an engine or path. Unscoped requests
still use the Bot defaults, and offline scans still exclude user-level skills.

## Native invocation

| Engine | Scanned locations | Wire format and evidence |
| --- | --- | --- |
| Codex | CODEX_HOME/skills, user and workspace .agents/skills | [App Server](https://developers.openai.com/codex/app-server/) skills/list followed by unique enabled skill inputs on turn/start. |
| Claude Code | CLAUDE_CONFIG_DIR/skills, workspace .claude/skills, installed plugins | [Skill command names](https://code.claude.com/docs/en/skills#how-a-skill-gets-its-command-name): /name or /plugin:name at the start of the final text block. Private context is separate. |
| DeepSeek Harness | Bot dsh-home/skills, project .dsh/skills and .agents/skills, user DSH_AGENTS_HOME/skills (default ~/.agents/skills) | Installed @deepseek-ai/dsh 0.1.5-rc.1: dsh-skill-filesystem README, dsh-tool-skill/lib/index.js invokedSkillNames. Whitespace-delimited /name gestures in session.prompt; no profile execution for discovery. |
| Antigravity | ~/.gemini/antigravity-cli/skills, user and workspace .agents/skills | agy 1.5.32 --help and changelog document print expansion and /name. Use text stdin for print, first prompt block for ACP. |
| Pi | PI_CODING_AGENT_DIR/skills, .pi/skills, user and workspace .agents/skills | Installed Pi 0.85.1 docs/skills.md and docs/rpc.md: require a live get_commands row of source skill, then submit /skill:name. Project trust still applies. |
| Kimi, omp | See source-specific notes below | /skill:name. For omp also check the current worker's get_available_commands source. |

A private Bot .agents skill outside a non-Codex engine's native roots is a
**hint** to read the named file if permitted, not a fabricated slash command.
The catalog labels these rows with invocationMode=hint. Native skills take
precedence. On single-command transports only the first selected skill has a
native command slot; additional requested skills are named as hints. dsh and
omp support multiple native tokens. Unknown or disabled names receive no
translation. Names are limited to the composer's identifier grammar; dynamic
plugins, arbitrary profile roots and remote catalogs are not exhaustively indexed.

## Verification

After building the Host, run `node scripts/explicit-skill-live-check.mjs --live --engine claude`
or pass `--engine deepseek --model deepseek-flash`. This uses real model calls,
a temporary Bot, workspace and paired owner connection. A random proof is only
in the body of the manual skill, never in the description or message. For Pi,
trust is set for that temporary Bot and workspace only. The script leaves its
temporary directory for local diagnostics. Do not upload its state or logs.
On 2026-12-17 Claude, DeepSeek, Antigravity and Pi returned the proof. Kimi
and omp were source-checked and tested with simulated transports only.

## Kimi Code CLI (`kimi`)

- **Sources.** Kimi reads [directory `SKILL.md` and flat `.md` files][kf] from
  [user and project roots][kr]: `$KIMI_CODE_HOME/skills` (default `~/.kimi-code/skills`),
  `~/.agents/skills`, and project-root `.kimi-code/skills` and `.agents/skills`.
  The [catalog][kc] also includes plugins and built-ins. [CLI `--skills-dir`][ko]
  replaces default user/project roots; `extra_skill_dirs` adds to them.
- **ACP.** Start the first text block of `session/prompt` with `/skill:<name> [args]`.
  [ACP][ka] advertises unscoped, user-activatable skills via `available_commands_update`.
  Built-in skills use `/<name>` and sub-skills `/parent.child`. The [parser][kp]
  checks exact skill keys, then `skill:<name>`, before ACP built-in commands.
  Thus `/name` can work but may collide. Prefer the advertised spelling.
  [Activation requires an idle turn][ki]; don't assume [TUI queueing][kt] or
  [inline token recognition][kx] applies to ACP.
- **TaroBird.** The [worker](../../src/codex/kimi-acp-adapter.ts#L2720) starts
  `kimi acp`, not `kimi --wire`. [Prompt construction](../../src/codex/kimi-acp-adapter.ts#L2489-L2509)
  skips instruction prefixes for recognized slash commands and appends file
  references. [ACP sends text](../../src/codex/kimi-acp-adapter.ts#L3645-L3648);
  the [Gateway](../../src/gateway/service.ts#L539) doesn't surface Kimi's live catalog.
- **Legacy Wire.** The [archived Python CLI][kw] returned `slash_commands` on
  [initialize][ks] and passed [`prompt.params.user_input`][ku] to the engine.
  It registered [`/skill:<name>` without bare aliases][kl] and separate `/flow:`
  commands. That is not the current ACP contract.

## oh-my-pi (`omp`)

- **Sources.** [Native discovery][on] scans `<agentDir>/skills` (normally
  `~/.omp/agent/skills`) and ancestor `.omp/skills` for `<name>/SKILL.md`.
  [Shared roots][oa] include user and project `.agent/skills` and `.agents/skills`.
  [Other sources][op] include plugins, Skillshare, custom directories and managed
  skills. [`skills.enabled` and `skills.enableSkillCommands`][os] default on
  but control discovery and invocation separately.
- **RPC, not just TUI.** `get_available_commands` and `available_commands_update`
  carry [command metadata][om]. [Skill rows][oc] have `source: skill` and name
  `skill:<name>`, not automatic bare aliases. [TUI completion][ot] can match a
  short prefix; `/skills` is [TUI management][ou], not invocation. Send
  `/skill:<name> [args]` in `prompt.message`. The [RPC handler][oh] looks up the
  exact loaded name and builds a skill message. [Standalone `steer` and `follow_up`][od]
  bypass that branch; `prompt.streamingBehavior` is distinct.
- **TaroBird.** The [rpc-ui worker](../../src/codex/omp-rpc-adapter.ts#L738)
  [caches names and aliases](../../src/codex/omp-rpc-adapter.ts#L559-L580) but exposes
  only names and descriptions. [Bare forwarding](../../src/codex/omp-rpc-adapter.ts#L1212-L1285)
  checks file-free owner text against that cache. Its [parser](../../src/codex/pi-rpc-protocol.ts#L568-L574)
  rejects `/` inside names, including upstream [collision names][ox] like
  `/skill:team/review`. This gates forwarding, **not execution**: [omp trims leading
  whitespace][ol] and accepts [inline tokens in prose][oi]. A prepended newline
  is not a reliable escape.

[kf]: https://github.com/MoonshotAI/kimi-code/blob/e53db4ee83a04e7856c573af100abb1fe87153fa/docs/en/customization/skills.md#L7-L33
[kr]: https://github.com/MoonshotAI/kimi-code/blob/e53db4ee83a04e7856c573af100abb1fe87153fa/docs/en/customization/skills.md#L85-L109
[kc]: https://github.com/MoonshotAI/kimi-code/blob/e53db4ee83a04e7856c573af100abb1fe87153fa/packages/agent-core-v2/src/features/skill/project/projectSkillCatalogService.ts#L69-L77
[ko]: https://github.com/MoonshotAI/kimi-code/blob/e53db4ee83a04e7856c573af100abb1fe87153fa/docs/en/reference/kimi-command.md#L99-L109
[ka]: https://github.com/MoonshotAI/kimi-code/blob/e53db4ee83a04e7856c573af100abb1fe87153fa/packages/acp-server/src/session.ts#L397-L452
[kp]: https://github.com/MoonshotAI/kimi-code/blob/e53db4ee83a04e7856c573af100abb1fe87153fa/packages/acp-server/src/slash.ts#L19-L82
[ki]: https://github.com/MoonshotAI/kimi-code/blob/e53db4ee83a04e7856c573af100abb1fe87153fa/packages/acp-server/src/session.ts#L537-L542
[kt]: https://github.com/MoonshotAI/kimi-code/blob/e53db4ee83a04e7856c573af100abb1fe87153fa/docs/en/reference/slash-commands.md#L149-L170
[kx]: https://github.com/MoonshotAI/kimi-code/blob/e53db4ee83a04e7856c573af100abb1fe87153fa/apps/kimi-code/src/tui/utils/inline-skill-tokens.ts#L79-L106
[kw]: https://github.com/MoonshotAI/kimi-cli/blob/9ab1286b8fe4e6bcd116949a27ce5e0ac3389c82/README.md#L1-L10
[ks]: https://github.com/MoonshotAI/kimi-cli/blob/9ab1286b8fe4e6bcd116949a27ce5e0ac3389c82/src/kimi_cli/wire/server.py#L423-L429
[ku]: https://github.com/MoonshotAI/kimi-cli/blob/9ab1286b8fe4e6bcd116949a27ce5e0ac3389c82/src/kimi_cli/wire/server.py#L644-L668
[kl]: https://github.com/MoonshotAI/kimi-cli/blob/9ab1286b8fe4e6bcd116949a27ce5e0ac3389c82/src/kimi_cli/soul/kimisoul.py#L854-L916
[on]: https://github.com/can1357/oh-my-pi/blob/7f7ede0c9f2e295c188d8b1979db120bf61d3109/packages/coding-agent/src/discovery/builtin.ts#L319-L345
[oa]: https://github.com/can1357/oh-my-pi/blob/7f7ede0c9f2e295c188d8b1979db120bf61d3109/packages/coding-agent/src/discovery/agents.ts#L158-L177
[op]: https://github.com/can1357/oh-my-pi/blob/7f7ede0c9f2e295c188d8b1979db120bf61d3109/docs/skills.md#L75-L121
[os]: https://github.com/can1357/oh-my-pi/blob/7f7ede0c9f2e295c188d8b1979db120bf61d3109/packages/coding-agent/src/extensibility/settings.ts#L52-L64
[om]: https://github.com/can1357/oh-my-pi/blob/7f7ede0c9f2e295c188d8b1979db120bf61d3109/docs/rpc.md#L1078-L1086
[oc]: https://github.com/can1357/oh-my-pi/blob/7f7ede0c9f2e295c188d8b1979db120bf61d3109/packages/coding-agent/src/slash-commands/available-commands.ts#L46-L73
[ot]: https://github.com/can1357/oh-my-pi/blob/7f7ede0c9f2e295c188d8b1979db120bf61d3109/packages/coding-agent/src/autocomplete/autocomplete.ts#L490-L501
[ou]: https://github.com/can1357/oh-my-pi/blob/7f7ede0c9f2e295c188d8b1979db120bf61d3109/packages/coding-agent/src/slash-commands/builtin-skills.ts#L102-L119
[oh]: https://github.com/can1357/oh-my-pi/blob/7f7ede0c9f2e295c188d8b1979db120bf61d3109/packages/coding-agent/src/modes/rpc/rpc-mode.ts#L300-L376
[od]: https://github.com/can1357/oh-my-pi/blob/7f7ede0c9f2e295c188d8b1979db120bf61d3109/packages/coding-agent/src/modes/rpc/rpc-mode.ts#L2273-L2295
[ox]: https://github.com/can1357/oh-my-pi/blob/7f7ede0c9f2e295c188d8b1979db120bf61d3109/docs/skills.md#L141-L148
[ol]: https://github.com/can1357/oh-my-pi/blob/7f7ede0c9f2e295c188d8b1979db120bf61d3109/packages/coding-agent/src/extensibility/skills.ts#L882-L896
[oi]: https://github.com/can1357/oh-my-pi/blob/7f7ede0c9f2e295c188d8b1979db120bf61d3109/packages/coding-agent/src/extensibility/skill-tokens.ts#L1-L34
