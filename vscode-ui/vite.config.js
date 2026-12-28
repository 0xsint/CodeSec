import { defineConfig } from 'vite'
export default defineConfig({
  base: './',
  build: { target: 'esnext', outDir: '../vscode-ui-dist', emptyOutDir: true, chunkSizeWarningLimit: 50000, reportCompressedSize: false, modulePreload: false },
  worker: { format: 'es' },
  resolve: { dedupe: ['vscode', 'monaco-editor', '@codingame/monaco-vscode-api'] },
})
