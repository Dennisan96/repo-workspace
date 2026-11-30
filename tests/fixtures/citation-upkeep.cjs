#!/usr/bin/env node
const assert = require('node:assert/strict')
const {appendFileSync} = require('node:fs')
const {createInterface} = require('node:readline')

const threadId = '12f03873-d094-46a6-9357-c02a7ee7a0b1'
const send = message => console.log(JSON.stringify(message))

createInterface({input: process.stdin}).on('line', line => {
  const {id, method, params} = JSON.parse(line)
  if (method === 'initialize') send({id, result: {}})
  if (method === 'config/read') send({id, result: {config: {mcp_servers: {}}}})
  if (method === 'thread/start') {
    assert.equal(params.ephemeral, true)
    assert.equal(params.sandbox, 'read-only')
    send({id, result: {thread: {id: threadId}, sandbox: {type: 'readOnly'}}})
  }
  if (method !== 'turn/start') return

  const prompt = params.input[0].text
  const {citation, paragraph, code} = JSON.parse(prompt.slice(prompt.indexOf('\nInput: ') + 8))
  const claim = paragraph.split(' [')[0]
  appendFileSync(process.env.CITATION_FIXTURE_TURNS, claim + '\n')
  const window = code.find(window => window.path === citation.path && window.startLine === 1)
  const [implementation, caller] = window.text.split('\n')
  const quote = (line, text) => ({path: citation.path, startLine: line, endLine: line, text})
  let finding = {
    status: 'supported',
    evidence: quote(1, implementation),
    corroboration: quote(2, caller),
    reason: 'The implementation and caller retain the stated default.',
  }
  if (citation.path === 'beta.js') {
    finding = {...finding, status: 'correction', before: claim,
      after: 'Beta defaults to three', reason: 'The caller now uses three.'}
  }
  if (citation.path === 'gamma.js') {
    finding = {status: 'unresolved', reason: 'Cannot verify ' + claim + '.'}
  }
  if (citation.path === 'delta.js') finding.evidence.text = 'invented source'
  send({id, result: {turn: {id: 'turn'}}})
  send({method: 'item/agentMessage/delta', params: {
    threadId, itemId: 'answer', delta: JSON.stringify(finding),
  }})
  send({method: 'turn/completed', params: {threadId, turn: {id: 'turn', status: 'completed'}}})
})
