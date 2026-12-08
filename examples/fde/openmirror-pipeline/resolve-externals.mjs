// Host-provided externals for a source-tree run.
//
// A deployed plugin receives `@agnes/*` and `@sinclair/typebox` from the Host
// (see packages/plugin-runtime/src/provided-externals.ts). Running the example
// straight from the repository has no profile, so this hook stands in for that
// module map. It also rewrites the `.js` specifiers the TypeScript sources use
// so Node can load them with its own type stripping.
//
// Delete this file once `agh plugins add` installs the package again: a real
// profile resolves these through the Host, not through a loader hook.

import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'

const EXAMPLE_DIR = new URL('./', import.meta.url).href
const REPO_ROOT = new URL('../../../', import.meta.url)
const require = createRequire(new URL('../../../packages/plugin-runtime/package.json', import.meta.url))

/** Exported subpaths of a workspace package, mapped to their source entry. */
const SUBPATHS = {
  'host/author-testkit': 'packages/host/testkit/author/index.ts',
  'plugin-runtime/testkit': 'packages/plugin-runtime/testkit/index.ts',
}

export async function resolve(specifier, context, next) {
  const parent = context.parentURL ?? ''

  // The example's own imports only: packages/** must resolve natively, or an
  // in-package subpath import would be rewritten to the wrong entry.
  if (parent.startsWith(EXAMPLE_DIR)) {
    const subpath = SUBPATHS[specifier]
    if (subpath) return { url: new URL(subpath, REPO_ROOT).href, shortCircuit: true }

    if (specifier.startsWith('@agnes/')) {
      const name = specifier.slice('@agnes/'.length).split('/')[0]
      const entry = new URL(`packages/${name}/src/index.ts`, REPO_ROOT)
      if (specifier === `@agnes/${name}` && existsSync(entry)) {
        return { url: entry.href, shortCircuit: true }
      }
    }

    if (specifier === '@sinclair/typebox' || specifier.startsWith('@sinclair/typebox/')) {
      return { url: pathToFileURL(require.resolve(specifier)).href, shortCircuit: true }
    }
  }

  // TypeScript sources name their siblings `./x.js`; the file on disk is `./x.ts`.
  if (
    parent.startsWith(REPO_ROOT.href) &&
    specifier.endsWith('.js') &&
    (specifier.startsWith('./') || specifier.startsWith('../'))
  ) {
    const asTs = new URL(`${specifier.slice(0, -3)}.ts`, parent)
    if (existsSync(asTs)) return { url: asTs.href, shortCircuit: true }
  }

  return next(specifier, context)
}

export { fileURLToPath }
