import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vitejs.dev/config/
export default defineConfig({
  define: {
    'process.env': process.env
  },
  plugins: [react()],
  server: {
    // Requisition API lives in ../middleware (default port 3001)
    proxy: { '/api': 'http://localhost:3001' },
  },
  build: {
    commonjsOptions: {
      transformMixedEsModules: true,
    }
  } 
})
