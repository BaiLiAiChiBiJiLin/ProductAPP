import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'

export default defineConfig({
  plugins: [react()],
  build: {
    rolldownOptions: {
      input: {
        main: fileURLToPath(new URL('./index.html', import.meta.url)),
        imageEdit: fileURLToPath(new URL('./image-edit.html', import.meta.url)),
      },
    },
  },
  optimizeDeps: {
    include: ['antd-masonry/es/masonry', 'antd-masonry/es/config-provider', '@ant-design/cssinjs'],
  },
  server: {
    host: '127.0.0.1',
    port: 5173,
    strictPort: true,
    fs: {
      // Runtime OSS credentials are local backend data, never a browser asset.
      deny: ['.env', '.env.*', '*.{crt,pem,key,p12,pfx,cer,der}', '.npmrc', '.yarnrc.yml', '**/.git/**', '**/oss.local.json'],
    },
    watch: {
      // Windows native notifications can miss editor/agent file replacements,
      // leaving a new component connected to an old cached service module.
      usePolling: process.platform === 'win32',
      interval: 500,
      ignored: [
        '**/src-tauri/**', '**/.cargo-target*/**', '**/.cargo-test-target/**',
        '**/.tools/**', '**/printflow-data/**', '**/.source-backups/**',
        '**/.test-output/**', '**/.npm-cache/**', '**/artifacts/**', '**/logs/**',
      ],
    },
    proxy: {
      '/__printflow_remote': {
        target: 'https://fakestar-oss.oss-us-west-1.aliyuncs.com',
        changeOrigin: true,
        rewrite: (path) => {
          const raw = path.match(/[?&]url=([^&]+)/)?.[1]
          if (!raw) return '/'
          const remote = new URL(decodeURIComponent(raw))
          if (remote.protocol !== 'https:' && remote.protocol !== 'http:') return '/'
          return remote.pathname + remote.search
        },
      },
    },
  },
})

