import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = await mkdtemp(join(tmpdir(), 'workspace-pilot-'))
const repo = join(root, 'delivery')
await mkdir(repo)
await mkdir(join(root, 'data'))

const graph = {
  id: 'submission',
  title: 'Delivery request',
  nodes: [
    { id: 'client', label: 'Client' },
    { id: 'api', label: 'API' },
    { id: 'queue', label: 'Queue', kind: 'queue' },
    { id: 'worker', label: 'Worker' },
  ],
  edges: [
    { id: 'request', from: 'client', to: 'api', label: 'Submit' },
    { id: 'enqueue', from: 'api', to: 'queue', label: 'Enqueue' },
    { id: 'process', from: 'queue', to: 'worker', label: 'Deliver' },
    { id: 'response', from: 'api', to: 'client', label: 'Done', style: 'dashed' },
  ],
  layout: { main_path: ['request', 'enqueue', 'process'], return_edges: ['response'] },
}

await writeFile(join(repo, 'submit.mjs'), `export async function submit(queue, job) {
  const receipt = await queue.enqueue(job)
  return { status: 202, jobId: receipt.id }
}
`)
await writeFile(join(repo, 'delivery.md'), [
  '# Delivery acknowledgments',
  '',
  '## Decision',
  '',
  'A successful response promises that the queue accepted the job. Delivery happens later.',
  '',
  '## Request flow',
  '',
  '```workspace-diagram',
  JSON.stringify(graph),
  '```',
  '',
].join('\n'))

// Start a local-only history even if the caller has Git overrides or custom hooks.
function git(...args) {
  execFileSync('git', ['-c', 'core.hooksPath=/dev/null', ...args], {
    cwd: repo,
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' },
  })
}
git('init', '--quiet', '--initial-branch=main', '--template=')
git('add', 'submit.mjs', 'delivery.md')
git('-c', 'user.name=Pilot', '-c', 'user.email=pilot@example.invalid',
  'commit', '--quiet', '-m', 'Seed delivery proposal and implementation')
console.log(root)
