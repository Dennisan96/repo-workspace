import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

test('each pair gets an isolated, clean repository with the pilot decision and return arrow', async t => {
  const base = await mkdtemp(join(tmpdir(), 'pilot-test-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const prepare = () => execFileSync(process.execPath, [fileURLToPath(new URL('./prepare.mjs', import.meta.url))], {
    env: { ...process.env, TMPDIR: base, GIT_DIR: join(base, 'unrelated') },
    encoding: 'utf8',
  }).trim()
  const root = prepare()
  assert.notEqual(root, prepare())
  assert.deepEqual(await readdir(join(root, 'data')), [])
  const repo = join(root, 'delivery')
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
  assert.equal(git('status', '--porcelain'), '')
  assert.equal(git('remote'), '')
  assert.equal(git('ls-tree', '--name-only', 'HEAD'), 'delivery.md\nsubmit.mjs')

  const source = await readFile(join(repo, 'delivery.md'), 'utf8')
  assert.match(source, /# Delivery acknowledgments/)
  assert.match(source, /queue accepted the job\. Delivery happens later\./)
  const graph = JSON.parse(source.split('```workspace-diagram\n')[1].split('\n```')[0])
  assert.deepEqual(graph.layout.return_edges, ['response'])
  assert.deepEqual(graph.edges.find(edge => edge.id === 'response'), {
    id: 'response', from: 'api', to: 'client', label: 'Done', style: 'dashed',
  })

  const { submit } = await import(pathToFileURL(join(repo, 'submit.mjs')))
  const job = { payload: 'sample' }
  const result = await submit({ async enqueue(value) {
    assert.equal(value, job)
    return { id: 'receipt' }
  } }, job)
  assert.deepEqual(result, { status: 202, jobId: 'receipt' })
  await assert.rejects(submit({ async enqueue() { throw Error('queue full') } }, job), /queue full/)
})
