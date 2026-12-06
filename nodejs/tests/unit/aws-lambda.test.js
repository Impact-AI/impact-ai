// SPDX-License-Identifier: Apache-2.0
'use strict';

// The package on AWS Lambda (src/impact/aws-lambda.js): the handler setting, the other tracers' wrappers, the bounded send at
// the end of an invocation, the handler's wrapper and the start. The layer around it (wrapper, start file, handler module) is
// tested end to end in python/tests/unit/test_lambda_nodejs_wrapper.py.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const lambda = require('../../src/impact/aws-lambda');
const otlp = require('../../src/impact/otlp');
const setupReport = require('../../src/impact/setup-report');
const { tmpdir } = require('./helpers');

const ARN = 'arn:aws:lambda:eu-west-1:123456789012:function:refund-bot:live';

function context(remaining) {
  return { invokedFunctionArn: ARN, getRemainingTimeInMillis: () => remaining === undefined ? 3000 : remaining };
}

/** A flusher whose rounds the test controls: every round waits for `release()`. */
function manual() {
  const rounds = [];
  const control = { open: false };
  const flusher = new lambda.Flusher({ send: async () => true }, () => (control.open ? Promise.resolve(true) : new Promise((resolve) => rounds.push(resolve))));
  return { flusher, rounds, control };
}

test('a handler setting is read as the runtime reads it', () => {
  assert.deepEqual(lambda.parseHandler('index.handler'), { directory: '', module: 'index', properties: ['handler'] });
  assert.deepEqual(lambda.parseHandler('src/app.api.run'), { directory: 'src/', module: 'app', properties: ['api', 'run'] });
  assert.deepEqual(lambda.parseHandler('/opt/x/y.handler'), { directory: '/opt/x/', module: 'y', properties: ['handler'] });
  for (const bad of ['', 'index', '.handler', 'index.', 'index..x', undefined]) assert.equal(lambda.parseHandler(bad), null, String(bad));
});

test('the function is found as .js, then .mjs, then .cjs, and its module kind follows the extension and the package type', () => {
  const root = tmpdir('impact-lambda-');
  fs.mkdirSync(path.join(root, 'src'));
  for (const name of ['a.js', 'b.mjs', 'c.cjs', 'src/d.js']) fs.writeFileSync(path.join(root, name), '');
  const find = (handler) => lambda.resolveModule(root, lambda.parseHandler(handler));
  assert.equal(find('a.handler'), path.join(root, 'a.js'));
  assert.equal(find('b.handler'), path.join(root, 'b.mjs'));
  assert.equal(find('c.handler'), path.join(root, 'c.cjs'));
  assert.equal(find('src/d.handler'), path.join(root, 'src', 'd.js'));
  assert.equal(find('missing.handler'), null);
  assert.equal(lambda.moduleKind(path.join(root, 'a.js')), 'cjs');
  assert.equal(lambda.moduleKind(path.join(root, 'b.mjs')), 'esm');
  assert.equal(lambda.moduleKind(path.join(root, 'c.cjs')), 'cjs');
  fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
  assert.equal(lambda.moduleKind(path.join(root, 'a.js')), 'esm');
  assert.equal(lambda.moduleKind(path.join(root, 'c.cjs')), 'cjs');
});

test('another tracer\'s Lambda wrapper is named, and an ordinary function has none', () => {
  assert.deepEqual(lambda.foreign({ _HANDLER: 'index.handler' }), []);
  assert.deepEqual(lambda.foreign({ _HANDLER: '/opt/nodejs/node_modules/datadog-lambda-js/handler.handler' }), ['datadog-lambda']);
  assert.deepEqual(lambda.foreign({ _HANDLER: 'newrelic-lambda-wrapper.handler', NEW_RELIC_LAMBDA_HANDLER: 'index.handler' }), ['newrelic-lambda']);
  assert.deepEqual(lambda.foreign({ LUMIGO_ORIGINAL_HANDLER: 'index.handler', DD_LAMBDA_HANDLER: 'index.handler' }), ['datadog-lambda', 'lumigo']);
  assert.deepEqual(lambda.foreign({ AWS_LAMBDA_EXEC_WRAPPER: '/opt/otel-handler' }), ['opentelemetry-lambda']);
});

test('the account and the ARN come from the ARN an invocation was made with', () => {
  assert.deepEqual(lambda.functionArn(ARN), ['123456789012', 'arn:aws:lambda:eu-west-1:123456789012:function:refund-bot']);
  for (const bad of ['', undefined, 'arn:aws:s3:::bucket', 'arn:aws:lambda:eu-west-1:12345:function:f', 'not an arn']) {
    assert.equal(lambda.functionArn(bad), null, String(bad));
  }
});

test('the wait ends before the function\'s own timeout, and IMPACT_LAMBDA_FLUSH_MS sets it', () => {
  assert.equal(lambda.flushBudget({}, undefined), lambda.FLUSH_MS);
  assert.equal(lambda.flushBudget({ IMPACT_LAMBDA_FLUSH_MS: '75' }, 3000), 75);
  assert.equal(lambda.flushBudget({ IMPACT_LAMBDA_FLUSH_MS: 'soon' }, 3000), lambda.FLUSH_MS);
  assert.equal(lambda.flushBudget({ IMPACT_LAMBDA_FLUSH_MS: '-5' }, 3000), 0);
  assert.equal(lambda.flushBudget({}, 120), 120 - lambda.MARGIN_MS);
  assert.equal(lambda.flushBudget({}, 30), 0);
});

test('the layer\'s --require leaves NODE_OPTIONS and nothing else does', () => {
  const start = '/opt/impact-ai/lambda/start.js';
  const cases = [
    ['--require /opt/impact-ai/lambda/start.js', undefined],
    ['--require /opt/impact-ai/lambda/start.js --max-old-space-size=128', '--max-old-space-size=128'],
    ['-r /opt/impact-ai/lambda/start.js --enable-source-maps', '--enable-source-maps'],
    ['--enable-source-maps --require=/opt/impact-ai/lambda/start.js', '--enable-source-maps'],
    ['--require /var/task/own.js --require /opt/impact-ai/lambda/start.js', '--require /var/task/own.js'],
    ['--require /var/task/own.js', '--require /var/task/own.js'],
  ];
  for (const [before, after] of cases) {
    const env = { NODE_OPTIONS: before };
    lambda.restoreNodeOptions(env, start);
    assert.equal(env.NODE_OPTIONS, after, before);
  }
  const none = {};
  lambda.restoreNodeOptions(none, start);
  assert.deepEqual(none, {});
});

test('a held report is sent once, with the facts the first invocation named, and tried three times at most', async () => {
  otlp.remember({ 'cloud.account.id': '123456789012' });
  const posts = [];
  const outbox = new lambda.Outbox(async (url, payload) => {
    posts.push({ url, payload });
    return { status: posts.length < 3 ? 503 : 200 };
  });
  const env = { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://ingest.example.com' };
  outbox.hold({ resourceSpans: [{ resource: { attributes: [] }, scopeSpans: [] }] }, 'active', env);
  assert.equal(await outbox.send(), false);
  assert.equal(await outbox.send(), false);
  assert.equal(await outbox.send(), true);
  assert.equal(await outbox.send(), true); // nothing held
  assert.equal(posts.length, 3);
  assert.equal(posts[0].url, 'https://ingest.example.com/v1/traces');
  assert.deepEqual(posts[2].payload.resourceSpans[0].resource.attributes.map((a) => a.key), ['cloud.account.id']);
  const failing = new lambda.Outbox(async () => { throw new Error('no route'); });
  failing.hold({ resourceSpans: [] }, 'failed', env);
  for (let i = 0; i < 5; i += 1) await failing.send();
  assert.equal(failing.length, 0); // dropped after the third try
});

test('a stood-down report is held only for the kit\'s own gateway', () => {
  const outbox = new lambda.Outbox(async () => ({ status: 200 }));
  outbox.hold({}, 'pre-existing', { OTEL_EXPORTER_OTLP_ENDPOINT: 'https://other.example.com' });
  assert.equal(outbox.length, 0);
  outbox.hold({}, 'pre-existing', { IMPACT_OTLP_ENDPOINT: 'http://gateway:4318' });
  assert.equal(outbox.length, 1);
});

test('an invocation waits for the send, and stops waiting for a send that hangs, until one succeeds again', async () => {
  const { flusher, rounds, control } = manual();
  const first = flusher.flush(30);
  assert.equal(await first, false); // the round hangs: the wait runs out
  assert.equal(flusher.backingOff, true);
  const started = Date.now();
  assert.equal(await flusher.flush(1000), false); // backing off: no wait at all
  assert.ok(Date.now() - started < 100);
  control.open = true; // the ingest answers again
  for (const release of rounds.splice(0)) release(true);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(flusher.backingOff, false); // a round succeeded
  assert.equal(await flusher.flush(1000), true);
});

test('a send that fails ends the wait at once and keeps backing off only for a wait that ran out', async () => {
  const flusher = new lambda.Flusher({ send: async () => false }, async () => true);
  assert.equal(await flusher.flush(1000), true); // answered (refused), not a hang
  assert.equal(flusher.backingOff, false);
});

test('a flush asked for during a round gets a round of its own after it', async () => {
  const { flusher, rounds } = manual();
  const first = flusher.request();
  await new Promise((resolve) => setImmediate(resolve));
  const second = flusher.request();
  const third = flusher.request();
  assert.equal(second, third); // one follow-up round serves both
  rounds.splice(0).forEach((release) => release(true));
  await first;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(rounds.length, 1);
  rounds.splice(0).forEach((release) => release(true));
  await second;
});

function wrapperOf() {
  const calls = { flushed: 0 };
  const flusher = { flush: async () => { calls.flushed += 1; return true; }, request: () => { calls.flushed += 1; return Promise.resolve(); } };
  return { calls, owner: new lambda.FunctionState({}, flusher) };
}

test('an async handler returns what it returns, after a flush', async () => {
  const { owner, calls } = wrapperOf();
  const wrapped = owner.wrap(async (event, ctx) => ({ event, ok: true }));
  assert.deepEqual(await wrapped({ a: 1 }, context()), { event: { a: 1 }, ok: true });
  assert.equal(calls.flushed, 1);
});

test('an async handler\'s error is the same error, after a flush', async () => {
  const { owner, calls } = wrapperOf();
  const failure = new RangeError('nope');
  const wrapped = owner.wrap(async () => { throw failure; });
  await assert.rejects(wrapped({}, context()), (error) => error === failure);
  assert.equal(calls.flushed, 1);
});

test('a handler that throws at once throws the same error', () => {
  const { owner } = wrapperOf();
  const failure = new TypeError('sync');
  const wrapped = owner.wrap(() => { throw failure; });
  assert.throws(() => wrapped({}, context()), (error) => error === failure);
});

test('a callback handler keeps its arity, calls back after the flush, and calls back once', async () => {
  const { owner, calls } = wrapperOf();
  const wrapped = owner.wrap((event, ctx, callback) => { callback(null, 'first'); callback(null, 'second'); });
  assert.equal(wrapped.length, 3);
  const results = [];
  wrapped({}, context(), (error, value) => results.push([error, value]));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(results, [[null, 'first']]);
  assert.equal(calls.flushed, 1);
});

test('the marks the runtime reads on a handler, its name and its arity survive the wrapper', () => {
  const { owner } = wrapperOf();
  const STREAMING = Symbol.for('aws.lambda.runtime.handler.streaming');
  async function streamed(event, stream, ctx) { return ctx; }
  streamed[STREAMING] = 'response';
  const wrapped = owner.wrap(streamed);
  assert.equal(wrapped[STREAMING], 'response');
  assert.equal(wrapped.length, 3);
  assert.equal(wrapped.name, 'streamed');
  assert.equal(owner.wrap(wrapped), wrapped); // never wrapped twice
  assert.equal(owner.wrap('not a function'), 'not a function');
});

test('a streaming handler finds its context in the third argument', async () => {
  const { owner } = wrapperOf();
  const STREAMING = Symbol.for('aws.lambda.runtime.handler.streaming');
  const handler = async (event, stream, ctx) => ctx.invokedFunctionArn;
  handler[STREAMING] = 'response';
  const wrapped = owner.wrap(handler);
  assert.equal(await wrapped({}, {}, context()), ARN);
});

test('a handler of an object is called as a method of it', async () => {
  const { owner } = wrapperOf();
  const api = { name: 'api', async run() { return this.name; } };
  assert.equal(await owner.wrap(api.run, api)({}, context()), 'api');
});

test('the first invocation names the function\'s account and ARN, once', async () => {
  const { owner } = wrapperOf();
  owner.before(context());
  assert.equal(otlp.lateAttributes()['cloud.account.id'], '123456789012');
  assert.equal(otlp.lateAttributes()['cloud.resource_id'], 'arn:aws:lambda:eu-west-1:123456789012:function:refund-bot');
  owner.before({ invokedFunctionArn: 'arn:aws:lambda:eu-west-1:123456789012:function:other' });
  assert.equal(otlp.lateAttributes()['cloud.resource_id'], 'arn:aws:lambda:eu-west-1:123456789012:function:refund-bot');
});

test('a Lambda function\'s resource names the function, its region and its version', () => {
  const attributes = otlp.platformAttributes({ AWS_LAMBDA_FUNCTION_NAME: 'refund-bot', AWS_REGION: 'eu-west-1', AWS_LAMBDA_FUNCTION_VERSION: '7' });
  assert.equal(attributes['faas.name'], 'refund-bot');
  assert.equal(attributes['cloud.region'], 'eu-west-1');
  assert.equal(attributes['faas.version'], '7');
  assert.equal(attributes['cloud.platform'], 'aws_lambda');
  assert.deepEqual(otlp.platformAttributes({}), {});
  assert.equal(otlp.resourceAttributes({ AWS_LAMBDA_FUNCTION_NAME: 'refund-bot' })['service.name'], 'refund-bot');
  assert.equal(otlp.resourceAttributes({ AWS_LAMBDA_FUNCTION_NAME: 'refund-bot', OTEL_SERVICE_NAME: 'mine' })['service.name'], 'mine');
});

// --- start ---------------------------------------------------------------------------------------------------------------

function functionOnDisk(extra) {
  const task = tmpdir('impact-task-');
  fs.writeFileSync(path.join(task, 'index.mjs'), 'export const handler = async () => 1;\n');
  const layer = tmpdir('impact-opt-');
  fs.mkdirSync(path.join(layer, 'lambda'));
  fs.writeFileSync(path.join(layer, 'lambda', 'handler.mjs'), '');
  const env = Object.assign({ AWS_LAMBDA_FUNCTION_NAME: 'refund-bot', LAMBDA_TASK_ROOT: task, _HANDLER: 'index.handler' }, extra);
  return { task, layer, env };
}

function fakeBootstrap(state, seen) {
  return {
    outcome: (s, detail) => ({ state: s, detail: detail || '' }),
    start: (options) => { Object.assign(seen, options); return { state, detail: '' }; },
  };
}

test('start tells the package where the function is, and has the runtime load the layer\'s handler', () => {
  const { task, layer, env } = functionOnDisk({ NODE_OPTIONS: '--require /opt/impact-ai/lambda/start.js' });
  const seen = {};
  const outcome = lambda.start({ env, layerRoot: layer, root: path.join(layer, 'nodejs'), startFile: '/opt/impact-ai/lambda/start.js', bootstrap: fakeBootstrap('active', seen), runtime: { current: {} } });
  assert.equal(outcome.state, 'active');
  assert.deepEqual(seen.argv, [process.execPath, path.join(task, 'index.mjs')]);
  assert.equal(seen.cwd, task);
  assert.equal(seen.moduleSystem, 'esm');
  assert.equal(env[lambda.ORIGINAL_HANDLER], 'index.handler');
  assert.equal(env._HANDLER, path.join(layer, 'lambda', 'handler') + '.handler');
  assert.equal(env.NODE_OPTIONS, undefined);
  assert.equal(lambda.active().wrapped, true);
});

test('start leaves the handler setting alone when the package did not start, and when another tracer owns the function', () => {
  for (const state of ['disabled', 'skipped', 'pre-existing']) {
    const { layer, env } = functionOnDisk({});
    lambda.start({ env, layerRoot: layer, root: path.join(layer, 'nodejs'), bootstrap: fakeBootstrap(state, {}) });
    assert.equal(env._HANDLER, 'index.handler', state);
    assert.equal(env[lambda.ORIGINAL_HANDLER], undefined, state);
  }
  const { layer, env } = functionOnDisk({ DD_LAMBDA_HANDLER: 'index.handler', _HANDLER: 'node_modules/datadog-lambda-js/handler.handler' });
  const reports = [];
  const original = setupReport.report;
  setupReport.report = (...args) => reports.push(args);
  try {
    const outcome = lambda.start({ env, layerRoot: layer, root: path.join(layer, 'nodejs'), bootstrap: fakeBootstrap('active', {}) });
    assert.equal(outcome.state, 'pre-existing');
    assert.equal(outcome.detail, 'datadog-lambda');
  } finally {
    setupReport.report = original;
  }
  assert.equal(env._HANDLER, 'node_modules/datadog-lambda-js/handler.handler');
  assert.equal(reports[0][0], 'pre-existing');
});

test('start never throws', () => {
  const outcome = lambda.start({ env: { AWS_LAMBDA_FUNCTION_NAME: 'f', LAMBDA_TASK_ROOT: '/nonexistent', _HANDLER: 'index.handler' }, bootstrap: { outcome: () => ({}), start: () => { throw new Error('boom'); } } });
  assert.equal(outcome.state, 'failed');
  assert.match(outcome.detail, /boom/);
});
