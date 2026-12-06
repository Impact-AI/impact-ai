// SPDX-License-Identifier: Apache-2.0
'use strict';

// Arm the instrumentation: load the OpenTelemetry packages of the tree this Node needs, build a tracer provider of our own
// that exports to the gateway, and register the instrumentations behind it.
//
// Nothing here runs unless bootstrap.js decided to start: a workload with a tracer of its own never loads this file.
//
// Two choices keep the application's own OpenTelemetry state out of harm's way:
//
//   * the instrumentations are handed our provider explicitly, so the spans of the libraries they patch never depend on
//     the global provider;
//   * the provider is registered globally only when a library that makes its own spans with the global provider is
//     installed and traced: Anthropic's SDK (0.134.0 and later) or Google's Agent Development Kit, which nothing else can
//     reach. The context manager is global in any case: it is what lets a model call hang under the request that made it.

const path = require('path');
const nodeModule = require('module');
const { createRequire, register } = nodeModule;
const { pathToFileURL } = require('url');
const defaults = require('./defaults');
const plan = require('./plan');
const routes = require('./routes');
const qualification = require('./qualification');
const otlp = require('./otlp');
const { ImpactSpanExporter } = require('./exporter');
const { BoundedBatchSpanProcessor, flushOnExit } = require('./processor');
const { BusinessContext, propagator } = require('./business-context');
const { ModelCallNesting } = require('./nesting');
const { VERSION } = require('./version');

// The processor of the running instrumentation, for a platform that sends when it chooses (aws-lambda.js).
const current = { processor: null };

/** The library (npm name) a hook of the kit is named after: `mcp` is `@modelcontextprotocol/sdk`. */
function libraryOfHook(short) {
  return Object.keys(plan.LIBRARIES).find((name) => !plan.LIBRARIES[name].follows && plan.LIBRARIES[name].short === short);
}

/** The name of an exception's type, as a word the report can carry; `Error` for anything that is not one. */
function exceptionType(error) {
  const name = error && typeof error === 'object' ? error.name || (error.constructor && error.constructor.name) : undefined;
  return typeof name === 'string' && /^[A-Za-z_$][A-Za-z0-9_$.]{0,63}$/.test(name) ? name : 'Error';
}

/**
 * What a hook that threw inside the application's own `require` or `import` leaves behind: nothing to throw there, and the
 * setup report has gone out already. The library is taken off the traced set with the exception's type (never its message,
 * which may hold what the application passed in), and `changed` is called once, so that a second `active` report says so,
 * as the Python package's does.
 */
function noter(decisions, changed) {
  return function note(name, error) {
    try {
      const npmName = libraryOfHook(name);
      if (!npmName || !decisions[npmName] || decisions[npmName].action !== 'trace') return;
      const why = 'its hook threw ' + exceptionType(error);
      const members = [npmName].concat(Object.keys(plan.LIBRARIES).filter((other) => plan.LIBRARIES[other].follows === npmName));
      for (const member of members) {
        if (decisions[member] && decisions[member].action === 'trace') decisions[member] = { action: 'skip', why };
      }
      changed();
    } catch (reportError) {
      // a note about a failure is no reason for another
    }
  };
}

/** The disabled-instrumentations check of the workload: `enabled('express')`. */
function enabledCheck(env) {
  const off = defaults.disabledInstrumentations(env);
  return (name) => off.indexOf('all') < 0 && off.indexOf(name) < 0;
}

/** The code of a warning, from the arguments of process.emitWarning(). */
function warningCode(warning, type, code) {
  if (type && typeof type === 'object') return type.code; // (warning, options)
  if (typeof type === 'string') return typeof code === 'string' ? code : undefined; // (warning, type, code)
  return warning && warning.code; // an Error
}

/**
 * Register the loader hook of the instrumentation. Node 26 deprecates module.register() in favour of
 * module.registerHooks() (DEP0205), which the loader (import-in-the-middle 3.x) can use only from Node 22.22.3, 24.11.1,
 * 25.1 and 26.0 on, and the warning would land in the application's own output for a call that is this package's. It is the
 * one warning swallowed, for this one call; every other warning goes where it would have.
 */
function registerLoaderHook(registerHook, hook, options) {
  const emit = process.emitWarning;
  process.emitWarning = function emitWarning(warning, type, code) {
    if (warningCode(warning, type, code) === 'DEP0205') return undefined;
    return emit.apply(this, arguments);
  };
  try {
    registerHook(hook, options);
  } finally {
    process.emitWarning = emit;
  }
}

/**
 * Register import-in-the-middle's loader hook in the application's own thread, with `module.registerHooks`, where the Node.js
 * release can run it (22.22.3, 24.11.1, 25.1.0 and 26.0.0 on; the library's own `supportsSyncHooks` says). Returns whether it
 * did. The asynchronous `module.register` runs the hook on a thread of its own and pays a round trip to it for every module
 * the application imports: on an application that loads Mistral's SDK (some 1,400 files) that was 3 to 7 seconds of start
 * and 110 to 190 MiB more than the same application without the package, against a budget of 2 s and 40 MiB; in the
 * application's thread the same workload costs a fraction of it (see docs/compatibility.md).
 */
function registerSyncLoaderHook(treeRequire, nodeModule) {
  if (!nodeModule || typeof nodeModule.registerHooks !== 'function') return false;
  let supportsSyncHooks;
  let registerHooks;
  try {
    ({ supportsSyncHooks } = treeRequire('import-in-the-middle/supports-sync-hooks.mjs'));
    registerHooks = treeRequire('import-in-the-middle/register-hooks.mjs');
  } catch (error) {
    // The library's two files are ES modules, and a process started with --no-experimental-require-module (AWS's Node.js
    // runtime starts every function so) cannot `require` them on any release. Nothing is registered yet: the loader hook
    // on its own thread, which needs no `require` of an ES module, takes over.
    if (error && (error.code === 'ERR_REQUIRE_ESM' || error.code === 'ERR_REQUIRE_ASYNC_MODULE')) return false;
    throw error;
  }
  if (!supportsSyncHooks()) return false;
  registerHooks.register();
  return true;
}

// The server span of the request is the span that matters; the layers of Express and Koa (every middleware, router and
// handler) would be three spans more per request with nothing to say about a model call. They are still walked, which is
// how the request span gets its route (/users/:id, not /users/42).
const IGNORED_LAYERS = ['middleware', 'router', 'request_handler'];

/**
 * Load the tree and register what the application needs.
 *
 * input: tree (trees.js), env, root (the payload directory), packages ({npm name: version} found in the application),
 * moduleSystem ('cjs' | 'esm'), nodeMajor, table (qualification.js), decisions (plan.js).
 * Returns {armed: [names], skipped: {name: why}, traced: Set of npm names, suppress(fn)}.
 */
function arm(input) {
  const { tree, env, root, packages, moduleSystem, nodeMajor, table, decisions } = input;
  const treeDir = path.join(root, tree.name);
  const treeRequire = createRequire(path.join(treeDir, 'package.json'));
  const enabled = enabledCheck(env);
  const packageNames = packages || {};
  const armed = [];
  const skipped = {};

  const api = treeRequire('@opentelemetry/api');
  const core = treeRequire('@opentelemetry/core');
  const { resourceFromAttributes } = treeRequire('@opentelemetry/resources');
  const { AsyncLocalStorageContextManager } = treeRequire('@opentelemetry/context-async-hooks');
  const { registerInstrumentations } = treeRequire('@opentelemetry/instrumentation');

  // Run fn without tracing what it does: the package's own requests, and its setup report, are no spans of the application's.
  // fn's own exceptions are fn's.
  const suppress = (fn) => {
    let context;
    try {
      context = core.suppressTracing(api.context.active());
    } catch (error) {
      return fn();
    }
    return api.context.with(context, fn);
  };

  const exporter = new ImpactSpanExporter({ env });
  const processor = new BoundedBatchSpanProcessor(exporter, { env, suppress });
  current.processor = processor;
  const provider = new (treeRequire(tree.provider.module)[tree.provider.name])({
    resource: resourceFromAttributes(otlp.resourceAttributes(env)),
    // The user, session and use case the application put in baggage, on every span of this provider (business-context.js).
    spanProcessors: [new BusinessContext(api), new ModelCallNesting(), processor],
  });

  const contextManager = new AsyncLocalStorageContextManager();
  contextManager.enable();
  api.context.setGlobalContextManager(contextManager);
  // Trace context; a caller's baggage only where the workload trusts its callers (business-context.js).
  api.propagation.setGlobalPropagator(propagator(core, env));

  // An ES module is only patched where the matrix proved it: the loader hook is registered for those, and only when it
  // cannot break a library of the application's (see qualification.hook).
  const esm = moduleSystem === 'esm';
  const loader = esm ? qualification.hook(table, nodeMajor, env, decisions, tree.name) : { register: false };
  if (loader.register && typeof register === 'function') {
    try {
      if (!registerSyncLoaderHook(treeRequire, nodeModule)) {
        const hook = path.join(treeDir, 'node_modules', '@opentelemetry', 'instrumentation', 'hook.mjs');
        registerLoaderHook(register, pathToFileURL(hook), { parentURL: pathToFileURL(__filename) });
      }
    } catch (error) {
      skipped.esm = 'the loader hook did not register: ' + error.message;
    }
  }

  let finished = false;
  const instrumentations = [];
  const add = (name, create) => {
    if (!enabled(name)) return false;
    instrumentations.push(create());
    armed.push(name);
    return true;
  };

  // The requests the workload serves (health probes excepted). Its calls out, to a model or to anything else, get no span
  // of their own here: the model call is the span of the library that makes it, and a client span for every call out
  // would double the spans of a request for no coverage.
  add('http', () => {
    const { HttpInstrumentation } = treeRequire('@opentelemetry/instrumentation-http');
    return new HttpInstrumentation({
      ignoreIncomingRequestHook: (request) => defaults.probe(request && request.url),
      ignoreOutgoingRequestHook: () => true,
    });
  });
  if ('express' in packageNames) {
    add('express', () => {
      const { ExpressInstrumentation } = treeRequire('@opentelemetry/instrumentation-express');
      return new ExpressInstrumentation({ ignoreLayersType: IGNORED_LAYERS });
    });
  }
  if ('koa' in packageNames) {
    add('koa', () => {
      const { KoaInstrumentation } = treeRequire('@opentelemetry/instrumentation-koa');
      return new KoaInstrumentation({ ignoreLayersType: IGNORED_LAYERS });
    });
  }

  // The libraries the image traces: each one plan.decide marked `trace` is armed by its route (routes.js). One that fails to
  // arm is left out and named in the report's skipped line; the others and the application go on.
  const traceConfig = defaults.contentOff(env) ? { hideInputs: true, hideOutputs: true } : undefined;
  const context = {
    treeRequire,
    api,
    env,
    provider,
    packages: packageNames,
    traceConfig,
    cwd: input.cwd || process.cwd(),
    entry: input.entry || null,
    majorOf: qualification.majorOf,
    contentOn: () => !defaults.contentOff(env),
    register(name, instrumentation) {
      if (!enabled(name)) return;
      instrumentations.push(instrumentation);
      armed.push(name);
    },
    add(instrumentation) {
      instrumentations.push(instrumentation);
    },
    armed(name) {
      armed.push(name);
    },
    useGlobalProvider() {
      api.trace.setGlobalTracerProvider(provider);
    },
    // A hook that threw inside the application's own `require` or `import` (see noter).
    note: noter(decisions, () => {
      if (finished && typeof input.onSkipped === 'function') suppress(() => input.onSkipped());
    }),
  };
  for (const npmName of Object.keys(routes.ROUTES)) {
    const decision = decisions[npmName];
    if (!decision || decision.action !== 'trace') continue;
    try {
      routes.ROUTES[npmName](context);
    } catch (error) {
      decisions[npmName] = { action: 'skip', why: String((error && error.name) || 'Error') + ' while arming ' + npmName };
    }
  }
  // Anthropic's SDK reads this one to switch its own spans off; the workload's switch-off is passed on to it.
  const anthropic = decisions['@anthropic-ai/sdk'];
  if (anthropic && anthropic.disabled && env.ANTHROPIC_OPEN_TELEMETRY === undefined) {
    env.ANTHROPIC_OPEN_TELEMETRY = 'false';
  }

  registerInstrumentations({ instrumentations, tracerProvider: provider });

  // What is left in the queue when the event loop is empty is sent, within the limits of processor.flushAtExit().
  flushOnExit(processor);

  finished = true;
  return {
    version: VERSION,
    armed: armed.sort(),
    skipped,
    traced: plan.tracedSet(decisions),
    suppress,
  };
}

module.exports = { arm, registerLoaderHook, registerSyncLoaderHook, current, noter, libraryOfHook, exceptionType };
