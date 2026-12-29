import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import postcssPresetEnv from 'postcss-preset-env'

// The Android System WebView on old devices (e.g. Chrome 96 on a 2013 Kindle
// Fire HDX running LineageOS 14.1) predates the CSS features Tailwind 4 emits:
// cascade layers (@layer — Chrome 99+), and oklch()/color-mix() (both 111+).
// Left as-is, the whole @layer-wrapped theme is dropped and the app renders
// unstyled. postcss-preset-env flattens @layer into plain rules and converts
// the modern color functions to sRGB for the targets below.
export default defineConfig({
  plugins: [react(), tailwindcss()],
  css: {
    postcss: {
      plugins: [
        postcssPresetEnv({
          browsers: 'chrome >= 96, safari >= 13, firefox >= 90',
          features: {
            'cascade-layers': true,
            'oklab-function': true,
            'color-mix': true,
          },
        }),
      ],
    },
  },
})
