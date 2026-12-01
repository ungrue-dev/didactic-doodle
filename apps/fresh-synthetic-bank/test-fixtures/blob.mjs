import {BlobPreconditionFailedError} from '@vercel/blob'
import assert from 'node:assert/strict'

export function fakeBlob() {
  const objects = new Map()
  let generation = 0
  return {
    objects,
    conflicts:0,
    async get(path, options) {
      assert.equal(options.useCache, false)
      assert.equal(options.access, 'private')
      const row = objects.get(path)
      if (!row) return null
      return {statusCode:200, blob:{etag:row.etag,size:row.bytes.length},stream:new Blob([row.bytes]).stream()}
    },
    async put(path, bytes, options) {
      assert.equal(options.access,'private')
      assert.equal(options.addRandomSuffix,false)
      assert.equal(bytes.subarray(0,16).toString(),'SQLite format 3\0')
      const etag = objects.get(path)?.etag
      if (etag !== options.ifMatch || Boolean(etag) !== options.allowOverwrite) {
        this.conflicts++
        throw new BlobPreconditionFailedError()
      }
      objects.set(path,{etag:String(++generation),bytes:Buffer.from(bytes)})
    },
  }
}
