import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {get, put, BlobPreconditionFailedError} from '@vercel/blob'
import {sqliteStore} from './sqlite-store.mjs'

const sqliteHeader = Buffer.from('SQLite format 3\0')
// Up to 4 MiB of PDF bytes plus the ledger, document text and SQLite pages.
const maxBytes = 8 * 1024 * 1024
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const failure = (status, code) => Object.assign(new Error(code), {status})
const unavailable = () => failure(503, 'bank_storage_unavailable')

async function fetchSnapshot(blobs, path) {
  try {
    const blob = await blobs.get(path, {access:'private', useCache:false, abortSignal:AbortSignal.timeout(8000)})
    if (!blob) return null
    if (blob.statusCode !== 200 || !blob.blob.etag || blob.blob.etag === '*' || blob.blob.size > maxBytes) throw unavailable()
    const chunks = []
    let size = 0
    for await (const chunk of blob.stream) {
      size += chunk.length
      if (size > maxBytes) throw unavailable()
      chunks.push(chunk)
    }
    const bytes = Buffer.concat(chunks)
    if (!bytes.subarray(0, sqliteHeader.length).equals(sqliteHeader)) throw unavailable()
    return {bytes, etag:blob.blob.etag}
  } catch {
    throw unavailable()
  }
}

async function transaction(bytes, run) {
  const directory = await mkdtemp(join(tmpdir(), 'synthetic-bank-'))
  try {
    const filename = join(directory, 'session.sqlite')
    if (bytes) await writeFile(filename, bytes, {flag:'wx', mode:0o600})
    const store = sqliteStore(filename, {snapshot:true})
    let outcome, changed
    try {
      const before = store.changes()
      outcome = run(store)
      changed = store.changes() !== before
    } finally {
      store.close()
    }
    const updated = changed ? await readFile(filename) : null
    if (updated && updated.length > maxBytes) throw failure(409, 'session_storage_limit')
    return {outcome, updated}
  } finally {
    await rm(directory, {force:true, recursive:true})
  }
}

async function publish(blobs, path, bytes, etag) {
  try {
    await blobs.put(path, bytes, {
      access:'private', contentType:'application/vnd.sqlite3', addRandomSuffix:false,
      ttlDays:1, allowOverwrite:etag !== null, ...(etag === null ? {} : {ifMatch:etag}),
      abortSignal:AbortSignal.timeout(8000),
    })
    return true
  } catch (error) {
    if (error instanceof BlobPreconditionFailedError) return false
    throw unavailable()
  }
}

/** Each URI names one SQLite database. Only digests of the two bearer credentials are stored. */
export function blobSqliteStore(blobs = {get, put}) {
  const pathname = id => 'synthetic-bank/v1/' + id + '.sqlite'
  return {
    sessionRouted:true,
    async create(id, token, proposal, now, state) {
      const {updated} = await transaction(null, db => db.create(id, token, proposal, now, state))
      if (!await publish(blobs, pathname(id), updated, null)) throw failure(409, 'session_conflict')
    },
    async access(token, now, write, apply, id) {
      if (!uuid.test(id)) return apply(undefined)
      const path = pathname(id)
      // apply only changes the local SQLite transaction and returns a value. No action escapes
      // until the exact snapshot read by this attempt is replaced successfully.
      for (let attempt = 0; attempt < 4; attempt++) {
        const previous = await fetchSnapshot(blobs, path)
        if (!previous) return apply(undefined)
        const {outcome, updated} = await transaction(previous.bytes, db => db.access(token, now, write, apply))
        if (!updated || await publish(blobs, path, updated, previous.etag)) return outcome
      }
      throw failure(409, 'session_conflict')
    },
  }
}
