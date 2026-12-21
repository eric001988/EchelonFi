import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

const currentDir = path.dirname(fileURLToPath(import.meta.url));

/** 创建剥离微服务前缀的代理配置 */
function createServiceProxy(prefix: string, port: number) {
  const prefixRegex = new RegExp(`^${prefix}`);
  return {
    target: `http://127.0.0.1:${port}`,
    changeOrigin: true,
    rewrite: (reqPath: string) => reqPath.replace(prefixRegex, ''),
  };
}

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@echelonfi/contracts': path.resolve(currentDir, '../../packages/contracts/src/index.ts'),
    },
  },
  server: {
    port: 5180,
    strictPort: true,
    proxy: {
      '/api/ingest': createServiceProxy('/api/ingest', 4101),
      '/api/account': createServiceProxy('/api/account', 4102),
      '/api/radar': createServiceProxy('/api/radar', 4103),
      '/api/intel': createServiceProxy('/api/intel', 4104),
      '/api/decision': createServiceProxy('/api/decision', 4105),
      '/api/engine': createServiceProxy('/api/engine', 4106),
      '/api/research': createServiceProxy('/api/research', 4107),
      '/api/datacenter': createServiceProxy('/api/datacenter', 4108),
    },
  },
  preview: {
    port: 5180,
    strictPort: true,
  },
});
