import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import react from '@vitejs/plugin-react'

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/main/index.ts') }
      }
    }
  },
  preload: {
    // The preload runs in a sandbox: it may only require('electron'), so
    // nothing is externalized and everything it imports is bundled in.
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/preload/index.ts'),
          // sounds: begin
          'sounds-engine': resolve(__dirname, 'src/preload/sounds-engine.ts')
          // sounds: end
        },
        output: { format: 'cjs' }
      }
    }
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    plugins: [react()],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, 'src/renderer/index.html'),
          overlay: resolve(__dirname, 'src/renderer/overlay.html'),
          crosshair: resolve(__dirname, 'src/renderer/crosshair.html'),
          taskbar: resolve(__dirname, 'src/renderer/taskbar.html'), // battery: the bar on the Windows taskbar
          // sounds: begin
          'sounds-engine': resolve(__dirname, 'src/renderer/sounds-engine.html')
          // sounds: end
        }
      }
    }
  }
})
