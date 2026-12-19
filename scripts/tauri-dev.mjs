import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const projectRoot = fileURLToPath(new URL('../', import.meta.url))
const host = '127.0.0.1'
const port = 5173

async function createMainServer(strictPort) {
  const { createServer } = await import('vite')
  return createServer({ root: projectRoot, server: { host, port, strictPort } })
}

export async function withMainFrontend(args, launch) {
  const server = await createMainServer(false)
  try {
    await server.listen()
    const devUrl = server.resolvedUrls?.local[0]
    if (!devUrl) throw new Error('未能读取 PrintFlow 的前端监听地址')
    server.printUrls()

    const separator = args.indexOf('--')
    const options = separator === -1 ? args : args.slice(0, separator)
    const appArgs = separator === -1 ? [] : args.slice(separator)
    const config = JSON.stringify({ build: { devUrl, beforeDevCommand: null } })
    return await launch([...options, '--config', config, ...appArgs])
  } finally {
    await server.close()
  }
}

async function runDirectCliHook() {
  // The direct Tauri CLI uses its configured, fixed URL. Reject a foreign
  // frontend there and let the npm launcher choose a free port instead.
  const server = await createMainServer(true)
  try {
    await server.listen()
    server.printUrls()
  } catch (error) {
    await server.close()
    if (error.code !== 'EADDRINUSE' && !/port .* already in use/i.test(error.message)) throw error
    console.error(`PrintFlow 的开发端口 ${port} 已被占用。请在项目根目录运行 npm.cmd run tauri dev 自动选择空闲端口。`)
    process.exitCode = 1
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runDirectCliHook()
}
