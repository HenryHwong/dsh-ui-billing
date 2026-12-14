import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    // The plugin's CSS Modules must be compiled instead of left to Node.
    css: true,
  },
})
