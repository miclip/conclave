import { strict as assert } from 'node:assert'
import test from 'node:test'
import { sendOutcome } from './sendOutcome.ts'

test('#649 a send that was refused, one that resolved and one still going read differently', () => {
  assert.equal(sendOutcome({ error: 'the reason' }), 'send() rejected: the reason')
  assert.equal(sendOutcome({ error: undefined }), 'send() resolved')
  assert.equal(sendOutcome(undefined), 'send() had not settled')
})
