// Generates the shipped observe-browser.mjs from src/observe-browser.mjs.
// Deterministic: the same source and pinned esbuild version give the same bytes.
import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { transform } from 'esbuild';

export const SOURCE = new URL('../src/observe-browser.mjs', import.meta.url);
export const OUTPUT = new URL('../observe-browser.mjs', import.meta.url);
// Raw bytes allowed for the shipped module, as served from /_observe/browser.js.
export const BUDGET = 6731;
const BANNER = '// Generated from src/observe-browser.mjs by scripts/build-observe-browser.mjs. Do not edit.\n';

export async function buildObserveBrowser() {
  const { code } = await transform(await readFile(SOURCE, 'utf8'), {
    format: 'esm', target: 'es2020', minify: true, legalComments: 'none', charset: 'utf8'
  });
  return BANNER + code;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const code = await buildObserveBrowser();
  const bytes = Buffer.byteLength(code);
  await writeFile(OUTPUT, code);
  console.log(`observe-browser.mjs: ${bytes} bytes (budget ${BUDGET})`);
  if (bytes > BUDGET) process.exitCode = 1;
}
