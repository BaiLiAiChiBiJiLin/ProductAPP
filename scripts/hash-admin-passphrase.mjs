#!/usr/bin/env node
/**
 * Generate a `pf_admin_v1` passphrase hash and ready-to-run MySQL SQL
 * for creating or updating a PrintFlow super-admin account.
 *
 * Usage:
 *   node scripts/hash-admin-passphrase.mjs <username> <passphrase>
 */
import crypto from 'node:crypto'

const ITERATIONS = 100_000
const KEY_LEN = 32
const SALT_LEN = 16

function hashAdminPassphrase(passphrase, salt = crypto.randomBytes(SALT_LEN), iterations = ITERATIONS) {
  if (!passphrase || typeof passphrase !== 'string') {
    throw new Error('口令不能为空')
  }
  const dk = crypto.pbkdf2Sync(Buffer.from(passphrase, 'utf8'), salt, iterations, KEY_LEN, 'sha256')
  const verifier = crypto.createHash('sha256').update(dk).digest('hex')
  return `pf_admin_v1$${iterations}$${salt.toString('hex')}$${verifier}`
}

function sqlQuote(value) {
  return `'${String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`
}

const [userName, passphrase] = process.argv.slice(2)
if (!userName || !passphrase) {
  console.error('用法：node scripts/hash-admin-passphrase.mjs <管理员用户名> <管理员口令>')
  console.error('示例：node scripts/hash-admin-passphrase.mjs 管理员 "MyStrongPass#2026"')
  process.exit(1)
}

const hash = hashAdminPassphrase(passphrase)
console.log('=== 1. 口令哈希（写入 user.admin_passphrase_hash）===')
console.log(hash)
console.log('')
console.log('=== 2. 在目标 MySQL 数据库（如 print_dev 或 print_flow）中执行 ===')
console.log(
  `INSERT INTO \`user\` (name, active, is_admin, admin_passphrase_hash)\n` +
  `VALUES (${sqlQuote(userName)}, TRUE, TRUE, ${sqlQuote(hash)})\n` +
  `ON DUPLICATE KEY UPDATE active = TRUE, is_admin = TRUE, admin_passphrase_hash = VALUES(admin_passphrase_hash);`
)
console.log('')
console.log('提示：执行后请清空终端历史，不要把明文口令提交到 Git 或写进共享 config.toml。')
