// Where a run's files go (core/workspaceLayout.ts). Run: yarn test:unit
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { uploadRoot, workspaceLayout } from '../../src/core/workspaceLayout'

test('a zip of one folder: INPUT_DIR is that folder, past macOS extras and the upload\'s README', () => {
  assert.equal(uploadRoot(['README.md', 'four-choice-samples/', 'four-choice-samples/a.xlsx', 'four-choice-samples/b.xlsx',
    '__MACOSX/four-choice-samples/._a.xlsx', 'four-choice-samples/.DS_Store']), 'four-choice-samples')
  assert.equal(uploadRoot(['README.md', 'cohort/2026/a.xlsx', 'cohort/2026/b.xlsx']), 'cohort/2026', 'nested alone: followed down')
})

test('files at the top, or in more than one folder: INPUT_DIR stays inputs/', () => {
  assert.equal(uploadRoot(['README.md', 'a.xlsx']), '')
  assert.equal(uploadRoot(['README.md', 'a.xlsx', 'more/b.xlsx']), '')
  assert.equal(uploadRoot(['README.md', 'lab1/a.xlsx', 'lab2/b.xlsx']), '')
  assert.equal(uploadRoot(['cohort/a.xlsx', 'cohort/x/b.xlsx']), 'cohort')
  assert.equal(uploadRoot(['README.md']), '')
})

test('one folder per protocol, one per run inside it, named by the UTC time without colons', () => {
  const layout = workspaceLayout('four-choice-reversal', new Date('2026-10-05T10:54:43.123Z'))
  assert.deepEqual(layout, {
    run: 'four-choice-reversal/run-four-choice-reversal-2026-10-05T10-54-43Z',
    inputs: 'four-choice-reversal/run-four-choice-reversal-2026-10-05T10-54-43Z/inputs',
    outputs: 'four-choice-reversal/run-four-choice-reversal-2026-10-05T10-54-43Z/outputs',
    notebooks: 'four-choice-reversal/run-four-choice-reversal-2026-10-05T10-54-43Z/notebooks',
    failedNotebooks: 'four-choice-reversal/run-four-choice-reversal-2026-10-05T10-54-43Z/notebooks.failed',
    log: 'four-choice-reversal/run-four-choice-reversal-2026-10-05T10-54-43Z/run.log',
  })
})
