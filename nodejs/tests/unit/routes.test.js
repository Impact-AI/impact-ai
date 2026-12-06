// SPDX-License-Identifier: Apache-2.0
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const routes = require('../../src/impact/routes');
const { tmpdir } = require('./helpers');

/** The classes of @opentelemetry/instrumentation the hook builds on, reduced to what they hold. */
function fakeTree(hooks) {
  class InstrumentationNodeModuleFile {
    constructor(name, supportedVersions, patch, unpatch) {
      Object.assign(this, { name, supportedVersions, patch, unpatch });
    }
  }
  class InstrumentationNodeModuleDefinition {
    constructor(name, supportedVersions, patch, unpatch, files) {
      Object.assign(this, { name, supportedVersions, patch, unpatch, files: files || [] });
    }
  }
  class InstrumentationBase {
    constructor(name) {
      this.instrumentationName = name;
      this.modules = this.init();
      this.enable();
    }
    enable() {
      this.enabled = true;
    }
    disable() {
      this.enabled = false;
    }
  }
  class Hook {
    constructor(modules, options, onrequire) {
      this.modules = modules;
      this.options = options;
      this.onrequire = onrequire;
      this.unhooked = false;
      hooks.push(this);
    }
    unhook() {
      this.unhooked = true;
    }
  }
  return (name) => {
    if (name === '@opentelemetry/instrumentation') return { InstrumentationBase, InstrumentationNodeModuleDefinition, InstrumentationNodeModuleFile };
    if (name === 'require-in-the-middle') return { Hook };
    throw new Error('not in the tree: ' + name);
  };
}

function context(hooks, notes) {
  return { treeRequire: fakeTree(hooks), note: (name, error) => notes.push([name, error]) };
}

test('a hook of a package\'s entry module has one definition named after the package', () => {
  const hooks = [];
  const calls = [];
  const hook = routes.hookInstrumentation(context(hooks, []), 'x', [{ name: 'ai', patch: (exports_, version) => calls.push([exports_, version]) }]);
  assert.equal(hook.modules.length, 1);
  assert.equal(hook.modules[0].name, 'ai');
  const given = {};
  assert.equal(hook.modules[0].patch(given, '7.0.0'), given); // the module comes back as it was handed in
  assert.deepEqual(calls, [[given, '7.0.0']]);
  assert.equal(hooks.length, 0);
});

test('files of a package are named <package>/<file>, for CommonJS and ES modules alike', () => {
  const hook = routes.hookInstrumentation(context([], []), 'x', [
    { name: '@langchain/core', files: [{ name: '@langchain/core/dist/callbacks/manager.cjs', patch() {} }, { name: 'dist/callbacks/manager.js', patch() {} }] },
  ]);
  assert.deepEqual(hook.modules[0].files.map((file) => file.name), ['@langchain/core/dist/callbacks/manager.cjs', '@langchain/core/dist/callbacks/manager.js']);
});

test('a package without a root export is hooked by the names of its files, in the form require-in-the-middle gives them', () => {
  const hooks = [];
  const patched = [];
  const sdk = '@modelcontextprotocol/sdk';
  const hook = routes.hookInstrumentation(context(hooks, []), 'mcp', [
    {
      name: sdk,
      rootless: true,
      files: [
        { name: 'dist/cjs/client/index.js', patch: (e) => patched.push(['client', e]) },
        { name: 'dist/cjs/server/index.js', patch: (e) => patched.push(['server', e]) },
        { name: 'dist/cjs/client/stdio.js', patch: (e) => patched.push(['stdio', e]) },
        { name: 'dist/esm/client/index.js', patch: (e) => patched.push(['esm', e]) },
      ],
    },
  ]);
  // the loader hook's side: every file, as `<package>/<file>`, esm among them
  assert.deepEqual(hook.modules[0].files.map((file) => file.name), [
    sdk + '/dist/cjs/client/index.js',
    sdk + '/dist/cjs/server/index.js',
    sdk + '/dist/cjs/client/stdio.js',
    sdk + '/dist/esm/client/index.js',
  ]);
  // CommonJS: one hook of require-in-the-middle with a whitelist, with `/index` and `.js` taken off as that module does
  assert.equal(hooks.length, 1);
  assert.deepEqual(hooks[0].modules, [sdk + '/dist/cjs/client', sdk + '/dist/cjs/server', sdk + '/dist/cjs/client/stdio']);
  assert.equal(hooks[0].options.internals, true);
  const directory = tmpdir();
  fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ version: '1.32.2' }));
  const exports_ = { Client: class {} };
  assert.equal(hooks[0].onrequire(exports_, sdk + '/dist/cjs/client', directory), exports_);
  assert.deepEqual(patched, [['client', exports_]]);
  const other = {};
  assert.equal(hooks[0].onrequire(other, sdk + '/dist/cjs/unknown', directory), other);
  assert.equal(patched.length, 1);
  hook.disable();
  assert.equal(hooks[0].unhooked, true);
});

test('a patch that throws is noted with the hook\'s name and the module goes on to the application as it was', () => {
  const hooks = [];
  const notes = [];
  const hook = routes.hookInstrumentation(context(hooks, notes), 'mcp', [
    { name: 'pkg', rootless: true, files: [{ name: 'dist/cjs/a.js', patch() { throw new TypeError('private detail'); } }] },
    { name: 'plain', patch() { throw new RangeError('x'); } },
  ]);
  const exports_ = {};
  assert.equal(hooks[0].onrequire(exports_, 'pkg/dist/cjs/a', tmpdir()), exports_);
  assert.equal(hook.modules[1].patch(exports_, '1.0.0'), exports_);
  assert.deepEqual(notes.map(([name, error]) => [name, error.name]), [['mcp', 'TypeError'], ['mcp', 'RangeError']]);
});

test('a tree without require-in-the-middle is noted, not thrown', () => {
  const notes = [];
  const bare = { treeRequire: (name) => (name === 'require-in-the-middle' ? (() => { throw new Error('missing'); })() : fakeTree([])(name)), note: (name, error) => notes.push([name, error.message]) };
  routes.hookInstrumentation(bare, 'mcp', [{ name: 'pkg', rootless: true, files: [{ name: 'dist/cjs/a.js', patch() {} }] }]);
  assert.deepEqual(notes, [['mcp', 'missing']]);
});

test('every route is a library the plan knows, and the plan knows no library without one', () => {
  const plan = require('../../src/impact/plan');
  const leaders = Object.keys(plan.LIBRARIES).filter((name) => !plan.LIBRARIES[name].follows);
  assert.deepEqual(Object.keys(routes.ROUTES).sort(), leaders.sort());
});
