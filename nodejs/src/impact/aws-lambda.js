// SPDX-License-Identifier: Apache-2.0
'use strict';

// The package on AWS Lambda: start it for a function, wrap the function's handler, and send what it holds at the end of each
// invocation without holding the invocation open.
//
// The layer's wrapper (the script AWS_LAMBDA_EXEC_WRAPPER names) puts the layer's lambda/start.js in NODE_OPTIONS, and that
// calls start() before Lambda's runtime has loaded anything of the function. From then on:
//
//   * Start is the package's own (bootstrap.start), told where the function is: the entry is the handler's file under
//     LAMBDA_TASK_ROOT, so that the application's packages and its module system are read from the function, not from the
//     runtime's own index.mjs. A function whose handler or settings show another tracer's Lambda wrapper stands down: the
//     function has one wrapper, and it belongs to that tracer.
//   * The handler is wrapped through the layer's lambda/handler.mjs: _HANDLER names it for the runtime, and it loads the
//     function's own module (same file resolution, same CommonJS or ES module) at the same time the runtime would have, so
//     the function's own load errors reach the runtime as they would without the layer. The function's setting is kept in
//     IMPACT_LAMBDA_HANDLER, and the function's own handler runs with the arguments the runtime gave it.
//   * Lambda freezes the environment between invocations, and a request that is in flight while the environment is frozen
//     goes nowhere. So the setup report waits for the first invocation (which also names the function's account and ARN),
//     and at the end of every invocation the package sends the spans and reports it holds. The invocation waits for that at
//     most IMPACT_LAMBDA_FLUSH_MS (FLUSH_MS by default, and never into the last MARGIN_MS of the invocation's time), then
//     returns: what is not sent by then goes out with the next invocation of the same environment. Once a wait has run out,
//     invocations stop waiting at all until a send succeeds again, so an ingest that hangs or cannot be reached costs one
//     invocation the bound, not every invocation.
//
//   * When the function names a secret (IMPACT_INGEST_KEY_SECRET), the layer's handler reads the ingest key from it during init
//     (loadIngestKey) and the exporter sends it as the authorization; it is never put in an environment variable.
//
// Whatever happens here, the function runs and returns as it would without the layer. Plain CommonJS on Node's own modules.

const fs = require('fs');
const { isMainThread } = require('worker_threads');
const path = require('path');
const otlp = require('./otlp');
const setupReport = require('./setup-report');

const HANDLER = '_HANDLER';
const TASK_ROOT = 'LAMBDA_TASK_ROOT';
const FUNCTION_NAME = 'AWS_LAMBDA_FUNCTION_NAME';
const ORIGINAL_HANDLER = 'IMPACT_LAMBDA_HANDLER';
const FLUSH_ENV = 'IMPACT_LAMBDA_FLUSH_MS';
// What an invocation waits, at most, for the package to send what it holds. A healthy ingest takes tens of milliseconds;
// one that is slow or out of reach costs one invocation this much, and those after it no wait until a send succeeds.
const FLUSH_MS = 200;
// The time an invocation keeps for itself: the wait ends this long before the function's own timeout.
const MARGIN_MS = 50;
// How many invocations a setup report that could not be sent is tried with.
const REPORT_ATTEMPTS = 3;
const WRAPPED = Symbol.for('impact.lambda.wrapped');

// Another tracer's Lambda wrapper, by the handler it puts in _HANDLER or the setting that names the function's own handler
// for it. Read here, never sent: a finding names the tracer.
const FOREIGN_HANDLERS = [
  [/(^|\/)datadog-lambda-js\/handler\.handler$/, 'datadog-lambda'],
  [/(^|\/)newrelic-lambda-wrapper\.handler$/, 'newrelic-lambda'],
  [/(^|\/)lumigo-tracer\/.*handler$/, 'lumigo'],
  [/(^|\/)otel-handler(\.handler)?$/, 'opentelemetry-lambda'],
];
const FOREIGN_SETTINGS = {
  DD_LAMBDA_HANDLER: 'datadog-lambda',
  NEW_RELIC_LAMBDA_HANDLER: 'newrelic-lambda',
  LUMIGO_ORIGINAL_HANDLER: 'lumigo',
  ORIG_HANDLER: 'opentelemetry-lambda',
};

function onLambda(env) {
  return Boolean(env[FUNCTION_NAME] && env[TASK_ROOT]);
}

/** The names of the other tracers' Lambda wrappers the function shows, in a stable order. */
function foreign(env) {
  const found = new Set();
  const handler = String(env[HANDLER] || '').trim();
  for (const [pattern, tracer] of FOREIGN_HANDLERS) {
    if (pattern.test(handler)) found.add(tracer);
  }
  for (const name of Object.keys(FOREIGN_SETTINGS)) {
    if (env[name]) found.add(FOREIGN_SETTINGS[name]);
  }
  const wrapper = String(env.AWS_LAMBDA_EXEC_WRAPPER || '');
  if (/otel-handler$/.test(wrapper)) found.add('opentelemetry-lambda');
  return Array.from(found).sort();
}

/**
 * The parts of a handler setting as Lambda's runtime reads it: `dir/module.function` or `module.object.function`.
 * Null when it is not one.
 */
function parseHandler(handler) {
  const text = String(handler || '').trim();
  const slash = text.lastIndexOf('/');
  const directory = slash >= 0 ? text.slice(0, slash + 1) : '';
  const match = /^([^.]*)\.(.*)$/.exec(text.slice(slash + 1));
  if (!match || !match[1] || !match[2]) return null;
  const properties = match[2].split('.');
  if (properties.some((name) => !name)) return null;
  return { directory, module: match[1], properties };
}

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch (error) {
    return false;
  }
}

/** The file of the function's module, found as the runtime finds it (.js, then .mjs, then .cjs); null when there is none. */
function resolveModule(root, parts) {
  const base = path.resolve(root, parts.directory || '.', parts.module);
  for (const extension of ['.js', '.mjs', '.cjs']) {
    if (isFile(base + extension)) return base + extension;
  }
  return null;
}

function nearestType(directory) {
  for (const dir of require('./detect').ancestors(directory)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      return typeof manifest.type === 'string' ? manifest.type : null;
    } catch (error) {
      // no package.json here, or not readable
    }
  }
  return null;
}

/** 'esm' for a file Node loads as an ES module, else 'cjs'. */
function moduleKind(file) {
  const extension = path.extname(file).toLowerCase();
  if (extension === '.mjs') return 'esm';
  if (extension === '.cjs') return 'cjs';
  return nearestType(path.dirname(file)) === 'module' ? 'esm' : 'cjs';
}

/** The function the handler setting names, in the module's exports: `[parent, function]`, or undefined. */
function lookup(exports, properties) {
  let parent = exports;
  let value = exports;
  for (const name of properties) {
    if (value === null || value === undefined) return [undefined, undefined];
    parent = value;
    value = value[name];
  }
  return [parent, value];
}

/** The function's context among the arguments of a handler call (the second, or the third of a streaming handler). */
function contextOf(args) {
  for (let i = args.length - 1; i >= 0; i -= 1) {
    const candidate = args[i];
    if (candidate && typeof candidate === 'object' && typeof candidate.getRemainingTimeInMillis === 'function') return candidate;
  }
  return undefined;
}

/** [account, the function's ARN without an alias or version] from the ARN an invocation was made with, or null. */
function functionArn(invokedArn) {
  const parts = String(invokedArn || '').split(':');
  if (parts.length < 7 || parts[0] !== 'arn' || parts[2] !== 'lambda' || parts[5] !== 'function') return null;
  if (!/^[0-9]{12}$/.test(parts[4])) return null;
  return [parts[4], parts.slice(0, 7).join(':')];
}

/** Milliseconds IMPACT_LAMBDA_FLUSH_MS (else FLUSH_MS) allows, never into the last MARGIN_MS of the invocation's time. */
function flushBudget(env, remainingMs) {
  let budget = Number(env[FLUSH_ENV]);
  if (!Number.isFinite(budget) || env[FLUSH_ENV] === undefined || env[FLUSH_ENV] === '') budget = FLUSH_MS;
  budget = Math.max(budget, 0);
  if (remainingMs !== undefined && remainingMs !== null && Number.isFinite(remainingMs)) {
    budget = Math.min(budget, Math.max(remainingMs - MARGIN_MS, 0));
  }
  return budget;
}

function withLateAttributes(payload) {
  const late = otlp.lateAttributes();
  if (Object.keys(late).length === 0 || !payload || !Array.isArray(payload.resourceSpans)) return payload;
  for (const resourceSpans of payload.resourceSpans) {
    const resource = resourceSpans.resource || (resourceSpans.resource = { attributes: [] });
    resource.attributes = otlp.withLate(resource.attributes || []);
  }
  return payload;
}

// --- what the package holds, and its sender -------------------------------------------------------------------------------

/** Setup reports that wait for an invocation to be sent. */
class Outbox {
  constructor(post) {
    this.items = [];
    this.post = post || otlp.post;
  }

  /** setup-report's sender on Lambda: keep the report for the end of the next invocation. */
  hold(payload, state, env) {
    if (state === 'pre-existing' && !otlp.inKit(env)) return; // its OTEL_EXPORTER_OTLP_* settings belong to the other tracer
    this.items.push({ payload, env, attempts: 0 });
  }

  get length() {
    return this.items.length;
  }

  /** Send what is held; a report that fails is tried again with the next invocations, then dropped. Resolves to true when
   * every report held was sent (or none was held). */
  async send() {
    const items = this.items;
    this.items = [];
    const kept = [];
    let allSent = true;
    for (const item of items) {
      let ok = false;
      try {
        const response = await this.post(otlp.tracesEndpoint(item.env), withLateAttributes(item.payload), {
          headers: otlp.exporterHeaders(item.env),
          timeoutMs: Math.min(otlp.timeoutMs(item.env), 2000),
          unref: true,
        });
        ok = response.status >= 200 && response.status < 300;
      } catch (error) {
        ok = false; // ingest out of reach is the normal case this survives
      }
      allSent = allSent && ok;
      if (!ok && item.attempts + 1 < REPORT_ATTEMPTS) kept.push({ payload: item.payload, env: item.env, attempts: item.attempts + 1 });
    }
    if (kept.length) this.items = kept.concat(this.items);
    return allSent;
  }
}

/**
 * Sends what the package holds, one round at a time, so that an invocation can stop waiting for it.
 *
 * A round sends the held reports and the queued spans. An invocation asks for a round that starts after its request, and waits
 * at most its budget for that round; when the wait runs out the flusher backs off: later invocations ask and return at once,
 * until a round succeeds. What they hold goes out when the round gets to it.
 */
class Flusher {
  constructor(outbox, flushSpans) {
    this.outbox = outbox;
    this.flushSpans = flushSpans;
    this.running = null; // the round in progress
    this.queued = null; // the round that follows it, when one was asked for meanwhile
    this.backingOff = false;
  }

  async round() {
    let sent = true;
    try {
      sent = (await this.outbox.send()) !== false;
    } catch (error) {
      sent = false;
    }
    try {
      sent = (await this.flushSpans()) !== false && sent;
    } catch (error) {
      sent = false;
    }
    if (sent) this.backingOff = false;
  }

  /** A round that starts now, or right after the one in progress. */
  request() {
    if (!this.running) {
      const run = this.round().then(() => {
        if (this.running === run) this.running = null;
      });
      this.running = run;
      return run;
    }
    if (!this.queued) {
      const following = this.running.then(() => {
        this.queued = null;
        return this.request();
      });
      this.queued = following;
    }
    return this.queued;
  }

  /** Ask for a round and wait at most `waitMs` for it. Resolves to true when it ended in that time. */
  async flush(waitMs) {
    const round = this.request();
    if (this.backingOff || waitMs <= 0) return false;
    let timer;
    const expired = new Promise((resolve) => {
      // Not unref'd: the wait is bounded, and a function whose own work has ended is held by it, not dropped mid-send.
      timer = setTimeout(() => resolve(false), waitMs);
    });
    try {
      const done = await Promise.race([round.then(() => true, () => true), expired]);
      if (!done) this.backingOff = true;
      return done;
    } finally {
      clearTimeout(timer);
    }
  }
}

// --- the handler -----------------------------------------------------------------------------------------------------------

/** One function's environment: its settings, what the package holds, and the facts its first invocation names. */
class FunctionState {
  constructor(env, flusher) {
    this.env = env;
    this.flusher = flusher;
    this.invoked = false;
  }

  before(context) {
    try {
      if (this.invoked) return;
      this.invoked = true;
      const found = functionArn(context && (context.invokedFunctionArn || context.invoked_function_arn));
      if (found) otlp.remember({ 'cloud.account.id': found[0], 'cloud.resource_id': found[1] });
    } catch (error) {
      // the invocation goes on
    }
  }

  /** Resolves when the package has sent what it holds, or has waited as long as it may. Never rejects. */
  async after(context) {
    try {
      let remaining;
      if (context && typeof context.getRemainingTimeInMillis === 'function') remaining = Number(context.getRemainingTimeInMillis());
      await this.flusher.flush(flushBudget(this.env, remaining));
    } catch (error) {
      // the invocation returns whatever the flush does
    }
  }

  /** Ask for a send and do not wait for it: for the paths on which the invocation cannot wait. */
  afterNoWait() {
    try {
      this.flusher.request().catch(() => {});
    } catch (error) {
      // the invocation returns whatever the flush does
    }
  }

  wrap(handler, parent) {
    if (typeof handler !== 'function' || handler[WRAPPED]) return handler;
    const owner = this;
    const callbackStyle = handler.length >= 3 && !isStreaming(handler);
    let wrapped;
    if (callbackStyle) {
      wrapped = function impactLambdaHandler(event, context, callback) {
        owner.before(context);
        let called = false;
        const finish = (error, result) => {
          if (called) return;
          called = true;
          owner.after(context).then(() => callback(error, result));
        };
        try {
          const returned = handler.call(parent === undefined ? this : parent, event, context, finish);
          if (returned && typeof returned.then === 'function') {
            // a function that is both async and given a callback: the runtime takes whichever comes first
            return returned.then(
              (value) => owner.after(context).then(() => value),
              (error) => owner.after(context).then(() => Promise.reject(error))
            );
          }
          return returned;
        } catch (error) {
          owner.afterNoWait();
          throw error;
        }
      };
    } else {
      wrapped = function impactLambdaHandler(...args) {
        const context = contextOf(args);
        owner.before(context);
        let returned;
        try {
          returned = handler.apply(parent === undefined ? this : parent, args);
        } catch (error) {
          owner.afterNoWait();
          throw error;
        }
        if (returned && typeof returned.then === 'function') {
          return returned.then(
            (value) => owner.after(context).then(() => value),
            (error) => owner.after(context).then(() => Promise.reject(error))
          );
        }
        owner.afterNoWait();
        return returned;
      };
    }
    // The runtime reads the arity and the marks awslambda.streamifyResponse puts on a handler.
    for (const key of Reflect.ownKeys(handler)) {
      if (key === 'length' || key === 'name' || key === 'prototype') continue;
      try {
        Object.defineProperty(wrapped, key, Object.getOwnPropertyDescriptor(handler, key));
      } catch (error) {
        // a property the wrapper cannot copy is one the runtime does not read
      }
    }
    try {
      Object.defineProperty(wrapped, 'length', { value: handler.length, configurable: true });
      Object.defineProperty(wrapped, 'name', { value: handler.name, configurable: true });
    } catch (error) {
      // nothing reads them but the runtime, and it reads the length first
    }
    Object.defineProperty(wrapped, WRAPPED, { value: true });
    return wrapped;
  }
}

function isStreaming(handler) {
  for (const key of Reflect.ownKeys(handler)) {
    if (typeof key === 'symbol' && /streaming/i.test(String(key.description || ''))) return true;
  }
  return false;
}

// --- start -------------------------------------------------------------------------------------------------------------------

const OUTBOX = new Outbox();
let current = null;

/** The function's state, once start() has wrapped its handler (null before, and on any other platform). */
function active() {
  return current;
}

/** The runtime's flush of the spans the processor holds; true when the last export succeeded. */
function spanFlush(runtime) {
  return async () => {
    const processor = runtime && runtime.current && runtime.current.processor;
    if (!processor) return true;
    await processor.forceFlush();
    return !processor.lastFailed;
  };
}

/** Take the layer's own `--require` out of NODE_OPTIONS again: the function sees what it was given, and the processes it
 * starts do not load the package a second time. */
function restoreNodeOptions(env, start) {
  const value = env.NODE_OPTIONS;
  if (typeof value !== 'string') return;
  const tokens = value.split(/\s+/).filter(Boolean);
  const kept = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const here = tokens[i];
    if ((here === '--require' || here === '-r') && path.resolve(tokens[i + 1] || '') === path.resolve(start)) {
      i += 1;
      continue;
    }
    if (here === '--require=' + start) continue;
    kept.push(here);
  }
  if (kept.length) env.NODE_OPTIONS = kept.join(' ');
  else delete env.NODE_OPTIONS;
}

function failedDetail(error) {
  return (String((error && error.name) || 'Error') + ': ' + String((error && error.message) || error))
    .split('\n')[0]
    .slice(0, setupReport.MAX_DETAIL);
}

/**
 * Start the package for a Lambda function. Returns bootstrap's outcome; never throws.
 *
 * options: env, root (the payload directory), layerRoot (where lambda/handler.mjs is), startFile (what NODE_OPTIONS names),
 * bootstrap and runtime (test seams).
 */
function start(options) {
  const settings = options || {};
  // The layer's `--require` is a preload of the process, so Node runs it again in every worker thread, the loader-hook thread
  // that `module.register` starts included (the path of a Node.js release without synchronous hooks, or a process started with
  // --no-experimental-require-module as AWS's Node.js runtime does). That second start would register the hook again and keep
  // the setup report, which belongs to the invocation's thread, where it is never sent. The function is in the main thread.
  if (!settings.env && !isMainThread) return { state: 'skipped', detail: 'a worker thread' };
  const env = settings.env || process.env;
  const root = settings.root || path.dirname(__dirname);
  const layerRoot = settings.layerRoot || path.dirname(root);
  try {
    if (settings.startFile) restoreNodeOptions(env, settings.startFile);
    const bootstrap = settings.bootstrap || require('./bootstrap');
    setupReport.hold(OUTBOX.hold.bind(OUTBOX));
    const flusher = new Flusher(OUTBOX, () => true);
    const owner = new FunctionState(env, flusher);

    const tracers = foreign(env);
    if (tracers.length) {
      const detail = tracers.join(', ');
      setupReport.report('pre-existing', detail, env, root, { 'impact.setup.frameworks': [], 'impact.setup.untraced': [] });
      current = { owner, flusher, wrapped: false };
      return bootstrap.outcome('pre-existing', detail);
    }

    const handler = String(env[HANDLER] || '').trim();
    const parts = parseHandler(handler);
    const taskRoot = env[TASK_ROOT];
    const file = parts ? resolveModule(taskRoot, parts) : null;
    const entry = file || path.join(taskRoot, 'index.js');
    const outcome = bootstrap.start({
      env,
      root,
      argv: [process.execPath, entry],
      cwd: taskRoot,
      moduleSystem: file ? moduleKind(file) : undefined,
      runtime: settings.runtime,
      nodeVersion: settings.nodeVersion,
      cache: settings.cache,
      globalState: settings.globalState,
      execArgv: settings.execArgv,
    });
    if (outcome.state === 'active' || outcome.state === 'failed') {
      const runtime = settings.runtime || require('./runtime');
      flusher.flushSpans = spanFlush(runtime);
      if (parts && fs.existsSync(path.join(layerRoot, 'lambda', 'handler.mjs'))) {
        env[ORIGINAL_HANDLER] = handler;
        env[HANDLER] = path.join(layerRoot, 'lambda', 'handler') + '.handler';
      }
      current = { owner, flusher, wrapped: true };
    } else {
      current = { owner, flusher, wrapped: false };
    }
    return outcome;
  } catch (error) {
    return { state: 'failed', detail: failedDetail(error) };
  }
}

/**
 * When the function names a secret (IMPACT_INGEST_KEY_SECRET), read the ingest key from it and keep it in the process
 * (aws-secret.js). The layer's lambda/handler.mjs awaits this during init, before the function's own module loads. Never
 * rejects: a key that cannot be read leaves the spans to go out without one, which ingest refuses with 401 and the row on
 * impact.ai says so. The reason is one line on the package's own warning channel, naming no value.
 */
async function loadIngestKey(options) {
  const settings = options || {};
  const env = settings.env || process.env;
  if (!String(env.IMPACT_INGEST_KEY_SECRET || '').trim()) return false;
  try {
    const secret = require('./aws-secret');
    const key = await secret.readIngestKey(env, settings);
    if (!key) return false;
    otlp.setIngestKey(key);
    return true;
  } catch (error) {
    const reason = error && error.constructor && error.constructor.name === 'SecretError' ? error.message : (error && error.name) || 'Error';
    try {
      require('./warn').writeWarning('the ingest key was not read from the secret: ' + reason);
    } catch (inner) {
      // a warning is not worth stopping for
    }
    return false;
  }
}

/**
 * Called by the layer's lambda/handler.mjs with the function's own module: the function the original handler setting names,
 * wrapped. Throws what the function's own handler setting would throw without the layer (nothing named by it).
 */
function wrapNamed(exports, properties) {
  const [parent, fn] = lookup(exports, properties);
  const owner = current && current.owner;
  if (typeof fn !== 'function' || !owner) return fn;
  try {
    return owner.wrap(fn, parent);
  } catch (error) {
    return fn;
  }
}

module.exports = {
  FLUSH_MS,
  MARGIN_MS,
  ORIGINAL_HANDLER,
  Outbox,
  Flusher,
  FunctionState,
  foreign,
  parseHandler,
  resolveModule,
  moduleKind,
  lookup,
  contextOf,
  functionArn,
  flushBudget,
  restoreNodeOptions,
  loadIngestKey,
  start,
  active,
  wrapNamed,
  OUTBOX,
};
