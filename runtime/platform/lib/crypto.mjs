import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

const PREFIX = 'v1'

function deriveKey(material) {
  return createHash('sha256').update(String(material)).digest()
}

export class CredentialCipher {
  constructor({ dataDir, key }) {
    this.key = this.loadKey(dataDir, key)
  }

  loadKey(dataDir, key) {
    if (key) {
      const text = String(key)
      if (/^[0-9a-fA-F]{64}$/.test(text)) return Buffer.from(text, 'hex')
      return deriveKey(text)
    }
    const file = path.join(dataDir, 'secret.key')
    if (existsSync(file)) {
      const saved = readFileSync(file, 'utf8').trim()
      if (/^[0-9a-fA-F]{64}$/.test(saved)) return Buffer.from(saved, 'hex')
    }
    mkdirSync(dataDir, { recursive: true })
    const fresh = randomBytes(32)
    writeFileSync(file, fresh.toString('hex'), { mode: 0o600 })
    return fresh
  }

  encrypt(value) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', this.key, iv)
    const plaintext = Buffer.from(JSON.stringify(value), 'utf8')
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()])
    const tag = cipher.getAuthTag()
    return [PREFIX, iv.toString('base64'), tag.toString('base64'), ciphertext.toString('base64')].join(':')
  }

  decrypt(payload) {
    const parts = String(payload ?? '').split(':')
    if (parts.length !== 4 || parts[0] !== PREFIX) throw new Error('unsupported credential ciphertext')
    const iv = Buffer.from(parts[1], 'base64')
    const tag = Buffer.from(parts[2], 'base64')
    const ciphertext = Buffer.from(parts[3], 'base64')
    const decipher = createDecipheriv('aes-256-gcm', this.key, iv)
    decipher.setAuthTag(tag)
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
    return JSON.parse(plaintext)
  }
}
