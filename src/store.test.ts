import { assert, test } from 'orca/testing'
import { readArray, writeArray, type StorageLike } from './store'

function memoryStorage(): { storage: StorageLike; data: Map<string, unknown> } {
  const data = new Map<string, unknown>()
  const storage: StorageLike = {
    async get(key) {
      return data.has(key) ? data.get(key) : null
    },
    async set(key, value) {
      data.set(key, value)
    },
    async delete(key) {
      data.delete(key)
    },
    async keys() {
      return [...data.keys()]
    }
  }
  return { storage, data }
}

test('writeArray splits large lists into parts and removes old generations', async () => {
  const { storage, data } = memoryStorage()
  const items = Array.from({ length: 120 }, (_, i) => ({ id: `item-${i}`, text: 'x'.repeat(4000) }))
  await writeArray(storage, 'tasks', items)

  const index = (await storage.get('tasks')) as { chunked: number; parts: number; gen: string }
  assert.equal(index.chunked, 1)
  assert.ok(index.parts > 1, 'expected more than one part')
  const read = await readArray<{ id: string }>(storage, 'tasks')
  assert.equal(read.length, items.length)
  assert.equal(read[0].id, 'item-0')
  assert.equal(read[119].id, 'item-119')

  // Rewriting creates a new generation and removes the old parts.
  await writeArray(storage, 'tasks', items.slice(0, 3))
  const keys = [...data.keys()]
  const partKeys = keys.filter((k) => k.startsWith('tasks.'))
  assert.equal(partKeys.length, 1)
  const reread = await readArray<{ id: string }>(storage, 'tasks')
  assert.equal(reread.length, 3)
})

test('writeArray refuses an item larger than one part', async () => {
  const { storage } = memoryStorage()
  let failed = false
  try {
    await writeArray(storage, 'tasks', [{ id: 'huge', text: 'x'.repeat(200_000) }])
  } catch (error) {
    failed = true
    assert.match(String(error), /bytes/)
  }
  assert.equal(failed, true)
})

test('readArray accepts a legacy plain array and missing keys', async () => {
  const { storage } = memoryStorage()
  assert.deepEqual(await readArray(storage, 'missing'), [])
  await storage.set('tasks', [{ id: 'a' }])
  assert.deepEqual(await readArray(storage, 'tasks'), [{ id: 'a' }])
})
