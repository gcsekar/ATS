import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vitejs.dev/config/
export default defineConfig({
  define: {
    'process.env': process.env
  },
  plugins: [react()],
  server: {
    // The API lives in ../middleware (default port 3001; start.sh can change it with MIDDLEWARE_PORT)
    proxy: { '/api': `http://localhost:${process.env.MIDDLEWARE_PORT || 3001}` },
  },
  build: {
    commonjsOptions: {
      transformMixedEsModules: true,
    }
  } 
})
