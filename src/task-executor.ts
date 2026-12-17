import { executionDefaults } from './model-policy.js'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { readRun } from './delivery-socket.js'
import {ApplicationBindings} from './application-channel.js'
import { Tasks } from './tasks.js'
import { invokeTaskCapability } from './task-capability.js'
import { provisionedHome } from './auth-profile.js'
import { executorEnvironment, executorInvocation, terminateJob, type ExecutorOptions } from './executor.js'
import taskCodexPackage from '../docker/task-codex/package.json' with { type: 'json' }

// This adapter is deliberately version-pinned: a new native tool default needs
// a fresh tool-inventory audit before external correspondence can use it.
export const TASK_CODEX_VERSION = taskCodexPackage.dependencies['@openai/codex']
const packagedTaskCodex = '/opt/ez-task-codex/node_modules/.bin/codex'
export const taskCodexCommand = () => existsSync(packagedTaskCodex) ? packagedTaskCodex : 'codex'
export const taskDisabledFeatures = ['apps', 'browser_use', 'computer_use', 'in_app_browser', 'image_generation',
  'memories', 'goals', 'multi_agent', 'multi_agent_v2', 'hooks', 'shell_tool', 'unified_exec', 'code_mode', 'code_mode_host',
  'skill_search', 'skill_mcp_dependency_install', 'tool_suggest', 'workspace_dependencies', 'view_image']
// Model catalog defaults can override disabled feature flags (for example,
// code-only tools and v2 collaboration). Use the audited direct-tool surface.
export function taskModelCatalog(catalog: { models: Record<string, unknown>[] }) {
  if (!Array.isArray(catalog.models) || !catalog.models.length) throw new Error('No audited model catalog');
  return { models: catalog.models.map(model => ({ ...model, tool_mode: null,
    apply_patch_tool_type: null, experimental_supported_tools: [], multi_agent_version: null,
    supports_search_tool: false, use_responses_lite: false })) };
}
export function taskArguments(directory: string, broker: string[], prompt: string, toolNames = ['context', 'read_attachment', 'send', 'note', 'report', 'complete'], selection: {model?:string;effort?:string} = {}, brokerEnvironment: NodeJS.ProcessEnv = {}) {
  const preset = executionDefaults('codex', selection)
  const brokerEnv={HOME:homedir(),...Object.fromEntries(['EZ_PLUGIN_BROKER_SOCKET','EZ_DELIVERY_SOCKET'].flatMap(key=>brokerEnvironment[key] ? [[key,brokerEnvironment[key]]] : []))}
  return ['exec', ...(preset.model ? ['--model',preset.model] : []), ...(preset.effort ? ['-c',`model_reasoning_effort=${JSON.stringify(preset.effort)}`] : []), '--skip-git-repo-check', '--ignore-user-config', '--ignore-rules', '--ephemeral', '--strict-config', '--json', '-C', directory,
    ...taskDisabledFeatures.flatMap(feature => ['--disable', feature]), '--enable', 'skip_host_skill_discovery',
    '-c', `model_catalog_json=${JSON.stringify(join(directory, '..', 'models.json'))}`,
    '-c', 'web_search="disabled"', '-c', 'project_doc_max_bytes=0', '-c', 'approval_policy="never"',
    '-c', 'default_permissions="ez-task"',
    '-c', `permissions.ez-task.filesystem={":root"="deny",":minimal"="read",${JSON.stringify(directory)}="write"}`,
    '-c', 'permissions.ez-task.network.enabled=false',
    // The trusted broker needs the host's CLI configuration; the model keeps its isolated HOME.
    '-c', `mcp_servers.ez={command=${JSON.stringify(broker[0])},args=${JSON.stringify(broker.slice(1))},env={${Object.entries(brokerEnv).map(([key,value])=>`${key}=${JSON.stringify(value)}`).join(',')}},required=true,enabled_tools=${JSON.stringify(toolNames)}}`,
    ...toolNames.flatMap(name => ['-c', `mcp_servers.ez.tools.${name}.approval_mode="approve"`]),
    '-'] // Literal input travels on stdin, including slash commands and leading options.
}
export async function startTaskExecutor(options: ExecutorOptions) {
  const run = await readRun(options.controlDir, options.runId)
  if (!run || run.status !== 'running') throw new Error('No active task run')
  const task = await new Tasks(options.controlDir).authorize(run, false)
  const applications=(run.application || task.anyConversation) ? [] : (await new ApplicationBindings(options.controlDir).list()).filter(b=>b.taskLaunch && (b.taskLaunch.tasks==="all" || b.taskLaunch.tasks.includes(task.id))).map(b=>b.id)
  const capabilityNames = (task.capabilities ?? []).map(item => `capability_${item.id}`)
  const toolNames = [...(task.version === 5 ? ['context','send'] : task.anyConversation ? ['context','read_attachment','send'] : ['context','read_attachment','send','note','report','complete']),...capabilityNames,...(applications.length?["browser_link"]:[])]
  if ((capabilityNames.length || applications.length) && !options.toolsHome && !process.env.EZ_PLUGIN_BROKER_SOCKET) throw new Error('Channel capabilities require an installed tool registry')
  // A scoped grant's context source is fetched fresh before every run; failure fails the run.
  const appContext = task.contextCapability ? (await invokeTaskCapability(options.controlDir, options.runId, options.toolsHome, task.contextCapability, undefined)).output : undefined
  const environment = executorEnvironment()
  const command = taskCodexCommand()
  const versionInvocation = executorInvocation(command, ['--version'])
  const version = await promisify(execFile)(versionInvocation.command, versionInvocation.args, { env: environment })
  if (version.stdout.trim() !== `codex-cli ${TASK_CODEX_VERSION}`) throw new Error(`Restricted tasks require audited Codex ${TASK_CODEX_VERSION}`)
  const temporary = await mkdtemp(join(tmpdir(), 'ez-task-'))
  try {
    const directory = join(temporary, 'workspace'), home = join(temporary, 'home'), temp = join(temporary, 'tmp')
    await mkdir(directory, { mode: 0o700 }); await mkdir(home, { mode: 0o700 }); await mkdir(temp, { mode: 0o700 })
    const catalogInvocation = executorInvocation(command, ['debug', 'models', '--bundled'])
    const catalog = await promisify(execFile)(catalogInvocation.command, catalogInvocation.args, { env: environment, maxBuffer: 4 * 1024 * 1024 })
    await writeFile(join(temporary, 'models.json'), JSON.stringify(taskModelCatalog(JSON.parse(catalog.stdout))), { mode: 0o600 })
    const auth = process.env.EZ_ISOLATION === 'isolated' || options.authProfile !== undefined
      ? join(await provisionedHome(options.controlDir, 'codex', options.authProfile), 'auth.json')
      : join(homedir(), '.codex', 'auth.json')
    await symlink(auth, join(home, 'auth.json'))
    const broker = [process.execPath, '--import', fileURLToPath(new URL('../node_modules/tsx/dist/loader.mjs', import.meta.url)),
      fileURLToPath(new URL('./task-mcp.ts', import.meta.url)), options.controlDir, options.runId, options.toolsHome ?? '', JSON.stringify(task.capabilities ?? []),JSON.stringify(applications)]
    const prompt = JSON.stringify(task.version === 5
      ? {event: 'application_event', taskId: run.taskId, scope: run.application!.scope, ...(appContext === undefined ? {} : {context: appContext})}
      : {event: run.external ? 'correspondence_received' : 'task_activated', taskId: run.taskId})
    const invocation = executorInvocation(command, taskArguments(directory, broker, prompt, toolNames, options, Object.fromEntries(['EZ_PLUGIN_BROKER_SOCKET','EZ_DELIVERY_SOCKET'].flatMap(key=>environment[key] ? [[key,environment[key]]] : []))))
    const child = spawn(invocation.command, invocation.args, {
      cwd: directory, env: { ...environment, HOME: home, CODEX_HOME: home, TMPDIR: temp }, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32',
    })
    await new Promise<void>((resolve, reject) => { child.once('spawn', resolve); child.once('error', reject) })
    child.stdin.end(prompt); child.stdout.resume()
    const timeout = setTimeout(() => terminateJob(child), options.timeoutMs > 0 ? options.timeoutMs : 300000)
    child.once('close', () => clearTimeout(timeout))
    return { child, stdout: '', cleanup: async () => { clearTimeout(timeout); await rm(temporary, { recursive: true, force: true }) } }
  } catch (error) { await rm(temporary, { recursive: true, force: true }); throw error }
}
