import { inflateRawSync } from 'node:zlib'

/**
 * Minimal ZIP reader for skill bundles. Only the two storage methods every zip
 * writer emits are supported (0 = stored, 8 = deflate); anything else rejects
 * the upload instead of guessing. Paths are normalised so a bundle can never
 * write outside the directory the caller creates for it.
 */

const EOCD_SIGNATURE = 0x06054b50
const CENTRAL_SIGNATURE = 0x02014b50
const LOCAL_SIGNATURE = 0x04034b50

export class ZipError extends Error {}

function findEndOfCentralDirectory(buffer) {
  const start = Math.max(0, buffer.length - 65_557)
  for (let offset = buffer.length - 22; offset >= start; offset -= 1) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) return offset
  }
  throw new ZipError('not a zip archive (missing end-of-central-directory record)')
}

function safeEntryPath(rawName) {
  const name = rawName.replace(/\\/g, '/')
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
    throw new ZipError(`zip entry has an absolute path: ${rawName}`)
  }
  const parts = []
  for (const part of name.split('/')) {
    if (!part || part === '.') continue
    if (part === '..') throw new ZipError(`zip entry escapes the archive root: ${rawName}`)
    parts.push(part)
  }
  if (!parts.length) return ''
  return parts.join('/')
}

/**
 * @param {Buffer} buffer - complete zip archive bytes.
 * @param {{ maxEntries?: number, maxBytes?: number }} [limits]
 * @returns {Array<{ path: string, data: Buffer }>} non-directory entries.
 */
export function extractZip(buffer, { maxEntries = 500, maxBytes = 16 * 1024 * 1024 } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) throw new ZipError('zip archive is empty')
  const eocd = findEndOfCentralDirectory(buffer)
  const total = buffer.readUInt16LE(eocd + 10)
  const directoryOffset = buffer.readUInt32LE(eocd + 16)
  if (total > maxEntries) throw new ZipError(`zip archive has ${total} entries (limit ${maxEntries})`)
  if (directoryOffset <= 0 || directoryOffset >= buffer.length) throw new ZipError('zip central directory offset is invalid')

  const entries = []
  let offset = directoryOffset
  let totalBytes = 0
  for (let index = 0; index < total; index += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== CENTRAL_SIGNATURE) {
      throw new ZipError('zip central directory is corrupt')
    }
    const method = buffer.readUInt16LE(offset + 10)
    const compressedSize = buffer.readUInt32LE(offset + 20)
    const nameLength = buffer.readUInt16LE(offset + 28)
    const extraLength = buffer.readUInt16LE(offset + 30)
    const commentLength = buffer.readUInt16LE(offset + 32)
    const localOffset = buffer.readUInt32LE(offset + 42)
    const name = buffer.slice(offset + 46, offset + 46 + nameLength).toString('utf8')
    offset += 46 + nameLength + extraLength + commentLength

    const entryPath = safeEntryPath(name)
    if (!entryPath || entryPath.endsWith('/')) continue
    if (localOffset + 30 > buffer.length || buffer.readUInt32LE(localOffset) !== LOCAL_SIGNATURE) {
      throw new ZipError(`zip local header is corrupt for ${entryPath}`)
    }
    const localNameLength = buffer.readUInt16LE(localOffset + 26)
    const localExtraLength = buffer.readUInt16LE(localOffset + 28)
    const dataStart = localOffset + 30 + localNameLength + localExtraLength
    const dataEnd = dataStart + compressedSize
    if (dataEnd > buffer.length) throw new ZipError(`zip entry ${entryPath} is truncated`)
    const raw = buffer.slice(dataStart, dataEnd)
    let data
    if (method === 0) data = raw
    else if (method === 8) data = inflateRawSync(raw)
    else throw new ZipError(`zip entry ${entryPath} uses unsupported compression method ${method}`)
    totalBytes += data.length
    if (totalBytes > maxBytes) throw new ZipError(`zip archive expands past ${maxBytes} bytes`)
    entries.push({ path: entryPath, data })
  }
  if (!entries.length) throw new ZipError('zip archive contains no files')
  return entries
}
