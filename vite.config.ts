import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig(({ mode }) => {
  // Load all env vars (including non-VITE_ server-side secrets from .env.local).
  // LITELLM_API_KEY stays strictly in the Vite dev proxy process and is NEVER
  // exposed to browser JS or bundled into dist/.
  const env = loadEnv(mode, process.cwd(), '');
  const litellmTarget = (env.LITELLM_BASE_URL || 'http://localhost:4000').trim().replace(/\/+$/, '');
  const rawKey = (env.LITELLM_API_KEY || '').trim();
  const authHeader = rawKey
    ? /^bearer\s+/i.test(rawKey)
      ? rawKey
      : `Bearer ${rawKey}`
    : '';

  const attachLocalAuth = (proxy: import('vite').HttpProxy.Server) => {
    proxy.on('proxyReq', (proxyReq) => {
      proxyReq.removeHeader('x-amz-content-sha256');
      if (authHeader) {
        proxyReq.setHeader('Authorization', authHeader);
      }
    });
  };

  return {
    plugins: [react()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, './src'),
      },
    },
    server: {
      host: 'localhost',
      port: 5173,
      proxy: {
        '/api/llm': {
          target: litellmTarget,
          changeOrigin: true,
          rewrite: (p) => p.replace(/^\/api\/llm/, ''),
          configure: attachLocalAuth,
        },
        '/api': {
          target: litellmTarget,
          changeOrigin: true,
          configure: attachLocalAuth,
        },
      },
    },
  };
});
