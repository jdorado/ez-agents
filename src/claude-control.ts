import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { executorInvocation } from './executor.js'

// Claude Code answers control requests in stream-json mode locally: no model
// turn, no tokens. Resolves the success `response`; rejects on an error reply,
// spawn failure, early exit or timeout. The caller supplies the whole environment.
export type ClaudeControl = (subtype: string, env: NodeJS.ProcessEnv, cwd?: string, timeoutMs?: number) => Promise<any>

export const claudeControl: ClaudeControl = (subtype, env, cwd, timeoutMs = 8000) => new Promise((resolve, reject) => {
  const { command, args } = executorInvocation('claude', ['--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence'])
  const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'ignore'] })
  const id = randomUUID()
  let buffer = '', settled = false
  const finish = (error?: Error, response?: unknown) => {
    if (settled) return
    settled = true; clearTimeout(timer); child.stdin!.end(); child.kill()
    error ? reject(error) : resolve(response)
  }
  const timer = setTimeout(() => finish(Object.assign(new Error('timed out'), { code: 'ETIMEDOUT' })), timeoutMs)
  child.on('error', error => finish(error))
  child.stdin!.on('error', () => finish(new Error('Claude closed its input')))
  child.once('close', () => finish(new Error('Claude exited before replying')))
  child.stdout!.setEncoding('utf8')
  child.stdout!.on('data', (chunk: string) => {
    buffer += chunk
    for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
      const line = buffer.slice(0, at)
      buffer = buffer.slice(at + 1)
      let message: any
      try { message = JSON.parse(line) } catch { continue }
      const reply = message?.type === 'control_response' ? message.response : undefined
      if (reply?.request_id !== id) continue
      if (reply.subtype === 'success') finish(undefined, reply.response ?? {})
      else finish(new Error(typeof reply.error === 'string' ? reply.error : 'control request failed'))
    }
  })
  child.stdin!.write(JSON.stringify({ type: 'control_request', request_id: id, request: { subtype } }) + '\n')
})
