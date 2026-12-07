import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import { defineConfig } from 'vite';

export default defineConfig(() => {
  return {
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      fs: {
        strict: true,
        deny: [
          '**/TelegramBackup/**',
          '**/.mirrorgram-data-key*',
          '**/tele_manager*.db*',
          '**/backup.log*',
          '**/server/**',
          '**/electron/**',
          '**/android/**',
          '**/scripts/**',
          '**/tests/**',
          '**/.env*',
          '**/electron-builder.yml',
        ],
      },
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      hmr: process.env.DISABLE_HMR !== 'true',
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
