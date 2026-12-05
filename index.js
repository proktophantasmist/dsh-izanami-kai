/**
 * dsh-izanami-kai — 伊邪那美·解
 *
 * 拦下模型对同一工具、同一参数的重复调用。
 *
 * 节奏：
 *   第 1 次       照常放行
 *   第 2 到 4 次  不执行，把一句人话当工具结果回给模型（pipeline 会包成 `Error: ...`）
 *   第 5 次       不执行，同时挂一个收束标记
 *   下一次响应    带着标记的流里，工具调用块整段收掉；模型看不到调用，判定本轮完成，
 *                 对话收住，不会自己绕下去
 *
 * 为什么计数放在 pre-execute：被拦下的调用也必须算进链里，否则模型被拒一次、
 * 下一次又是"第 1 次"，永远到不了上限。放这里最直接。
 *
 * 只在带标记的流上动手；没有标记时原样透传，一个 chunk 都不碰。
 *
 * @module dsh-izanami-kai
 */

import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { dirname as dirnamePath, join as joinPath } from 'node:path'

export const name = 'dsh-izanami-kai'

/** 需要 tools 的事件面与 llm 的流事件面。 */
export const inject = ['tools', 'llm']

/**
 * 借宿主的 schemastery：本插件是本地 link 安装，自己没装依赖，
 * 从 DSH 安装目录的 package.json 解析最稳，版本也正好跟宿主一致。
 */
/**
 * 借宿主的 schemastery：本插件是本地 link 安装，自己没装依赖，
 * 从 DSH 安装目录的 package.json 解析最稳，版本也正好跟宿主一致。
 * 宿主进程里通常没有 DSH_INSTALL_DIR，Electron 的 process.resourcesPath 才是可靠的落脚点。
 */
function loadSchema() {
  const bases = []
  if (process.env.DSH_INSTALL_DIR) bases.push(`${process.env.DSH_INSTALL_DIR}/package.json`)
  if (typeof process.resourcesPath === 'string') bases.push(joinPath(process.resourcesPath, 'app.asar', 'dsh', 'package.json'))
  if (typeof process.execPath === 'string') bases.push(joinPath(dirnamePath(process.execPath), 'resources', 'app.asar', 'dsh', 'package.json'))
  bases.push(new URL('./package.json', import.meta.url).href)
  for (const base of bases) {
    try {
      return createRequire(base)('@deepseek-ai/schemastery')
    } catch {
      // 换下一个来源，都拿不到就退回常量默认值。
    }
  }
  return undefined
}

const z = loadSchema()

/** 设置页的可编辑字段；volatile 表示运行中改了就热更新。 */
export const Config = z === undefined ? undefined : z.object({
  repeatLimit: z.number().min(2).max(5).step(1).default(2).volatile()
    .description('同工具同参数重复到第几次开始拦下'),
  stopLimit: z.number().min(3).max(9).step(1).default(5).volatile()
    .description('重复到第几次收束本轮'),
})

/** 第几次开始拦（同工具同参数连续调用）。 */
const DEFAULT_REPEAT_LIMIT = 2

/** 第几次开始收束本轮。 */
const DEFAULT_STOP_LIMIT = 5

/** 取整并夹在区间里；配置读不到或读到脏值时退回默认。 */
function clampInt(value, fallback, min, max) {
  const number = Math.floor(Number(value))
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, number))
}

/**
 * volatile 字段在 config 上是带 get() 的信号，改了就热更新；
 * 没声明 volatile（或退回常量）时是普通值。两种都认。
 */
function readNumber(field, fallback, min, max) {
  const raw = field !== null && typeof field === 'object' && typeof field.get === 'function'
    ? field.get()
    : field
  return clampInt(raw, fallback, min, max)
}

/** 当前生效的一组阈值；收束点至少比拦截点晚一次，否则第二下就停。 */
function limitsOf(config) {
  const source = config ?? {}
  const repeatLimit = readNumber(source.repeatLimit, DEFAULT_REPEAT_LIMIT, 2, 5)
  const stopLimit = readNumber(source.stopLimit, DEFAULT_STOP_LIMIT, repeatLimit + 1, 9)
  return { repeatLimit, stopLimit }
}

/** 第 2 到 4 次的拒绝理由：事实 + 出路，别只下禁令。 */
function repeatReason(count) {
  return `本次调用未执行：同工具同参数已重复第 ${count} 次，结果与上一次完全相同，`
    + '不会再出新信息。换参数、换工具，或者直接说结论。'
}

/** 第 5 次及以后的拒绝理由。 */
const STOP_REASON = '本次调用未执行：同一条调用已重复到上限，本轮停止。'

/** 收束那一轮补给人看的正文，避免界面只剩一片空白。 */
const STOP_NOTICE = '伊邪那美·解！同一条调用已重复到上限，本次未执行，请重新发起对话。'

/** 折叠后喂给模型的那一句：把这一段整段回退，让它重新想。 */
const FOLD_NOTICE = '重复调用工具被拦截，已回退至前一轮思考，请重新开始。'

/**
 * 找「第二次重复调用」的起点：扫 surface 里所有含同名工具调用的
 * assistant 消息，取第二个。第一次调用永远留着——像发消息这种有
 * 副作用的工具，折掉第一次模型就忘了自己已经发过，会再发一遍。
 * 找不到第二次就返回 undefined（说明这是首次，不折）。
 */
function findRepeatStartSeq(session, toolName) {
  const nodes = session.surface?.nodes
  if (!Array.isArray(nodes) || nodes.length === 0) return undefined
  const events = session.snapshotEvents()
  const bySeq = new Map(events.map(event => [event.seq, event]))
  const hits = []
  for (const seq of nodes) {
    const event = bySeq.get(seq)
    if (event === undefined || event.type !== 'assistant/message') continue
    const content = event.data?.message?.content
    if (!Array.isArray(content)) continue
    if (content.some(block => block?.type === 'tool-call' && block?.name === toolName)) hits.push(seq)
  }
  return hits.length >= 2 ? hits[1] : undefined
}

/**
 * 把 [startSeq, 当前结尾) 整段替换成一句折叠提示。
 * 日志只追加不删，原始记录还在盘上；喂给模型的那份被换掉。
 */
function foldRepeats(session, startSeq) {
  if (startSeq === undefined) return undefined
  // 替换区间是闭区间 [startSeq, endSeq]，两端都必须是 surface 里现存的节点；
  // 还要把整段被遮蔽的节点 seq 列进 sourceEventSeqs，否则 session 拒绝。
  // surface 在 session.surface 上，不在 session 本身上（session.nodes 是 undefined）。
  const nodes = session.surface?.nodes
  if (!Array.isArray(nodes)) return false
  const startIdx = nodes.indexOf(startSeq)
  if (startIdx < 0) return false
  const endIdx = nodes.length - 1
  if (endIdx < startIdx) return false
  const endSeq = nodes[endIdx]
  const shadowed = nodes.slice(startIdx)
  const message = {
    role: 'user',
    id: `izanami-${randomUUID()}`,
    content: [{ type: 'text', text: FOLD_NOTICE }],
    // 不能用 compact-checkpoint：那个来源要求同一份日志里有配套的
    // compaction/start 事件，否则 DSH 加载会话时整份拒掉（"compaction
    // checkpoint has no matching compaction/start"）。普通来源就够。
    source: { kind: 'izanami-kai' },
  }
  const event = session.append('user/message', message, {
    surfaceOp: { op: 'replace', startSeq, endSeq },
    sourceEventSeqs: shadowed,
  })
  return event.seq
}

/**
 * 每个会话一条链：当前键、累计次数、是否已挂收束标记。
 * 用 sessionId 而不是 Agent 实例，是因为 llm/stream 那边只拿得到 sessionId。
 * @type {Map<string, { key: string, count: number, stopped: boolean }>}
 */
const chains = new Map()

/**
 * 参数规范化：对象按键名排序后序列化，属性顺序不同也算同一次调用。
 * 入参是 loop 的 JSON.parse 结果，值域就是 JSON，不用管 bigint/循环引用。
 */
function sortJsonValue(value) {
  if (Array.isArray(value)) return value.map(sortJsonValue)
  if (value !== null && typeof value === 'object') {
    const sorted = {}
    for (const key of Object.keys(value).sort()) sorted[key] = sortJsonValue(value[key])
    return sorted
  }
  return value
}

/** 一次调用的身份键：工具名 + 规范化的参数。 */
function callKey(toolName, argumentsValue) {
  return `${toolName}\u0000${JSON.stringify(sortJsonValue(argumentsValue))}`
}

/**
 * 把带标记的流包一层：吞掉工具调用块；整轮一个字都没有时补一句提示。
 * 没有工具调用块的流原样放行，包括中途放弃的那种。
 */
async function* guardStream(source) {
  const toolIndexes = new Set()
  const usedIndexes = new Set()
  let sawToolCall = false
  let wroteText = false

  for await (const chunk of source) {
    if (chunk.type === 'block-start') {
      usedIndexes.add(chunk.index)
      if (chunk.blockType === 'tool-call') {
        toolIndexes.add(chunk.index)
        sawToolCall = true
        continue
      }
      yield chunk
      continue
    }
    if (chunk.type === 'tool-call-delta' && toolIndexes.has(chunk.index)) continue
    if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call' && toolIndexes.has(chunk.index)) continue

    if (chunk.type === 'text-delta') wroteText = true

    if (chunk.type === 'finish') {
      if (sawToolCall && !wroteText) {
        const index = usedIndexes.size === 0 ? 0 : Math.max(...usedIndexes) + 1
        yield { type: 'block-start', index, blockType: 'text' }
        yield { type: 'text-delta', index, text: STOP_NOTICE }
        yield { type: 'block-end', index, block: { type: 'text', text: STOP_NOTICE } }
      }
      yield chunk
      continue
    }

    yield chunk
  }
}

/**
 * 装监听。
 * @param {import('@deepseek-ai/cordis').Context} ctx - 插件上下文，卸载时监听一起收走。
 */
export function apply(ctx, config) {
  ctx.on('tools/pre-execute', (exec, next) => {
    // 只有模型发起的调用才计数：直接调 ctx.tools.execute() 的没有 agent，
    // PTC 里层调用有 parent，也不算一次独立的伸手。
    if (exec.agent === undefined || exec.parent !== undefined) return next()

    const key = callKey(exec.name, exec.arguments)
    const previous = chains.get(exec.agent.id)
    const sameKey = previous !== undefined && previous.key === key
    const count = sameKey ? previous.count + 1 : 1
    const chain = {
      key,
      count,
      stopped: sameKey ? previous.stopped : false,
      foldStartSeq: sameKey ? previous.foldStartSeq : undefined,
      foldAnchorSeq: sameKey ? previous.foldAnchorSeq : undefined,
      pendingFold: sameKey ? previous.pendingFold : false,
      session: exec.agent.session,
      toolName: exec.name,
    }
    chains.set(exec.agent.id, chain)

    const { repeatLimit, stopLimit } = limitsOf(config)

    if (count < repeatLimit) return next()

    if (count >= stopLimit) {
      chain.stopped = true
      return { kind: 'deny', reason: STOP_REASON }
    }

    return { kind: 'deny', reason: repeatReason(count) }
  })

  // 调用结束后（包括被 pre-execute 拒掉的那种）先挂一个「待折叠」标记。
  // 这里不能直接折：post-execute 跑的时候，本次的 tool/result 还没进 surface，
  // 现在折只会把 assistant 消息折掉、把工具结果留在外面，下一轮请求就会因为
  // 「tool result has no matching call」被上游拒掉。真正的折叠推迟到下一次
  // llm/stream 之前，那时 surface 已经完整。
  ctx.on('tools/post-execute', (exec, result, next) => {
    if (exec.agent === undefined || exec.parent !== undefined) return next()

    const chain = chains.get(exec.agent.id)
    if (chain === undefined) return next()

    const { repeatLimit } = limitsOf(config)
    if (chain.count < repeatLimit) return next()

    chain.pendingFold = true
    return next()
  })

  // 注意：llm/stream 的 next 是同步的 `() => AsyncIterable<StreamChunk>`，
  // listener 也必须同步返回 AsyncIterable。写成 async 函数会把返回值变成
  // Promise，分发器当场报 "next(...) is not a function or its return value
  // is not async iterable"。
  ctx.on('llm/stream', (options, next) => {
    const sessionId = options.sessionId
    if (sessionId === undefined) return next()

    const chain = chains.get(sessionId)
    if (chain === undefined) return next()

    // 上一次被拦的重复调用，到这里才折：surface 已经带上它的 tool/result，
    // 折叠区间能一口气盖到结尾，不会留下孤儿结果。
    if (chain.pendingFold) {
      try {
        if (chain.foldAnchorSeq === undefined) {
          if (chain.foldStartSeq === undefined) {
            chain.foldStartSeq = findRepeatStartSeq(chain.session, chain.toolName)
          }
          chain.foldAnchorSeq = chain.foldStartSeq
        }
        // 起点就认「上一次折出来的那条提示」：这一次折会把旧提示连同
        // 这中间的正文一起盖掉，最后 surface 里只剩一个折叠块。
        const nextAnchor = foldRepeats(chain.session, chain.foldAnchorSeq)
        if (typeof nextAnchor === 'number') chain.foldAnchorSeq = nextAnchor
      } catch (error) {
        ctx.logger?.warn?.(`izanami-kai: fold skipped (${String(error)})`)
      }
      chain.pendingFold = false
    }

    const stream = next()
    if (!chain.stopped) return stream

    // 标记只管这一轮，消费掉就清，下一轮重新从第 1 次算。
    chains.delete(sessionId)
    return guardStream(stream)
  })

  // 用户插话就是新的一轮，重复不该跨轮累积。
  ctx.on('agent/pre-step', ({ agent, messages }, next) => {
    if (messages.some(message => message.source?.kind === 'user')) chains.delete(agent.id)
    return next()
  })
}
