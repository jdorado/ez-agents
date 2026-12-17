import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { AuthProfileStatus } from '../src/ai.js'
import { readClaudeLimits, readCodexEmail, readCodexLimits, usageReport } from '../src/usage.js'

// The report takes each home's login state from the shared auth status; tests supply it.
const status = (cli: string, authProfile: string | null = null, extra: Partial<AuthProfileStatus> = {}): AuthProfileStatus => ({
  cli, authProfile, provisioned: true, sharesHostLogin: false, loggedIn: true, method: null,
  credentialFiles: [cli === 'codex' ? 'auth.json' : '.credentials.json'], ...extra })

const temp = async (t: test.TestContext, name: string) => {
  const root = await mkdtemp(path.join(tmpdir(), `ez-usage-${name}-`))
  t.after(() => rm(root, { recursive: true, force: true }))
  return root
}

const fakeCodex = (observed: string, reply: string, noise = '') => `#!${process.execPath}
require('fs').writeFileSync(${JSON.stringify(observed)}, JSON.stringify({ args: process.argv.slice(2), home: process.env.CODEX_HOME }))
let buffer = ''
process.stdin.on('data', chunk => {
  buffer += chunk
  for (let at = buffer.indexOf('\\n'); at >= 0; at = buffer.indexOf('\\n')) {
    const message = JSON.parse(buffer.slice(0, at)); buffer = buffer.slice(at + 1)
    if (message.method === 'initialize') { ${noise}console.log(JSON.stringify({ id: message.id, result: {} })) }
    if (message.method === 'account/rateLimits/read') console.log(JSON.stringify({ id: message.id, ${reply} }))
  }
})`

test('Codex limits come from the app-server of the bound home', { skip: process.platform === 'win32' }, async t => {
  const root = await temp(t, 'codex'), bin = path.join(root, 'bin'), home = path.join(root, 'home'), observed = path.join(root, 'observed.json')
  const prior = process.env.PATH
  t.after(() => { process.env.PATH = prior })
  await mkdir(bin); await mkdir(home)
  process.env.PATH = bin + path.delimiter + prior
  await writeFile(path.join(bin, 'codex'), fakeCodex(observed, `result: { rateLimits: {
    primary: { usedPercent: 28, windowDurationMins: 300, resetsAt: 1900000000 },
    secondary: { usedPercent: 49.4, windowDurationMins: 10080, resetsAt: 1900500000 } } }`), { mode: 0o700 })
  assert.deepEqual(await readCodexLimits(home), [
    { label: '5h', usedPercent: 28, resetsAt: 1900000000 },
    { label: '7d', usedPercent: 49.4, resetsAt: 1900500000 },
  ])
  assert.deepEqual(JSON.parse(await readFile(observed, 'utf8')), { args: ['app-server', '--stdio'], home })

  // A literal `null` line and a server message that carries a method are ignored.
  const reply = `result: { rateLimits: { primary: { usedPercent: 28, windowDurationMins: 300, resetsAt: 1900000000 } } }`
  await writeFile(path.join(bin, 'codex'), fakeCodex(observed, reply, `console.log('null'); console.log(JSON.stringify({ method: 'note', id: 2 })); `), { mode: 0o700 })
  assert.deepEqual(await readCodexLimits(home), [{ label: '5h', usedPercent: 28, resetsAt: 1900000000 }])

  await writeFile(path.join(bin, 'codex'), fakeCodex(observed, `error: { message: 'not logged in' }`), { mode: 0o700 })
  await assert.rejects(readCodexLimits(home), /not logged in\?/)
  process.env.PATH = path.join(root, 'empty')
  await assert.rejects(readCodexLimits(home), /Codex unavailable/)
})

// Reply shape captured from Claude Code 2.1.337 `get_usage` control request.
const usageReply = { rate_limits_available: true, rate_limits: { limits: [
  { kind: 'session', group: 'session', percent: 15, resets_at: '2026-12-17T12:30:00+00:00', is_active: true, scope: null },
  { kind: 'weekly_all', group: 'weekly', percent: 33.4, resets_at: '2026-12-19T17:00:00+00:00', is_active: true, scope: null },
  { kind: 'weekly_scoped', group: 'weekly', percent: 22, resets_at: 'not a date', is_active: true, scope: { model: { id: null, display_name: 'Fa<b>ble' }, surface: null } },
  { kind: 'weekly_scoped', group: 'weekly', percent: 9, resets_at: '2026-12-19T17:00:00+00:00', is_active: true, scope: { model: null, surface: 'cli' } },
  { kind: 'other', group: 'weekly', percent: 5, resets_at: '2026-12-19T17:00:00+00:00', is_active: true, scope: null },
] } }

// Answers one control request like the native client: any other event lines are
// printed first and ignored, then the reply for the request id.
const fakeClaude = (observed: string, response: unknown) => `#!${process.execPath}
const fs = require('fs')
fs.writeFileSync(${JSON.stringify(observed)}, JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(), config: process.env.CLAUDE_CONFIG_DIR, token: process.env.CLAUDE_CODE_OAUTH_TOKEN }))
process.stdin.setEncoding('utf8')
let input = ''
process.stdin.on('data', chunk => {
  input += chunk
  if (!input.includes('\\n')) return
  const request = JSON.parse(input)
  console.log(JSON.stringify({ type: 'system', subtype: 'init' }))
  console.log(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: 'other', response: {} } }))
  console.log(JSON.stringify({ type: 'control_response', response: { ...${JSON.stringify(response)}, request_id: request.request_id, ...(request.request.subtype === 'get_usage' ? {} : { subtype: 'error', error: 'unexpected' }) } }))
})
process.stdin.on('end', () => process.exit(0))`

test('Claude limits come from the get_usage control request of the bound home', { skip: process.platform === 'win32' }, async t => {
  const root = await temp(t, 'claude'), bin = path.join(root, 'bin'), home = path.join(root, 'home'), observed = path.join(root, 'observed.json')
  const prior = process.env.PATH
  t.after(() => { process.env.PATH = prior })
  await mkdir(bin); await mkdir(home)
  await writeFile(path.join(home, 'oauth-token'), 'sk-ant-oat01-named_profile_token_value')
  process.env.PATH = bin + path.delimiter + prior
  const install = (response: unknown) => writeFile(path.join(bin, 'claude'), fakeClaude(observed, response), { mode: 0o700 })

  await install({ subtype: 'success', response: usageReply })
  assert.deepEqual(await readClaudeLimits(home, 'work'), [
    { label: '5h', usedPercent: 15, resetsAt: 1797510600 },
    { label: '7d all', usedPercent: 33.4, resetsAt: 1797699600 },
    { label: '7d Fabble', usedPercent: 22 },
  ])
  // The native client runs in the bound home; Ez only hands it the token, as execution does.
  const seen = JSON.parse(await readFile(observed, 'utf8'))
  assert.deepEqual(seen.args, ['--print', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--no-session-persistence'])
  assert.equal(seen.config, home); assert.equal(seen.token, 'sk-ant-oat01-named_profile_token_value')

  await install({ subtype: 'success', response: { rate_limits_available: false } })
  assert.deepEqual(await readClaudeLimits(home, 'work'), [])
  await install({ subtype: 'error', error: 'Not logged in' })
  await assert.rejects(readClaudeLimits(home, 'work'), /usage unavailable/)
  process.env.PATH = path.join(root, 'empty')
  await assert.rejects(readClaudeLimits(home, 'work'), /Claude unavailable/)
})

test('the report lists each login with percent left, resets and blocks, and never leaks provider errors', async t => {
  const root = await temp(t, 'report'), now = Date.UTC(2026, 10, 1, 12, 0)
  await mkdir(path.join(root, 'cli', 'profiles', 'work', 'codex'), { recursive: true })
  await mkdir(path.join(root, 'cli', 'profiles', 'work', 'claude'), { recursive: true })
  const readers = {
    codex: async (home: string) => home.endsWith(path.join('work', 'codex')) ? [] : [
      { label: '5h', usedPercent: 28, resetsAt: now / 1000 + 130 * 60 },
      { label: '7d', usedPercent: 100, resetsAt: now / 1000 + 3 * 86400 + 4 * 3600 }],
    claude: async (_home: string, authProfile?: string) => {
      if (authProfile) throw new Error('upstream said sk-ant-oat01-LEAK')
      return [{ label: '5h', usedPercent: 15, resetsAt: now / 1000 + 3 * 3600 }]
    },
  }
  const report = await usageReport(root, {
    'claude@work': { resetAt: new Date(now + 3600_000).toISOString() },
    'codex@work': { manualRetry: true },
  }, { readers, statuses: async () => [status('codex'), status('claude'), status('codex', 'work'), status('claude', 'work')], now })
  // Telegram HTML, worst first: blocked or under 20% left, then unavailable, low, ok.
  assert.equal(report, [
    '<b>Usage</b> · % left · time to reset',
    '',
    '<b>🔴 codex</b>',
    '5h · 72% · in 2h 10m',
    '7d · 0% · in 3d 4h',
    '',
    '<b>🔴 codex@work</b>',
    'Blocked · awaiting /retry_quota · Quota unavailable',
    '',
    '<b>🔴 claude@work</b>',
    'Blocked for 1h 0m · Quota unavailable',
    '',
    '<b>🟢 claude</b>',
    '5h · 85% · in 3h 0m',
  ].join('\n'))
  assert.equal(await usageReport(path.join(root, 'none'), {}, { readers, statuses: async () => [], now }), 'No Codex or Claude login is configured.')

  // Many profiles stay under Telegram's reply limit; whole sections drop, so no tag is cut open.
  const profiles = Array.from({ length: 120 }, (_, index) => `p${index}`)
  const many = async () => [status('codex'), ...profiles.map(name => status('codex', name))]
  const long = await usageReport(root, {}, { readers: { ...readers, codex: async () => [{ label: '5h', usedPercent: 1, resetsAt: now / 1000 + 60 }, { label: '7d', usedPercent: 2, resetsAt: now / 1000 + 600 }] }, statuses: many, now })
  assert.ok(long.length <= 4096 && long.endsWith('\n\n…'), String(long.length))
  assert.equal(long.split('<b>').length, long.split('</b>').length)
  assert.doesNotMatch(long, /<pre>|need attention|logged out|unavailable| ok/)

  // Mixed levels sort by status: under 20% left, unavailable, under 50%, then ok.
  const level = (used: number) => async () => [{ label: '5h', usedPercent: used, resetsAt: now / 1000 + 60 }]
  const mixed = await usageReport(root, {}, { readers: { ...readers, codex: async (home: string) =>
    home.includes('p0') ? level(55)() : home.includes('p1') ? level(90)() : home.includes('p2') ? [] : level(10)() }, statuses: many, now })
  const order = [...mixed.matchAll(/<b>(.) /gu)].map(match => match[1]).join('')
  assert.equal(order, [...order].sort((a, b) => '🔴🟠⚪🟡🟢'.indexOf(a) - '🔴🟠⚪🟡🟢'.indexOf(b)).join(''))
  assert.match(mixed, /^<b>🔴 codex@p1<\/b>$/m)
})

test('Claude usage shows only saved emails in private reports, including unavailable profiles', async t => {
  const root = await temp(t, 'identities')
  const defaultHome = path.join(root, 'cli', 'claude')
  const save = async (home: string, emailAddress: string) => {
    await mkdir(home, { recursive: true })
    await writeFile(path.join(home, '.claude.json'), JSON.stringify({
      oauthAccount: { emailAddress, accountUuid: 'private-account-id' },
      unrelated: 'private-value',
    }))
  }
  await save(defaultHome, 'primary@example.com')
  const profileHome = (name: string) => path.join(root, 'cli', 'profiles', name, 'claude')
  await save(profileHome('expired'), 'relogin+work@example.com')
  await save(profileHome('token'), 'old@example.com')
  await writeFile(path.join(profileHome('token'), 'oauth-token'), 'private-token')
  await save(profileHome('invalid'), 'invalid@example.com\nInjected line')
  await save(profileHome('amp'), 'amp&ersand@example.com')
  const deps = {
    statuses: async () => [status('claude'), status('claude', 'expired'), status('claude', 'token', { credentialFiles: ['oauth-token'] }),
      status('claude', 'invalid'), status('claude', 'amp')],
    readers: {
      codex: async () => [],
      claude: async (_home: string, profile?: string) => {
        if (profile === 'expired') throw new Error('private-error')
        return []
      },
    },
  }

  const report = await usageReport(root, {}, { ...deps, showAccountEmails: true })
  assert.match(report, /^<b>⚪ primary@example\.com<\/b> · <code>claude<\/code>\nQuota unavailable$/m)
  assert.match(report, /^<b>⚪ relogin\+work@example\.com<\/b> · <code>claude@expired<\/code>\nQuota unavailable$/m)
  assert.match(report, /^<b>⚪ amp&amp;ersand@example\.com<\/b> · <code>claude@amp<\/code>$/m)
  assert.match(report, /^<b>⚪ old@example\.com<\/b> · <code>token<\/code> · <i>browser<\/i>\nQuota unavailable$/m)
  assert.match(report, /^<b>⚪ claude@invalid<\/b>$/m)
  assert.doesNotMatch(report, /invalid@example|Injected|private-/)
  const group = await usageReport(root, {}, deps)
  assert.match(group, /^<b>⚪ claude@expired<\/b>\nQuota unavailable$/m)
  assert.doesNotMatch(group, /@example\.com/)
  assert.match(group, /^<b>⚪ claude@token<\/b>$/m)
})

test('Codex usage shows the app-server account email only in private reports, never for API-key logins', { skip: process.platform === 'win32' }, async t => {
  const root = await temp(t, 'codex-email'), bin = path.join(root, 'bin')
  const prior = process.env.PATH
  t.after(() => { process.env.PATH = prior })
  await mkdir(bin)
  process.env.PATH = bin + path.delimiter + prior
  // The fake answers `account/read` from the bound home's account.json, as the native client does.
  await writeFile(path.join(bin, 'codex'), `#!${process.execPath}
const fs = require('fs'), path = require('path')
let buffer = ''
process.stdin.on('data', chunk => {
  buffer += chunk
  for (let at = buffer.indexOf('\\n'); at >= 0; at = buffer.indexOf('\\n')) {
    const message = JSON.parse(buffer.slice(0, at)); buffer = buffer.slice(at + 1)
    if (message.method === 'initialize') console.log(JSON.stringify({ id: message.id, result: {} }))
    if (message.method === 'account/read') {
      if (message.params.refreshToken !== false) process.exit(3)
      console.log(JSON.stringify({ id: message.id, result: { account: JSON.parse(fs.readFileSync(path.join(process.env.CODEX_HOME, 'account.json'), 'utf8')) } }))
    }
    if (message.method === 'account/rateLimits/read') console.log(JSON.stringify({ id: message.id, error: { message: 'private-error' } }))
  }
})`, { mode: 0o700 })
  const save = async (home: string, account: object) => {
    await mkdir(home, { recursive: true })
    await writeFile(path.join(home, 'account.json'), JSON.stringify(account))
  }
  const profileHome = (name: string) => path.join(root, 'cli', 'profiles', name, 'codex')
  await save(path.join(root, 'cli', 'codex'), { type: 'chatgpt', email: 'primary@example.com', planType: 'pro' })
  await save(profileHome('work'), { type: 'chatgpt', email: 'work+codex@example.com' })
  await save(profileHome('key'), { type: 'apiKey', email: 'key@example.com' })
  await save(profileHome('invalid'), { type: 'chatgpt', email: 'invalid@example.com\nInjected line' })
  assert.equal(await readCodexEmail(path.join(root, 'cli', 'codex')), 'primary@example.com')
  assert.equal(await readCodexEmail(path.join(root, 'missing')), undefined)

  const deps = { statuses: async () => [status('codex'), status('codex', 'work'), status('codex', 'key'), status('codex', 'invalid')] }
  const report = await usageReport(root, {}, { ...deps, showAccountEmails: true })
  assert.match(report, /^<b>⚪ primary@example\.com<\/b> · <code>codex<\/code>\nQuota unavailable/m)
  assert.match(report, /^<b>⚪ work\+codex@example\.com<\/b> · <code>codex@work<\/code>$/m)
  assert.match(report, /^<b>⚪ codex@key<\/b>$/m)
  assert.match(report, /^<b>⚪ codex@invalid<\/b>$/m)
  assert.doesNotMatch(report, /key@example|invalid@example|Injected|private-error|pro\b/)
  const group = await usageReport(root, {}, deps)
  assert.doesNotMatch(group, /@example\.com/)
})

test('the report keeps named login states and omits an unconfigured default', async t => {
  const root = await temp(t, 'states'), now = Date.UTC(2026, 10, 7, 12, 0)
  const claude = async (_home: string, profile?: string) => profile === 'token'
    ? [{ label: '5h', usedPercent: 100, resetsAt: now / 1000 + 170 * 60 }, { label: '7d all', usedPercent: 100, resetsAt: now / 1000 + 51 * 3600 }]
    : (() => { throw new Error('a logged-out login is never asked for limits') })()
  const report = await usageReport(root, { 'claude@token': { resetAt: new Date(now + 3 * 3600_000).toISOString() } }, {
    readers: { codex: async () => [], claude }, now,
    statuses: async () => [
      status('codex', null, { credentialFiles: [] }),
      status('claude', null, { loggedIn: false }),
      status('claude', 'token', { credentialFiles: ['oauth-token', '.credentials.json'] }),
    ] })
  assert.equal(report, [
    '<b>Usage</b> · % left · time to reset',
    '',
    '<b>🔴 claude@token</b> · <i>browser</i>',
    'Blocked for 3h 0m',
    '5h · 0% · in 2h 50m',
    '7d · 0% · in 2d 3h',
    '',
    '<b>🟠 claude</b>',
    'Logged out',
  ].join('\n'))
})

test('Claude limits use the home\'s own login when it has one, so a setup token does not hide them', { skip: process.platform === 'win32' }, async t => {
  const root = await temp(t, 'token-limits'), bin = path.join(root, 'bin'), home = path.join(root, 'home'), observed = path.join(root, 'observed.json')
  const prior = process.env.PATH
  t.after(() => { process.env.PATH = prior })
  await mkdir(bin); await mkdir(home)
  process.env.PATH = bin + path.delimiter + prior
  await writeFile(path.join(home, 'oauth-token'), 'sk-ant-oat01-named_profile_token_value')
  await writeFile(path.join(bin, 'claude'), fakeClaude(observed, { subtype: 'success', response: usageReply }), { mode: 0o700 })
  await readClaudeLimits(home, 'work')
  assert.equal(JSON.parse(await readFile(observed, 'utf8')).token, 'sk-ant-oat01-named_profile_token_value')
  await writeFile(path.join(home, '.credentials.json'), '{}')
  await readClaudeLimits(home, 'work')
  assert.equal(JSON.parse(await readFile(observed, 'utf8')).token, undefined)
})

test('usage shows host-only sign-ins as available accounts with unreadable quota', async t => {
  const root = await temp(t, 'host-logins')
  const previous = process.env.EZ_EXECUTOR_TRANSPORT
  process.env.EZ_EXECUTOR_TRANSPORT = 'host'
  t.after(() => {
    if (previous === undefined) delete process.env.EZ_EXECUTOR_TRANSPORT
    else process.env.EZ_EXECUTOR_TRANSPORT = previous
  })
  const host = path.join(root, 'host-executor')
  await mkdir(host)
  await writeFile(path.join(host, 'heartbeat.json'), JSON.stringify({ nativeLogins:['codex','claude@work'] }))
  const unreadable = async () => { assert.fail('the relay must not try to read host-only quotas') }
  const report = await usageReport(root, {}, {
    statuses: async () => [status('codex', null, { credentialFiles:[], loggedIn:false }),
      status('claude', 'work', { credentialFiles:[], loggedIn:false })],
    readers:{ codex:unreadable, claude:unreadable, codexEmail:unreadable }, showAccountEmails:true,
  })
  assert.match(report, /⚪ codex<\/b>\nSigned in on host · quota unavailable/)
  assert.match(report, /⚪ claude@work<\/b>\nSigned in on host · quota unavailable/)
  assert.doesNotMatch(report, /Hidden|Logged out/)
})
