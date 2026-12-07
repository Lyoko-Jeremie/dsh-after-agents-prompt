# dsh-after-agents-prompt

DeepSeek Harness 插件：在 `AGENTS.md` / `CLAUDE.md` 基线被折进请求之后，**紧跟其后**插入一段可定制的 `<system-reminder>` prompt。

它解决的是一个具体的位置问题：`@deepseek-ai/dsh-agent-instructions` 会在每个请求批次里追加项目说明，而普通插件若只是往批次末尾追加内容，定制 prompt 会落到运行时上下文之后，离项目说明很远。本插件监听 `agent/pre-step` 瀑布事件，等所有折叠逻辑跑完后，把消息插到 `agent-instructions` 消息的**正后方**。

## 工作机制

1. 以 `{ prepend: true }` 注册 `agent/pre-step` 监听器，保证先于其它监听器执行。
2. `await next()`，让 `agent-instructions` 等插件完成消息折叠。
3. 在 `decision.messages` 里从后往前找最后一条 `source.kind === 'agent-instructions'` 的消息。
4. 构造一条 user 消息（`source.kind = 'plugin:dsh-after-agents-prompt'`，`form = 'snapshot'`），用 `toSpliced` 插到该消息的 `index + 1`。
5. 返回新的 decision，`agent-loop` 会把它作为 `user/message` 正常写入会话日志。

因为没有 anchor 时也能工作，插件提供两种兜底：`fallback: end` 追加到批次末尾，`fallback: skip` 直接不注入。

### 为什么零运行时依赖

本地插件通常以 `link:` 方式装进 profile。此时模块的真实路径在 profile 的 `node_modules` 之外，静态 `import '@deepseek-ai/dsh-llm'` 这类裸导入会解析失败。因此本插件只使用 `node:*`，并本地复刻 `createUserMessage` 的构造方式（`structuredClone` + 深冻结 + `randomUUID`），不引入任何 `@deepseek-ai/*` 依赖。

## 安装（尚未安装）

本仓库当前**只编写、未安装**。需要启用时，任选一种：

### 方式 A：作为 bundle 安装（与 deepseek-harness-zh-cn 一致）

```sh
# 1. 把本地目录链接进 web profile（会把依赖写进 profile 的 package.json）
dsh plugin --profile web add link:H:/DSH/dsh-after-agents-prompt

# 2. 把包名加入 profile 的 dsh.profile.bundles
#    编辑 C:\Users\luche\.dsh\profiles\web\package.json：
#      "dsh": { "profile": { "bundles": [ ..., "dsh-after-agents-prompt" ] } }

# 3. 重启 Web 应用
```

`package.json` 里的 `dsh.bundle.patch` 指向本仓库的 `cordis.patch.yml`，它只做一件事：插入 `id: after-agents-prompt` 的插件条目。

### 方式 B：直接写进 profile 的 cordis.patch.yml

完成方式 A 的第 1 步后，不修改 bundles，而是在 `C:\Users\luche\.dsh\profiles\web\cordis.patch.yml` 里追加：

```yaml
- insert:
    - id: after-agents-prompt
      name: 'dsh-after-agents-prompt'
```

## 配置

```yaml
- insert:
    - id: after-agents-prompt
      name: 'dsh-after-agents-prompt'
      config:
        enabled: true          # false 时完全不注册监听器
        promptFile: prompt.md  # 相对本插件目录，也可写绝对路径
        text: ''               # 非空时优先于 promptFile
        mode: once             # once = 每个会话一次；turn = 每轮第一步
        fallback: end          # 没有 AGENTS.md 时：end 追加到末尾 / skip 不注入
        wrap: true             # 是否套 <system-reminder> 外框
```

| 字段 | 类型 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | 为 `false` 时直接返回，不注册监听器。 |
| `promptFile` | string | `'prompt.md'` | 提示词文件。相对路径按插件目录解析；按 mtime + size 缓存，编辑后下一轮生效。 |
| `text` | string | `''` | 内联提示词。非空时完全忽略 `promptFile`。 |
| `mode` | `'once' \| 'turn'` | `'once'` | `once` 每个会话只注入一次；`turn` 每轮第一步注入。 |
| `fallback` | `'end' \| 'skip'` | `'end'` | 批次里找不到 `agent-instructions` 消息时的行为。 |
| `wrap` | boolean | `true` | 是否用 `<system-reminder>` 包裹。 |

非法值（如 `mode: 'sometimes'`）在加载时直接抛 `TypeError`，不会静默降级。

## prompt.md

`prompt.md` 是实际注入的内容，**原样**注入（只裁掉首尾空白，不渲染 Markdown）。仓库里该文件是空的，所以默认不会注入任何东西。

可以复制 `prompt.example.md` 作为起点：

```sh
cp prompt.example.md prompt.md
```

行为细节：

- 空文件或只有空白：不注入。
- 文件不存在：告警一次，之后每轮返回空串，不注入。
- 文本里若出现 `</system-reminder>`，会被转义为 `<\/system-reminder>`，避免提前闭合外框（与 `agent-instructions` 的处理一致）。
- `wrap: false` 时连外框一起省略，纯文本注入。

## 去重与边界

- 同一步里批次已经含本插件消息（瀑布被重放）时不再注入。
- `reject` 决策、`signal.aborted`、空批次：原样返回，不注入。
- `once` 模式先用 `WeakSet` 记住已处理会话，再回退到扫描 `session.surface.nodes` + `eventAt`，避免每步全量扫描。
- 本插件不改变任何已有消息，只插入一条新消息。

## 测试

```sh
"C:/Users/luche/AppData/Roaming/nvm/v24.22.1/node.exe" --test
# 12 tests, 12 pass
```

测试使用 `node:test` 与最小化的 fake `ctx` / `session`，覆盖：紧贴 AGENTS.md 插入、两种兜底、`once` / `turn`、reject / 空批次 / aborted、`disabled`、`wrap: false`、闭合标签转义、`prompt.md` 热加载、文件缺失 / 空白、非法配置。

## 已知限制

- 依赖 `agent-instructions` 插件使用的 `source.kind === 'agent-instructions'`。上游若改名，需要同步更新 `INSTRUCTIONS_KIND`。
- `once` 去重依赖 `session.surface.nodes` 与 `eventAt` 的可见性；这是当前会话接口的稳定部分，但属于实现耦合。
- 插件只负责“插入一条 user 消息”，不参与压缩或裁剪；消息是否保留由会话层决定。
- 以 `link:` 安装时不要给本插件加 `@deepseek-ai/*` 静态依赖，原因见上。

## License

MIT
