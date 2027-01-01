const assert = require('node:assert/strict')
const { test } = require('node:test')
const fs = require('node:fs')
const path = require('node:path')
const Module = require('node:module')
const ts = require('typescript')

function load(file, dependencies = {}) {
  const filename = path.resolve(file)
  const loaded = new Module(filename, module)
  loaded.paths = Module._nodeModulePaths(path.dirname(filename))
  const original = loaded.require.bind(loaded)
  loaded.require = (name) => dependencies[name] ?? original(name)
  loaded._compile(
    ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText,
    filename,
  )
  return loaded.exports
}
const edits = load('src/common/admin-tag-edits.ts')
const previous = { tagnumber: 20, foundPlayer: 'aLEX' }
const tag = { tagnumber: 21, mysteryPlayer: 'Alex', foundPlayer: 'Sam', hint: 'Bridge' }
const next = { tagnumber: 22, mysteryPlayer: 'SAM' }

test('matching adjacent credits follow name corrections in either direction', () => {
  assert.deepEqual(
    edits.planAdminTagEdits(tag, previous, next, {
      mysteryPlayer: 'Alex R',
      foundPlayer: 'Sam T',
      hint: 'River',
    }),
    [
      { tagnumber: 20, changes: { foundPlayer: 'Alex R' } },
      { tagnumber: 22, changes: { mysteryPlayer: 'Sam T' } },
      { tagnumber: 21, changes: { mysteryPlayer: 'Alex R', foundPlayer: 'Sam T', hint: 'River' } },
    ],
  )
})
test('different or missing adjacent credits are left alone', () => {
  assert.deepEqual(
    edits.planAdminTagEdits(tag, { ...previous, foundPlayer: 'Other' }, undefined, {
      mysteryPlayer: 'Alex R',
      foundPlayer: 'Sam',
    }),
    [{ tagnumber: 21, changes: { mysteryPlayer: 'Alex R' } }],
  )
  assert.deepEqual(edits.planAdminTagEdits(tag, previous, next, { hint: 'Bridge' }), [])
})

function harness({ admin = true, failure = 0, onWrite } = {}) {
  const calls = []
  const selected = { ...tag }
  const locks = new Set()
  const store = {
    async set(key, value, { onlyIfNew }) {
      assert.equal(onlyIfNew, true)
      if (locks.has(key)) return { modified: false }
      locks.add(key)
      return { modified: true }
    },
    async delete(key) { locks.delete(key) },
  }
  class Client {
    async game() {
      return { name: 'Milwaukee', awsRegion: 'sfo3' }
    }
    config() {}
    async getTag() {
      return { success: true, data: { tagnumber: 22 } }
    }
    async getTags() {
      return { success: true, data: [previous, selected, next] }
    }
    async updateTag(payload, options) {
      calls.push({ payload, options })
      await onWrite?.()
      if (calls.length !== failure && payload.tagnumber === selected.tagnumber)
        Object.assign(selected, payload)
      return { success: calls.length !== failure, error: 'storage failure' }
    }
  }
  const handler = load('functions/admin-tag-edit.mts', {
    biketag: { BikeTagClient: Client },
    './common/round-publication': load('functions/common/round-publication.ts', {
      '@netlify/blobs': { getStore: () => store },
      './constants': { HttpStatusCode: { Conflict: 409 } },
    }),
    './common': {
      acceptCorsHeaders: () => ({}),
      getProfileAuthorization: async () => ({ admin }),
      requireGlobalAdmin: (profile) => profile.admin,
      getBikeTagClientOpts: () => ({ game: 'milwaukee' }),
      getGameStorageSlug: () => 'milwaukee',
      getImageSource: () => 'aws',
    },
    '../src/common/admin-tag-edits': edits,
  }).default
  const snapshot = {
    tag: edits.tagEditFingerprint(tag),
    previous: edits.tagEditFingerprint(previous),
    next: edits.tagEditFingerprint(next),
  }
  const request = (body) =>
    handler(
      new Request('https://milwaukee.biketag.org/api/admin-tag-edit', {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    )
  return { calls, request, snapshot, selected }
}
test('only global admins can load or save', async () => {
  const flow = harness({ admin: false })
  assert.equal((await flow.request({ action: 'load', tagnumber: 21 })).status, 403)
  assert.equal((await flow.request({ action: 'save', tagnumber: 21 })).status, 403)
  assert.equal(flow.calls.length, 0)
})
test('saves via SDK metadataOnly updates and rejects stale or unknown fields', async () => {
  const flow = harness()
  const body = {
    action: 'save',
    tagnumber: 21,
    changes: { mysteryPlayer: 'Alex R' },
    snapshot: flow.snapshot,
  }
  assert.equal((await flow.request({ ...body, snapshot: {} })).status, 409)
  assert.equal((await flow.request({ ...body, changes: { playerId: 'other' } })).status, 400)
  const response = await flow.request(body)
  assert.equal(response.status, 200)
  assert.deepEqual(
    flow.calls.map(({ payload }) => payload),
    [
      { game: 'milwaukee', tagnumber: 20, metadataOnly: true, foundPlayer: 'Alex R' },
      { game: 'milwaukee', tagnumber: 21, metadataOnly: true, mysteryPlayer: 'Alex R' },
    ],
  )
  assert.ok(
    flow.calls.every(({ options }) => options.source === 'aws' && options.folder === 'main'),
  )
})
test('overlapping saves cannot both write from the same snapshot', async () => {
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const flow = harness({
    onWrite: () => {
      started.resolve()
      return release.promise
    },
  })
  const body = { action: 'save', tagnumber: 21, changes: { hint: 'River' }, snapshot: flow.snapshot }
  const first = flow.request(body)
  await started.promise
  const second = await flow.request(body)
  release.resolve()
  assert.equal(second.status, 409)
  assert.equal((await first).status, 200)
  assert.equal((await flow.request(body)).status, 409)
  assert.equal(flow.calls.length, 1)
})

test('partial failures identify completed updates', async () => {
  const flow = harness({ failure: 2 })
  const response = await flow.request({
    action: 'save',
    tagnumber: 21,
    changes: { mysteryPlayer: 'Alex R', foundPlayer: 'Sam T' },
    snapshot: flow.snapshot,
  })
  assert.equal(response.status, 502)
  assert.deepEqual((await response.json()).completed, [20])
  assert.deepEqual(flow.calls.map(({ payload }) => payload.tagnumber), [20, 22])
  assert.deepEqual(flow.selected, tag)
})

test('player corrections trim only outer whitespace on both linked records', () => {
  assert.deepEqual(
    edits.planAdminTagEdits(
      { ...tag, mysteryPlayer: 'EC dubs' },
      { ...previous, foundPlayer: 'EC dubs ' },
      next,
      { mysteryPlayer: '  ECdubs \t', hint: ' keep spaces ' },
    ),
    [
      { tagnumber: 20, changes: { foundPlayer: 'ECdubs' } },
      { tagnumber: 21, changes: { mysteryPlayer: 'ECdubs', hint: ' keep spaces ' } },
    ],
  )
  assert.deepEqual(
    edits.planAdminTagEdits(tag, previous, next, { foundPlayer: '  Sam T  ' }),
    [
      { tagnumber: 22, changes: { mysteryPlayer: 'Sam T' } },
      { tagnumber: 21, changes: { foundPlayer: 'Sam T' } },
    ],
  )
})
