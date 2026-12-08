#!/usr/bin/env node
/**
 * run-pipeline.mjs — external driver for the openmirror pipeline.
 *
 * The workflow itself is the plugin's: this file only mounts `main`, hands it a
 * real exec port, and steps the loop to idle. Nothing here re-implements a
 * stage, so the same loop runs unchanged once the package installs into a
 * profile and the daemon schedules it.
 *
 *   node --import tsx examples/fde/openmirror-pipeline/run-pipeline.mjs \
 *     --task B2CBASE-123 --scheduled --real
 *
 * Flags:
 *   --task <id>     pipeline task id (Jira key in real mode). Required.
 *   --scheduled     unattended: submit the Draft MR (prefixes the loop input).
 *   --interactive   stop at the merge confirmation (default).
 *   --real          OPENMIRROR_PIPELINE_MODE=real (headless agh sessions).
 *   --fixture       OPENMIRROR_PIPELINE_MODE=fixture (deterministic, default).
 *   --yes           approve tool-policy `ask` decisions (no TTY otherwise).
 *   --json          print the run record as JSON instead of a summary.
 *   --timeout <ms>  per-exec timeout (default 1800000).
 *
 * Environment:
 *   OPENMIRROR_AGH_ENTRY  agh entry for headless sessions (a desktop install is
 *                         not on PATH: .../AgnesCode.app/Contents/Resources/agh/agnes.mjs)
 *   OPENMIRROR_WRITER_MODEL / OPENMIRROR_PIPELINE_CONFIG  passed through.
 */

import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { register } from 'node:module'
import { dirname, join, normalize, sep } from 'node:path'

// Stand-in for the Host's provided externals; must run before index.mjs loads.
register(new URL('./resolve-externals.mjs', import.meta.url))

const { loopKind, resolveToolCallPolicy } = await import('@agnes/extension-api')
const { readOnlyTool, writeTool } = await import('@agnes/plugin-runtime')
const { createSkillCandidateRegistry, createSkillCordisService } = await import(
  '@agnes/resource-control-runtime'
)
const { createPluginTestHost, driveLoop } = await import('@agnes/host/author-testkit')
const { Type } = await import('@sinclair/typebox')
const { main } = await import('./index.mjs')

// ---- arguments -------------------------------------------------------------

const flags = parseArgs(process.argv.slice(2))
if (flags.help || !flags.task) {
  process.stdout.write(
    `usage: run-pipeline.mjs --task <B2CBASE-...> [--scheduled|--interactive] [--real|--fixture] [--yes] [--json]\n`,
  )
  process.exit(flags.help ? 0 : 64)
}

function parseArgs(argv) {
  const out = { scheduled: false, yes: false, json: false, timeoutMs: 30 * 60_000 }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--task') out.task = argv[++i]
    else if (arg === '--scheduled') out.scheduled = true
    else if (arg === '--interactive') out.scheduled = false
    else if (arg === '--real') out.mode = 'real'
    else if (arg === '--fixture') out.mode = 'fixture'
    else if (arg === '--yes' || arg === '-y') out.yes = true
    else if (arg === '--json') out.json = true
    else if (arg === '--timeout') out.timeoutMs = Number(argv[++i])
    else if (arg === '--help' || arg === '-h') out.help = true
    else throw new Error(`unknown flag: ${arg}`)
  }
  return out
}

if (flags.mode) process.env.OPENMIRROR_PIPELINE_MODE = flags.mode

/** The turn the loop sees: no plan-mode section, so approve-plan is a no-op. */
const turnView = {
  turnId: 1,
  step: 0,
  cancelled: false,
  history: [],
  tools: [],
  model: { slot: 'primary', id: 'openmirror-pipeline-driver', capabilities: null },
  prompt: { sections: [], runtime: {} },
  budget: { maxSteps: null, stepsUsed: 0, creditsUsed: 0, perRequestCap: null, onExceed: 'deny' },
}

// ---- exec port -------------------------------------------------------------

/**
 * Policy-gated exec for the tools: argv-only (no shell strings), stdin closed
 * unless a caller passes a body. `agh -p` blocks forever on an open stdin pipe,
 * so the default stdio keeps it at 'ignore'.
 */
function createExec({ cwd, timeoutMs }) {
  return (argv, options = {}) =>
    new Promise((resolve) => {
      if (!Array.isArray(argv) || argv.length === 0) {
        resolve({ code: 127, stdout: '', stderr: 'empty exec argv' })
        return
      }
      const [file, ...args] = argv
      const stdin = options.stdin
      let child
      try {
        child = spawn(file, args, {
          cwd,
          env: { ...process.env, ...(options.env ?? {}) },
          stdio: [stdin === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
        })
      } catch (error) {
        resolve({ code: 127, stdout: '', stderr: `${file}: ${error.message}` })
        return
      }
      let stdout = ''
      let stderr = ''
      let settled = false
      let timer
      const done = (result) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(result)
      }
      timer = setTimeout(() => {
        child.kill('SIGKILL')
        done({ code: 124, stdout, stderr: `${stderr}\n[timeout after ${timeoutMs}ms]` })
      }, timeoutMs)
      child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk))
      child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk))
      // A missing binary is a receipt (code 127), not a crash: the sessions layer
      // turns it into `skipped/failed` and the gate fails closed on its own.
      child.on('error', (error) => done({ code: 127, stdout, stderr: `${file}: ${error.message}` }))
      child.on('close', (code, signal) => done({ code: code ?? (signal ? 1 : 0), stdout, stderr }))
      if (stdin !== undefined) {
        child.stdin.on('error', () => {})
        child.stdin.end(stdin)
      }
    })
}

// ---- Host mount ------------------------------------------------------------

const exec = createExec({ cwd: process.cwd(), timeoutMs: flags.timeoutMs })
const loops = new Map()
const policies = new Map([
  ['default', { id: 'default', decide: () => ({ effect: 'allow', reason: 'driver default' }) }],
])
const registry = (map) => ({
  resolve(id) {
    const provider = map.get(id)
    if (!provider) throw new Error(`Missing public provider: ${id}`)
    return provider
  },
  register(provider) {
    map.set(provider.id, provider)
    return async () => {
      map.delete(provider.id)
    }
  },
})

const host = await createPluginTestHost(main, {
  context: { cwd: process.cwd(), exec },
  services: {
    providers: {
      register(kind, provider) {
        return registry(kind === loopKind ? loops : policies).register(provider)
      },
      resolve(_kind, id) {
        return registry(policies).resolve(id)
      },
    },
    skills: createSkillCordisService(
      createSkillCandidateRegistry({ barrier: { quiesce: async (_id, publish) => publish({}) } }),
    ),
  },
})

// The loop's own official tool stand-ins (the Host normally provides these).
for (const definition of officialTools(process.cwd())) host.tools.set(definition.name, definition)

const factory = [...loops.values()][0]
const policy = [...policies.values()].find((entry) => entry.id !== 'default')

// ---- drive -----------------------------------------------------------------

const input = flags.scheduled
  ? `[openmirror-scheduled] Run the openmirror pipeline for task=${flags.task}`
  : `Run the openmirror pipeline for task=${flags.task} and stop before merging so I can approve`

const calls = []
// An unattended run holds the profile's tool grant; an interactive run asks.
const approved = flags.yes || flags.scheduled
const execute = async (call, signal) => {
  const definition = host.tools.get(call.name)
  if (!definition)
    return { content: [{ type: 'text', text: `Unregistered tool: ${call.name}` }], isError: true }
  const decision = policy
    ? await policy.decide({ policy: resolveToolCallPolicy(definition, call.args), call }, signal)
    : { effect: 'allow', reason: 'no policy registered' }
  calls.push({ name: call.name, effect: decision.effect })
  if (decision.effect === 'deny') return refused(`denied: ${decision.reason}`)
  if (decision.effect === 'ask' && !approved) return refused(`needs --yes: ${decision.reason}`)
  return host.invoke(call.name, call.args, signal)
}

const controller = new AbortController()
for (const signalName of ['SIGINT', 'SIGTERM']) {
  process.once(signalName, () => controller.abort())
}

let run
try {
  run = await driveLoop(factory, {
    until: 'idle',
    signal: controller.signal,
    inputs: [{ content: [{ type: 'text', text: input }] }],
    turnView,
    // The skeleton's only model call is the closing narration.
    replies: Array.from({ length: 3 }, () => [
      { type: 'text_delta', delta: 'Pipeline run complete.' },
      { type: 'done', reason: 'stop' },
    ]),
    tools: {
      execute,
      batch: (batch, signal) => Promise.all(batch.map((call) => execute(call, signal))),
    },
  })
} catch (error) {
  process.stderr.write(`pipeline failed: ${error?.message ?? error}\n`)
} finally {
  await host.dispose()
}

// Nothing to report when the loop itself threw (or the run was cancelled).
if (!run) process.exit(1)

const state = run.checkpoint.state
const data = state.data
const record = {
  task: data.task?.id ?? flags.task,
  mode: process.env.OPENMIRROR_PIPELINE_MODE ?? 'fixture',
  scheduled: flags.scheduled,
  finished: run.finished?.[0] ?? null,
  finishedDetail: run.finished ?? null,
  write: data.write
    ? {
        commitSha: data.write.commitSha,
        branch: data.write.branch,
        files: data.write.files,
        checks: data.write.checks,
      }
    : null,
  reviewA: data.reviewA ?? null,
  reviewB: data.reviewB ?? null,
  gate: data.gate ?? null,
  reworkRounds: data.reworkRounds ?? 0,
  submit: data.submit
    ? {
        submitted: data.submit.submitted,
        mrIid: data.submit.mrIid,
        webUrl: data.submit.webUrl,
        draft: data.submit.draft,
      }
    : null,
  waiting: state.waiting?.id ?? null,
  calls,
}

if (state.outputKey) {
  const directory = join(process.cwd(), 'openmirror-pipeline-output', state.outputKey)
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, 'run.json'), `${JSON.stringify(record, null, 2)}\n`)
}

if (flags.json) process.stdout.write(`${JSON.stringify(record, null, 2)}\n`)
else process.stdout.write(`${summary(record)}\n`)

// 0 = gate passed and the Draft MR is open; 2 = parked on the human approval;
// 1 = anything the gate refused or the loop could not finish.
process.exitCode = record.waiting
  ? 2
  : record.finished === 'completed' && record.gate?.decision === 'proceed'
    ? 0
    : 1

// ---- helpers ---------------------------------------------------------------

function refused(text) {
  return { content: [{ type: 'text', text }], isError: true }
}

function insideRoot(root, path) {
  const target = normalize(join(root, path))
  return target.startsWith(root + sep) ? target : null
}

/** read/write/present/ask_user_question: what the workflow's own stages call. */
function officialTools(root) {
  const files = new Map()
  return [
    {
      name: 'read',
      meta: readOnlyTool,
      parameters: Type.Object({ path: Type.String() }),
      async execute({ path }) {
        const target = insideRoot(root, path)
        if (!target) return { ...refused(`read outside the workspace: ${path}`) }
        try {
          const text = await readFile(target, 'utf8')
          files.set(path, text)
          return { content: [{ type: 'text', text }] }
        } catch {
          return { ...refused(`read failed: ENOENT ${path}`) }
        }
      },
    },
    {
      name: 'write',
      meta: writeTool,
      parameters: Type.Object({ path: Type.String(), content: Type.String() }),
      async execute({ path, content }) {
        const target = insideRoot(root, path)
        if (!target) return { ...refused(`write outside the workspace: ${path}`) }
        await mkdir(dirname(target), { recursive: true })
        await writeFile(target, content)
        files.set(path, content)
        return { content: [{ type: 'text', text: `created ${path}` }], details: { path } }
      },
    },
    {
      name: 'present',
      meta: readOnlyTool,
      parameters: Type.Object({
        files: Type.Array(
          Type.Object({ path: Type.String(), name: Type.String(), description: Type.String() }),
          { minItems: 1 },
        ),
      }),
      async execute({ files: requested }) {
        const deliverables = []
        for (const file of requested) {
          const target = insideRoot(root, file.path)
          if (!target) return { ...refused(`present outside the workspace: ${file.path}`) }
          const bytes = Buffer.from(files.get(file.path) ?? (await readFile(target)))
          deliverables.push({
            ...file,
            ref: {
              sha256: createHash('sha256').update(bytes).digest('hex'),
              size: bytes.length,
              mime: file.name.endsWith('.html') ? 'text/html' : 'text/markdown',
            },
          })
        }
        return {
          content: [{ type: 'text', text: `Presented ${deliverables.map((file) => file.name).join(', ')}` }],
          details: { deliverables },
        }
      },
    },
    {
      name: 'ask_user_question',
      meta: readOnlyTool,
      parameters: Type.Object({
        questions: Type.Array(
          Type.Object({ id: Type.String(), question: Type.String(), options: Type.Array(Type.String()) }),
        ),
      }),
      async execute() {
        return {
          content: [{ type: 'text', text: 'Waiting for your answer.' }],
          details: { surfaceId: 'openmirror-pipeline-driver', status: 'pending' },
        }
      },
    },
  ]
}

function summary(record) {
  const lines = [
    `task      ${record.task} (${record.mode}${record.scheduled ? ', scheduled' : ', interactive'})`,
    `write     ${record.write ? `${record.write.commitSha} on ${record.write.branch} (${record.write.files?.length ?? 0} files, checks: ${record.write.checks?.join(', ') || 'none'})` : 'none'}`,
    `review    a=${record.reviewA?.verdict ?? 'missing'}/${record.reviewA?.risk ?? '-'} b=${record.reviewB?.verdict ?? 'missing'}/${record.reviewB?.risk ?? '-'}`,
    `gate      ${record.gate?.decision ?? 'none'} — ${record.gate?.reason ?? 'no decision'}`,
    `rework    ${record.reworkRounds} round(s)`,
    `submit    ${record.submit?.submitted ? `Draft MR !${record.submit.mrIid} ${record.submit.webUrl ?? ''}` : 'not submitted'}`,
  ]
  if (record.finishedDetail?.[0] === 'error')
    lines.push(
      `failed    ${record.finishedDetail[1]?.code ?? 'error'}: ${record.finishedDetail[1]?.message ?? 'unknown'}`,
    )
  if (record.waiting) lines.push(`parked    awaiting approval (surface ${record.waiting})`)
  return lines.join('\n')
}
