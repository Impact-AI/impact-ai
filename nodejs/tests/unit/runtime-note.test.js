// SPDX-License-Identifier: Apache-2.0
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const runtime = require('../../src/impact/runtime');

function traced(...names) {
  const decisions = {};
  for (const name of names) decisions[name] = { action: 'trace' };
  return decisions;
}

test('a hook of a library that threw takes the library off the traced set, with the exception\'s type', () => {
  const decisions = traced('@modelcontextprotocol/sdk', 'openai');
  let changes = 0;
  runtime.noter(decisions, () => (changes += 1))('mcp', new TypeError('what the application passed in'));
  assert.deepEqual(decisions['@modelcontextprotocol/sdk'], { action: 'skip', why: 'its hook threw TypeError' });
  assert.deepEqual(decisions.openai, { action: 'trace' });
  assert.equal(changes, 1);
});

test('the message of the exception is nowhere in what is kept', () => {
  const decisions = traced('ai');
  runtime.noter(decisions, () => {})('ai', new Error('sk-secret-value'));
  assert.equal(JSON.stringify(decisions).includes('sk-secret-value'), false);
});

test('the type is a word: anything else is Error', () => {
  for (const [thrown, type] of [
    [new RangeError('x'), 'RangeError'],
    [Object.assign(new Error('x'), { name: 'a name with spaces and a secret' }), 'Error'],
    [Object.assign(new Error('x'), { name: 'x'.repeat(200) }), 'Error'],
    ['a string', 'Error'],
    [undefined, 'Error'],
    [null, 'Error'],
    [{ name: 'CustomFailure' }, 'CustomFailure'],
  ]) {
    assert.equal(runtime.exceptionType(thrown), type);
  }
});

test('the libraries that follow the one whose hook threw are taken off too, and a library that was not traced is left as it was', () => {
  const decisions = traced('@langchain/core', '@langchain/langgraph', 'langchain');
  decisions.openai = { action: 'skip', why: 'older' };
  const note = runtime.noter(decisions, () => {});
  note('langchain', new SyntaxError('x'));
  assert.equal(decisions['@langchain/langgraph'].action, 'skip');
  assert.equal(decisions.langchain.why, 'its hook threw SyntaxError');
  note('openai', new Error('y'));
  assert.deepEqual(decisions.openai, { action: 'skip', why: 'older' });
});

test('a library is reported once however many times its hook throws, and a name the plan does not know is ignored', () => {
  const decisions = traced('@google/genai');
  let changes = 0;
  const note = runtime.noter(decisions, () => (changes += 1));
  note('genai', new Error('1'));
  note('genai', new Error('2'));
  note('unknown', new Error('3'));
  note(undefined, undefined);
  assert.equal(changes, 1);
});

test('the name of a hook is the short name of its library', () => {
  const plan = require('../../src/impact/plan');
  for (const [npmName, library] of Object.entries(plan.LIBRARIES)) {
    if (library.follows) continue;
    assert.equal(runtime.libraryOfHook(library.short), npmName, library.short);
  }
});

test('a callback that throws is no reason to throw', () => {
  const decisions = traced('mistral');
  decisions['@mistralai/mistralai'] = { action: 'trace' };
  runtime.noter(decisions, () => {
    throw new Error('report failed');
  })('mistral', new Error('x'));
  assert.equal(decisions['@mistralai/mistralai'].action, 'skip');
});
