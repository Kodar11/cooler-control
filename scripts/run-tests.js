/**
 * Runs the unit tests in `tests/` on plain Node, with no test framework to install.
 *
 * The tests are TypeScript and import app code through the `@/` alias, so this teaches
 * `require` both things — using the TypeScript compiler the project already depends on — and
 * then loads each test file. Node's built-in `node:test` does the rest.
 *
 * Only code with no React Native imports can be tested this way: the device layer and stores.
 */
const fs = require('fs');
const Module = require('module');
const path = require('path');
const ts = require('typescript');

const root = path.dirname(require.resolve('../package.json'));

// React Native defines this global; the logger reads it.
globalThis.__DEV__ = false;

require.extensions['.ts'] = (module, filename) => {
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    fileName: filename,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
      inlineSourceMap: true,
    },
  });
  module._compile(outputText, filename);
};

const resolveFilename = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  const target = request.startsWith('@/') ? path.join(root, 'src', request.slice(2)) : request;
  return resolveFilename.call(this, target, ...rest);
};

const testsDir = path.join(root, 'tests');
const files = fs
  .readdirSync(testsDir)
  .filter((name) => name.endsWith('.test.ts'))
  .sort();

if (files.length === 0) {
  console.error('No test files found in tests/');
  process.exit(1);
}
for (const file of files) require(path.join(testsDir, file));
