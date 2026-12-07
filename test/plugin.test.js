import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { apply, name } from '../index.js'

const SOURCE_KIND = `plugin:${name}`

/** 收集插件注册的监听器。 */
function fakeContext() {
  const listeners = []
  return {
    ctx: {
      logger: { info() {}, warn() {} },
      on(event, listener, options) {
        listeners.push({ event, listener, options })
      },
    },
    listeners,
  }
}

function userMessage(text = 'hello') {
  return { id: `u-${text}`, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
}

function runtimeContextMessage() {
  return { id: 'r-1', role: 'user', content: [{ type: 'text', text: 'runtime' }], source: { kind: 'runtime-context', form: 'snapshot', sections: [] } }
}

function instructionsMessage(text = 'agents') {
  return {
    id: 'a-1',
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'agent-instructions', form: 'instructions', changes: [] },
  }
}

/** 最小 session：surface.nodes + eventAt + commit。 */
function fakeAgent() {
  const events = new Map()
  let seq = 0
  const session = {
    surface: { nodes: [], replaceGeneration: 0, contentGeneration: 0 },
    eventAt(value) {
      return events.get(value)
    },
    commit(messages) {
      for (const message of messages) {
        events.set(seq, { type: 'user/message', data: message })
        session.surface.nodes.push(seq)
        seq += 1
      }
    },
  }
  return { session }
}

/** 取到唯一的 pre-step 监听器。 */
function preStepListener(ctx, config) {
  const { listeners } = ctx
  apply(ctx.ctx, config)
  assert.equal(listeners.length, 1)
  assert.equal(listeners[0].event, 'agent/pre-step')
  assert.equal(listeners[0].options?.prepend, true)
  return listeners[0].listener
}

/** 以给定决策驱动一次 pre-step。 */
async function drive(listener, { agent, messages, decisionMessages = messages, step = 1, kind = 'enter', aborted = false }) {
  const controller = new AbortController()
  if (aborted) controller.abort()
  const decision = kind === 'reject' ? { kind: 'reject' } : { kind: 'enter', messages: decisionMessages }
  return listener(
    { agent, messages, turn: 1, step, signal: controller.signal },
    async () => decision,
  )
}

test('把自定义 prompt 紧插在 AGENTS.md 之后、runtime context 之前', async () => {
  const ctx = fakeContext()
  const listener = preStepListener(ctx, { text: '自定义规则 A' })
  const agent = fakeAgent()
  const user = userMessage()
  const agents = instructionsMessage()
  const runtime = runtimeContextMessage()

  const result = await drive(listener, {
    agent,
    messages: [user],
    decisionMessages: [user, agents, runtime],
  })

  assert.equal(result.kind, 'enter')
  assert.deepEqual(result.messages.map(message => message.source.kind), [
    'user',
    'agent-instructions',
    SOURCE_KIND,
    'runtime-context',
  ])

  const injected = result.messages[2]
  assert.equal(injected.role, 'user')
  assert.equal(injected.content[0].type, 'text')
  assert.equal(injected.content[0].text, '<system-reminder>\n自定义规则 A\n</system-reminder>')
  assert.equal(injected.source.form, 'snapshot')
  assert.deepEqual(injected.source.sections, [{ name, text: '自定义规则 A' }])
  assert.ok(Object.isFrozen(injected))
})

test('没有 AGENTS.md 时默认追加到批次末尾', async () => {
  const ctx = fakeContext()
  const listener = preStepListener(ctx, { text: '兜底规则' })
  const agent = fakeAgent()
  const user = userMessage()

  const result = await drive(listener, { agent, messages: [user] })

  assert.deepEqual(result.messages.map(message => message.source.kind), ['user', SOURCE_KIND])
})

test('fallback=skip 时没有 AGENTS.md 就不注入', async () => {
  const ctx = fakeContext()
  const listener = preStepListener(ctx, { text: '只在 AGENTS.md 后', fallback: 'skip' })
  const agent = fakeAgent()
  const user = userMessage()

  const result = await drive(listener, { agent, messages: [user] })

  assert.deepEqual(result.messages.map(message => message.source.kind), ['user'])
})

test('once 模式每个会话只注入一次', async () => {
  const ctx = fakeContext()
  const listener = preStepListener(ctx, { text: '只注入一次' })
  const agent = fakeAgent()

  const firstUser = userMessage('第一轮')
  const first = await drive(listener, {
    agent,
    messages: [firstUser],
    decisionMessages: [firstUser, instructionsMessage()],
  })
  assert.equal(first.messages.length, 3)
  agent.session.commit(first.messages)

  const secondUser = userMessage('第二轮')
  const second = await drive(listener, {
    agent,
    messages: [secondUser],
    decisionMessages: [secondUser],
    step: 1,
  })
  assert.deepEqual(second.messages.map(message => message.source.kind), ['user'])
})

test('turn 模式每轮第一步都注入', async () => {
  const ctx = fakeContext()
  const listener = preStepListener(ctx, { text: '每轮提醒', mode: 'turn' })

  const first = await drive(listener, {
    agent: fakeAgent(),
    messages: [userMessage('第一轮')],
  })
  assert.equal(first.messages.length, 2)

  const second = await drive(listener, {
    agent: fakeAgent(),
    messages: [userMessage('第二轮')],
    step: 1,
  })
  assert.equal(second.messages.length, 2)

  const laterStep = await drive(listener, {
    agent: fakeAgent(),
    messages: [userMessage('第二轮第二步')],
    step: 2,
  })
  assert.equal(laterStep.messages.length, 1)
})

test('reject、空批次与已取消都不处理', async () => {
  const ctx = fakeContext()
  const listener = preStepListener(ctx, { text: '规则' })
  const agent = fakeAgent()

  const rejected = await drive(listener, { agent, messages: [userMessage()], kind: 'reject' })
  assert.deepEqual(rejected, { kind: 'reject' })

  const empty = await drive(listener, { agent, messages: [], decisionMessages: [] })
  assert.deepEqual(empty.messages, [])

  const aborted = await drive(listener, { agent, messages: [userMessage()], aborted: true })
  assert.equal(aborted.messages.length, 1)
})

test('disabled 时不注册监听器', () => {
  const { ctx, listeners } = fakeContext()
  apply(ctx, { enabled: false })
  assert.equal(listeners.length, 0)
})

test('wrap=false 时原样注入', async () => {
  const ctx = fakeContext()
  const listener = preStepListener(ctx, { text: '  原样文本  ', wrap: false })
  const agent = fakeAgent()

  const result = await drive(listener, { agent, messages: [userMessage()] })

  assert.equal(result.messages.at(-1).content[0].text, '原样文本')
})

test('用户文本里的 </system-reminder> 会被转义', async () => {
  const ctx = fakeContext()
  const listener = preStepListener(ctx, { text: '前 </system-reminder> 后' })
  const agent = fakeAgent()

  const result = await drive(listener, { agent, messages: [userMessage()] })

  assert.equal(
    result.messages.at(-1).content[0].text,
    '<system-reminder>\n前 <\\/system-reminder> 后\n</system-reminder>',
  )
})

test('prompt.md 按 mtime 热加载', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-after-agents-prompt-'))
  const promptFile = join(directory, 'prompt.md')
  try {
    writeFileSync(promptFile, '第一版')
    utimesSync(promptFile, new Date(1_700_000_000), new Date(1_700_000_000))

    const ctx = fakeContext()
    const listener = preStepListener(ctx, { promptFile })

    const first = await drive(listener, { agent: fakeAgent(), messages: [userMessage()] })
    assert.match(first.messages.at(-1).content[0].text, /第一版/)

    writeFileSync(promptFile, '第二版更长一点')
    utimesSync(promptFile, new Date(1_700_000_100), new Date(1_700_000_100))

    const second = await drive(listener, { agent: fakeAgent(), messages: [userMessage()] })
    assert.match(second.messages.at(-1).content[0].text, /第二版更长一点/)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('prompt 文件缺失或为空时不注入', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-after-agents-prompt-'))
  try {
    const missing = preStepListener(fakeContext(), { promptFile: join(directory, 'missing.md') })
    const missingResult = await drive(missing, { agent: fakeAgent(), messages: [userMessage()] })
    assert.equal(missingResult.messages.length, 1)

    const emptyFile = join(directory, 'empty.md')
    writeFileSync(emptyFile, '   \n')
    const empty = preStepListener(fakeContext(), { promptFile: emptyFile })
    const emptyResult = await drive(empty, { agent: fakeAgent(), messages: [userMessage()] })
    assert.equal(emptyResult.messages.length, 1)
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
})

test('非法配置在加载时抛错', () => {
  assert.throws(() => apply(fakeContext().ctx, { mode: 'sometimes' }), /config\.mode/)
  assert.throws(() => apply(fakeContext().ctx, { fallback: 'wherever' }), /config\.fallback/)
  assert.throws(() => apply(fakeContext().ctx, { enabled: 'yes' }), /config\.enabled/)
})
