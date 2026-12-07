/**
 * dsh-after-agents-prompt
 *
 * 在 `agent-instructions` 插件把 AGENTS.md / CLAUDE.md 基线折进请求批次之后，
 * 紧跟其后插入一段用户自定义的 `<system-reminder>` prompt。
 *
 * 机制与 `deepseek-harness-zh-cn` 相同：监听 `agent/pre-step` 瀑布事件，
 * 先 `await next()` 让其余插件（含 agent-instructions）完成折叠，再把
 * 自己构造的 user 消息插到 `agent-instructions` 消息的后面。
 *
 * 本插件不静态导入任何 `@deepseek-ai/*` 包：以 `link:` 方式挂载时，插件的
 * 真实路径不在 profile 的 node_modules 之下，裸导入无法解析。因此消息构造
 * 复用 `createUserMessage` 的实现方式（structuredClone + 深冻结 + randomUUID），
 * 运行时只依赖 Node 内置模块。
 *
 * @module dsh-after-agents-prompt
 */

import { randomUUID } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Loader 诊断使用的插件名，同时作为注入消息的 producer kind 后缀。 */
export const name = 'dsh-after-agents-prompt'

/** 不依赖任何 Cordis 服务。 */
export const inject = []

/** 本插件在会话日志里的 producer 身份（与 v3→v4 迁移器给未登记 producer 生成的命名一致）。 */
const SOURCE_KIND = `plugin:${name}`

/** `@deepseek-ai/dsh-agent-instructions` 写入 AGENTS.md 基线时使用的 source kind。 */
const INSTRUCTIONS_KIND = 'agent-instructions'

/** 插件自身目录；`prompt.md` 默认相对它解析。 */
const PLUGIN_DIR = dirname(fileURLToPath(import.meta.url))

const WRAP_OPEN = '<system-reminder>'
const WRAP_CLOSE = '</system-reminder>'

/** 未配置时使用的默认值；与 README 的配置表保持一致。 */
const DEFAULTS = Object.freeze({
  enabled: true,
  text: '',
  promptFile: 'prompt.md',
  mode: 'once',
  fallback: 'end',
  wrap: true,
})

/**
 * 抛出一条带插件名的配置错误。
 * @param {string} message - 面向配置者的说明。
 * @returns {never}
 */
function fail(message) {
  throw new TypeError(`[${name}] ${message}`)
}

/**
 * 合并并校验 Cordis 传入的配置对象。
 *
 * 不导出 schemastery 的 `Config`：本插件零依赖，且配置项很少，手写校验比
 * 依赖注入更省心；非法值在加载时直接抛错，符合「Misconfiguration fails loud」。
 *
 * @param {unknown} raw - cordis.patch.yml 的 `config` 字段。
 * @returns {{ enabled: boolean, text: string, promptFile: string, mode: 'once' | 'turn', fallback: 'end' | 'skip', wrap: boolean }}
 */
function normalizeConfig(raw) {
  const value = raw === undefined || raw === null ? {} : raw
  if (typeof value !== 'object' || Array.isArray(value)) fail('config must be an object')
  const config = { ...DEFAULTS, ...value }
  if (typeof config.enabled !== 'boolean') fail(`config.enabled must be a boolean, got ${typeof config.enabled}`)
  if (typeof config.wrap !== 'boolean') fail(`config.wrap must be a boolean, got ${typeof config.wrap}`)
  if (typeof config.text !== 'string') fail(`config.text must be a string, got ${typeof config.text}`)
  if (typeof config.promptFile !== 'string' || config.promptFile.trim() === '') {
    fail('config.promptFile must be a non-empty string')
  }
  if (config.mode !== 'once' && config.mode !== 'turn') {
    fail(`config.mode must be "once" or "turn", got ${JSON.stringify(config.mode)}`)
  }
  if (config.fallback !== 'end' && config.fallback !== 'skip') {
    fail(`config.fallback must be "end" or "skip", got ${JSON.stringify(config.fallback)}`)
  }
  return config
}

/**
 * 创建提示词读取器。
 *
 * 优先使用 `config.text`；为空时读取 `config.promptFile`。按 mtime + size 缓存，
 * 因此编辑 prompt.md 后下一轮自动生效，无需重启。文件缺失时只告警一次并返回空串。
 *
 * @param {ReturnType<typeof normalizeConfig>} config - 已校验的配置。
 * @param {{ warn?: (message: string) => void } | undefined} logger - Cordis logger（测试中可为 undefined）。
 * @returns {() => string} 返回当前提示词文本。
 */
function createTextReader(config, logger) {
  const fixed = config.text.trim()
  if (fixed !== '') return () => fixed

  const filePath = isAbsolute(config.promptFile)
    ? config.promptFile
    : resolve(PLUGIN_DIR, config.promptFile)

  /** @type {{ mtimeMs: number, size: number, text: string } | undefined} */
  let cache
  let warnedMissing = false

  return () => {
    let info
    try {
      info = statSync(filePath)
    } catch {
      if (!warnedMissing) {
        warnedMissing = true
        logger?.warn?.(`[${name}] prompt file not found: ${filePath}; nothing will be injected`)
      }
      cache = undefined
      return ''
    }
    warnedMissing = false
    if (cache !== undefined && cache.mtimeMs === info.mtimeMs && cache.size === info.size) {
      return cache.text
    }
    try {
      const text = readFileSync(filePath, 'utf8')
      cache = { mtimeMs: info.mtimeMs, size: info.size, text }
      return text
    } catch (error) {
      logger?.warn?.(`[${name}] failed to read ${filePath}: ${error instanceof Error ? error.message : String(error)}`)
      return ''
    }
  }
}

/**
 * 递归冻结一个对象图。
 * @param {unknown} value - 待冻结值。
 * @returns {unknown} 同一个值。
 */
function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const key of Object.keys(value)) deepFreeze(value[key])
  return value
}

/**
 * 构造一条与 `createUserMessage` 结构一致的、已冻结的 user 消息。
 * @param {{ content: object[], source: object }} input - 消息内容与来源。
 * @returns {{ id: string, role: 'user', content: object[], source: object }}
 */
function createUserMessage(input) {
  return deepFreeze(structuredClone({ ...input, role: 'user', id: randomUUID() }))
}

/**
 * 判断一条消息是否由本插件注入。
 * @param {{ source?: { kind?: string } } | undefined} message - 待检查的消息。
 * @returns {boolean}
 */
function isOwnMessage(message) {
  return message?.source?.kind === SOURCE_KIND
}

/**
 * 找到批次里最后一条 AGENTS.md 基线消息的位置。
 * @param {readonly { source?: { kind?: string } }[]} messages - 当前步骤的请求消息。
 * @returns {number} 下标；没有时为 -1。
 */
function lastInstructionsIndex(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.source?.kind === INSTRUCTIONS_KIND) return index
  }
  return -1
}

/**
 * 判断会话可见 surface 里是否已有本插件注入的消息。
 *
 * `surface.nodes` 是当前模型可见顺序的事件序号；`eventAt` 读取事件本体。
 *
 * @param {{ surface?: { nodes?: readonly number[] }, eventAt?: (seq: number) => unknown } | undefined} session - 目标会话。
 * @returns {boolean}
 */
function surfaceHasOwnMessage(session) {
  const nodes = session?.surface?.nodes
  if (!Array.isArray(nodes)) return false
  for (const seq of nodes) {
    const event = typeof session.eventAt === 'function' ? session.eventAt(seq) : undefined
    if (event?.type === 'user/message' && isOwnMessage(event.data)) return true
  }
  return false
}

/**
 * 给提示词套上 `<system-reminder>` 外框，并转义用户文本里出现的闭合标签，
 * 避免提前结束外框（与 agent-instructions 的处理一致）。
 * @param {string} text - 原始提示词。
 * @returns {string} 模型可见文本。
 */
function wrapText(text) {
  return `${WRAP_OPEN}\n${text.replaceAll(WRAP_CLOSE, '<\\/system-reminder>')}\n${WRAP_CLOSE}`
}

/**
 * 挂载插件：注册一个 prepend 的 `agent/pre-step` 监听器。
 *
 * prepend 保证本监听器先于其它监听器执行，`next()` 因此会先跑完
 * agent-instructions 的折叠逻辑；返回结果里已经含有 AGENTS.md 消息，
 * 可以据此把自定义提示词紧插在它后面。
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx - Cordis 上下文。
 * @param {unknown} [config] - cordis.patch.yml 传入的配置。
 * @returns {void}
 */
export function apply(ctx, config) {
  const resolved = normalizeConfig(config)
  if (!resolved.enabled) {
    ctx.logger?.info?.(`[${name}] disabled by config`)
    return
  }

  const readText = createTextReader(resolved, ctx.logger)

  /**
   * 本插件实例已经处理过的会话。`once` 模式下避免每步都全量扫描 surface。
   * @type {WeakSet<object>}
   */
  const injectedSessions = new WeakSet()

  ctx.on('agent/pre-step', async ({ agent, step, signal }, next) => {
    const decision = await next()

    // 被拒绝或已取消：保持链路原样。
    if (decision.kind === 'reject' || signal.aborted) return decision
    // 空批次会开启一次没有模型调用的 turn；此时不能凭本插件造出请求。
    if (decision.messages.length === 0) return decision
    // `turn` 模式只在每轮第一步注入，行为与 deepseek-harness-zh-cn 对齐。
    if (resolved.mode === 'turn' && step !== 1) return decision
    // 同一步里批次已含本插件消息（例如瀑布被重放）：不重复注入。
    if (decision.messages.some(isOwnMessage)) return decision

    const session = agent?.session

    if (resolved.mode === 'once' && session !== undefined) {
      if (injectedSessions.has(session)) return decision
      if (surfaceHasOwnMessage(session)) {
        injectedSessions.add(session)
        return decision
      }
    }

    const anchor = lastInstructionsIndex(decision.messages)
    if (anchor < 0 && resolved.fallback === 'skip') return decision

    const text = readText().trim()
    if (text === '') return decision

    const message = createUserMessage({
      content: [{ type: 'text', text: resolved.wrap ? wrapText(text) : text }],
      source: {
        kind: SOURCE_KIND,
        form: 'snapshot',
        sections: [{ name, text }],
      },
    })

    const index = anchor < 0 ? decision.messages.length : anchor + 1
    return { ...decision, messages: decision.messages.toSpliced(index, 0, message) }
  }, { prepend: true })

  const promptLength = readText().trim().length
  ctx.logger?.info?.(
    `[${name}] ready: mode=${resolved.mode}, fallback=${resolved.fallback}, prompt=${promptLength} chars`,
  )
}
