import * as esbuild from 'esbuild'
import fs from 'node:fs'

const watch = process.argv.includes('--watch')
const noMinify = process.argv.includes('--no-minify')
const minify = !watch && !noMinify

const minifyCssTextPlugin = {
  name: 'minify-css-text',
  setup(build) {
    build.onLoad({ filter: /\.css$/ }, async (args) => {
      const raw = await fs.promises.readFile(args.path, 'utf8')
      const transformed = await esbuild.transform(raw, { loader: 'css', minify: true })
      return { contents: `export default ${JSON.stringify(transformed.code)}`, loader: 'js' }
    })
  },
}

const options = {
  entryPoints: ['src/client/index.js'],
  bundle: true,
  platform: 'browser',
  format: 'cjs',
  target: ['es2020'],
  jsx: 'transform',
  outfile: 'client.js',
  external: ['react'],
  loader: { '.css': 'text' },
  charset: 'utf8',
  minify,
  keepNames: true,
  ...(minify ? { plugins: [minifyCssTextPlugin] } : {}),
  banner: {
    js: [
      '/* Generated from src/client/ — do not edit directly. Run `npm run build:client`. */',
      'window.__ModuleLoader__.load({',
      "  id: 'dsh-english-gym-z',",
      '  factory(require) {',
      '    var module = { exports: {} };',
      '    var exports = module.exports;',
    ].join('\n'),
  },
  footer: {
    js: [
      '    return module.exports;',
      '  },',
      '});',
    ].join('\n'),
  },
}

if (watch) {
  const ctx = await esbuild.context(options)
  await ctx.watch()
  console.log('[build-client] watching src/client/ -> client.js')
  const stop = async () => {
    await ctx.dispose()
    process.exit(0)
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
} else {
  const result = await esbuild.build({ ...options, metafile: true })
  const bytes = result.metafile?.outputs?.['client.js']?.bytes ?? 0
  console.log(`[build-client] wrote client.js (${bytes} bytes)`)
}
