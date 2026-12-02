import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/cli.ts', 'src/index.ts'],
  format: 'esm',
  platform: 'node',
  target: 'node24',
  outDir: 'lib',
  fixedExtension: false,
  hash: false,
  dts: true,
  sourcemap: true,
  clean: true,
})
