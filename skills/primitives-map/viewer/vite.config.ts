import react from '@vitejs/plugin-react'
import { join } from 'node:path'
import { defineConfig } from 'vite'

const data = join(process.cwd(), 'primitives/primitives.json')

export default defineConfig({ plugins: [react()], resolve: { alias: { './primitives.json': data } }, server: { port: 5199, strictPort: true, host: '127.0.0.1' } })
