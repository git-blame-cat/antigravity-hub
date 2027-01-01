import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';

import { buildSync as esbuildSync } from 'esbuild';
import { buildClientScript } from '../src/daemon.mjs';
import { runAccountsRegressionTests } from './test-accounts.mjs';

const root = path.resolve(import.meta.dirname, '..');

async function collectJsFiles(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await collectJsFiles(full)));
    } else if (entry.isFile() && /\.(mjs|js)$/.test(entry.name)) {
      files.push(full);
    }
  }
  return files;
}

// 1. Validate package.json / package-lock.json version and Chinese release notes
const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));
const lock = JSON.parse(await fs.readFile(path.join(root, 'package-lock.json'), 'utf8'));
assert.match(pkg.version, /^\d+\.\d+\.\d+$/, 'package.json version must be semver');
assert.equal(lock.version, pkg.version, 'package-lock.json top-level version mismatch');
assert.equal(lock.packages?.['']?.version, pkg.version, 'package-lock.json packages[""].version mismatch');

const notesPath = path.join(root, 'docs', 'releases', `${pkg.version}.md`);
let notes = null;
try {
  notes = (await fs.readFile(notesPath, 'utf8')).replace(/\r\n/g, '\n');
} catch (error) {
  if (error?.code !== 'ENOENT') throw error;
}
if (notes !== null) {
  const [title, ...body] = notes.split('\n');
  assert.equal(title, `# ${pkg.version}`, `release notes header must be "# ${pkg.version}"`);
  assert.equal(
    body.some((line) => /^[-*]\s+\S/.test(line) && /\p{Script=Han}/u.test(line)),
    true,
    'release notes must contain at least one Chinese bullet item'
  );
}

// 2. Syntax-check all JS/MJS files under src/
const srcFiles = await collectJsFiles(path.join(root, 'src'));
for (const file of srcFiles) {
  execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
}

// 3. Validate assembled client inject bundle syntax (dev + SEA minified placeholder check)
const bundle = buildClientScript({ codexTheme: true });
new vm.Script(bundle.script, { filename: 'client-inject.bundle.js' });

const seaMinified = esbuildSync({
  entryPoints: [path.join(root, 'src', 'client', 'index.js')],
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'iife',
  target: 'es2022',
  loader: { '.css': 'text' },
  minify: true,
  legalComments: 'none',
  logLevel: 'error',
}).outputFiles[0].text;
const seaSubstituted = seaMinified
  .replaceAll('__AQ_VERSION__', () => 'aq-testcheck')
  .replaceAll('__AQ_CODEX_THEME_CSS__', () => JSON.stringify(''));
assert.equal(/__AQ_(?:VERSION|CODEX_THEME_CSS)__/.test(seaSubstituted), false, 'unresolved placeholder in SEA client bundle');
new vm.Script(seaSubstituted, { filename: 'client-inject.sea.min.js' });

// 4. Scope-accurate undeclared/free-variable guard via esbuild identifier minification
const JS_KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do',
  'else', 'export', 'extends', 'false', 'finally', 'for', 'from', 'function', 'get', 'if', 'import', 'in', 'instanceof',
  'let', 'new', 'null', 'of', 'return', 'set', 'static', 'super', 'switch', 'this', 'throw', 'true', 'try', 'typeof',
  'undefined', 'var', 'void', 'while', 'with', 'yield', 'arguments', 'NaN', 'Infinity', 'meta',
]);
const ALLOWED_GLOBALS = new Set([
  'Array', 'ArrayBuffer', 'Atomics', 'BigInt', 'BigInt64Array', 'BigUint64Array', 'Boolean', 'Buffer',
  'clearImmediate', 'clearInterval', 'clearTimeout', 'console', 'crypto', 'CustomEvent', 'DataView', 'Date',
  'decodeURI', 'decodeURIComponent', 'document', 'Element', 'encodeURI', 'encodeURIComponent', 'Error', 'EvalError',
  'Event', 'EventTarget', 'fetch', 'Float32Array', 'Float64Array', 'FocusEvent', 'FormData', 'Function',
  'getComputedStyle', 'getSelection', 'globalThis', 'Headers', 'history', 'HTMLButtonElement', 'HTMLElement',
  'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'InputEvent', 'Int16Array', 'Int32Array',
  'Int8Array', 'Intl', 'isFinite', 'isNaN', 'JSON', 'KeyboardEvent', 'localStorage', 'location', 'Map', 'Math',
  'matchMedia', 'MessageEvent', 'MouseEvent', 'MutationObserver', 'navigator', 'Node', 'NodeFilter', 'NodeList', 'Number', 'Object',
  'parseFloat', 'parseInt', 'performance', 'PointerEvent', 'PopStateEvent', 'process', 'Promise', 'Proxy',
  'queueMicrotask', 'Range', 'RangeError', 'ReadableStream', 'ReferenceError', 'Reflect', 'RegExp', 'Request',
  'requestAnimationFrame', 'cancelAnimationFrame', 'ResizeObserver', 'Response', 'screen', 'Selection',
  'sessionStorage', 'Set', 'setImmediate', 'setInterval', 'setTimeout', 'String', 'structuredClone', 'SVGElement',
  'Symbol', 'SyntaxError', 'TextDecoder', 'TextEncoder', 'TransformStream', 'TypeError', 'Uint16Array',
  'Uint32Array', 'Uint8Array', 'Uint8ClampedArray', 'URIError', 'URL', 'URLSearchParams', 'WeakMap', 'WeakSet',
  'WebSocket', 'window', 'WritableStream', 'AbortController', 'AbortSignal', 'Blob', 'CSS', 'DOMException', 'DOMRect',
  'btoa', 'atob', 'require', 'module', 'exports', '__dirname', '__filename',
  '__AQ_VERSION__', '__AQ_CODEX_THEME_CSS__',
]);

function findUndeclaredFreeIdentifiers(code) {
  const cleaned = code
    .replace(/^import[\s\S]*?from\s+['"][^'"]+['"];$/gm, '')
    .replace(/^export\s*\{[\s\S]*?\};$/gm, '');
  const found = new Map();
  let i = 0;
  const n = cleaned.length;
  let prev = '';
  const tplDepths = [];
  const skipTemplateChunk = () => {
    while (i < n) {
      if (cleaned[i] === '\\') {
        i += 2;
        continue;
      }
      if (cleaned[i] === '`') {
        i += 1;
        return;
      }
      if (cleaned[i] === '$' && cleaned[i + 1] === '{') {
        i += 2;
        tplDepths.push(1);
        return;
      }
      i += 1;
    }
  };
  while (i < n) {
    const ch = cleaned[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '/' && cleaned[i + 1] === '/') {
      while (i < n && cleaned[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && cleaned[i + 1] === '*') {
      i += 2;
      while (i < n && !(cleaned[i] === '*' && cleaned[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = ch;
      i += 1;
      while (i < n && cleaned[i] !== q) {
        if (cleaned[i] === '\\') i += 1;
        i += 1;
      }
      i += 1;
      prev = 'STR';
      continue;
    }
    if (ch === '`') {
      i += 1;
      skipTemplateChunk();
      prev = 'STR';
      continue;
    }
    if (ch === '/' && prev !== 'ID' && prev !== 'NUM' && prev !== 'STR' && prev !== ')' && prev !== ']') {
      i += 1;
      let inClass = false;
      while (i < n && (inClass || cleaned[i] !== '/')) {
        if (cleaned[i] === '\\') {
          i += 2;
          continue;
        }
        if (cleaned[i] === '[') inClass = true;
        else if (cleaned[i] === ']') inClass = false;
        if (cleaned[i] === '\n') break;
        i += 1;
      }
      if (cleaned[i] === '/') {
        i += 1;
        while (i < n && /[a-z]/.test(cleaned[i])) i += 1;
      }
      prev = 'REGEX';
      continue;
    }
    if (ch === '{' && tplDepths.length > 0) {
      tplDepths[tplDepths.length - 1] += 1;
      prev = ch;
      i += 1;
      continue;
    }
    if (ch === '}' && tplDepths.length > 0) {
      tplDepths[tplDepths.length - 1] -= 1;
      if (tplDepths[tplDepths.length - 1] === 0) {
        tplDepths.pop();
        i += 1;
        skipTemplateChunk();
        prev = 'STR';
        continue;
      }
      prev = ch;
      i += 1;
      continue;
    }
    if (/[0-9]/.test(ch)) {
      while (i < n && /[0-9a-fA-FxXoObBn._eE]/.test(cleaned[i])) i += 1;
      prev = 'NUM';
      continue;
    }
    if (/[a-zA-Z_$]/.test(ch)) {
      const start = i;
      while (i < n && /[a-zA-Z0-9_$]/.test(cleaned[i])) i += 1;
      const id = cleaned.slice(start, i);
      let j = i;
      while (j < n && /\s/.test(cleaned[j])) j += 1;
      const nextCh = cleaned[j] || '';
      const isPropAccess = prev === '.';
      const isObjKey = nextCh === ':' && (prev === '{' || prev === ',' || prev === ';');
      const isMethodDef =
        (prev === '{' || prev === ',' || prev === ';' || prev === '}' || prev === 'KW_MOD') && nextCh === '(';
      const isLabel = nextCh === ':' && prev === '}';
      if (
        id.length >= 3 &&
        !isPropAccess &&
        !isObjKey &&
        !isMethodDef &&
        !isLabel &&
        !JS_KEYWORDS.has(id) &&
        !ALLOWED_GLOBALS.has(id)
      ) {
        if (!found.has(id)) {
          found.set(id, cleaned.slice(Math.max(0, start - 32), Math.min(n, i + 32)).replace(/\s+/g, ' '));
        }
      }
      prev =
        id === 'async' || id === 'get' || id === 'set' || id === 'static'
          ? 'KW_MOD'
          : JS_KEYWORDS.has(id)
            ? 'KW'
            : 'ID';
      continue;
    }
    prev = ch;
    i += 1;
  }
  return found;
}

function assertNoUndeclaredGlobals(label, buildOptions) {
  const res = esbuildSync({
    bundle: true,
    write: false,
    target: 'es2022',
    minifyIdentifiers: true,
    minifyWhitespace: false,
    minifySyntax: false,
    legalComments: 'none',
    logLevel: 'error',
    ...buildOptions,
  });
  const bad = findUndeclaredFreeIdentifiers(res.outputFiles[0].text);
  if (bad.size > 0) {
    const details = [...bad.entries()].map(([id, snippet]) => `  - ${id}: ${snippet}`).join('\n');
    throw new Error(`Undeclared identifier(s) detected in ${label}:\n${details}`);
  }
}

const nodeModuleFiles = srcFiles
  .filter((f) => f.endsWith('.mjs') && path.basename(f) !== 'cli.mjs')
  .map((f) => `export * from ${JSON.stringify('./' + path.relative(root, f).replace(/\\/g, '/'))};`)
  .join('\n');

assertNoUndeclaredGlobals('Node modules (src/**/*.mjs)', {
  stdin: { contents: nodeModuleFiles, resolveDir: root, loader: 'js' },
  platform: 'node',
  format: 'esm',
  external: ['esbuild', 'commander', 'node:*'],
});
assertNoUndeclaredGlobals('CLI (src/cli.mjs)', {
  entryPoints: [path.join(root, 'src', 'cli.mjs')],
  platform: 'node',
  format: 'esm',
  external: ['esbuild', 'commander', 'node:*'],
});
assertNoUndeclaredGlobals('Client bundle (src/client/index.js)', {
  entryPoints: [path.join(root, 'src', 'client', 'index.js')],
  platform: 'browser',
  format: 'iife',
  loader: { '.css': 'text' },
});

// 5. Run isolated mock-credential regression tests for dual-slot auth & post-switch email guard
await runAccountsRegressionTests();

console.log(`check ok: v${pkg.version}, ${srcFiles.length} src files, bundle ${bundle.version}`);
