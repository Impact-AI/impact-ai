// SPDX-License-Identifier: Apache-2.0

// A stand-in for Lambda's Node.js runtime, for the tests of the layer's wrapper (test_lambda_nodejs_wrapper.py).
//
// It does what the runtime interface client does before and around the handler, written independently of the layer: reads
// _HANDLER once, at start, loads the module it names (CommonJS by require, an ES module by import) from LAMBDA_TASK_ROOT or
// from the absolute directory the setting names, finds the function in its exports, and invokes it with an event and a
// context. Then it prints what it saw as JSON and ends the process at once with process.exit, which runs no `beforeExit`
// handler: Lambda freezes or ends an environment without telling the function, so whatever reached the ingest was sent
// within the invocations.
//
//     node fake_lambda_runtime.mjs <invocations>

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const handlerSetting = process.env._HANDLER;
const root = process.env.LAMBDA_TASK_ROOT;
const invokedArn = process.env.FAKE_INVOKED_ARN || 'arn:aws:lambda:eu-west-1:123456789012:function:refund-bot:live';
const seen = { nodeOptions: process.env.NODE_OPTIONS ?? null, handlerSetting, invocations: [] };

const slash = handlerSetting.lastIndexOf('/');
const moduleRoot = path.resolve(root, slash >= 0 ? handlerSetting.slice(0, slash) : '.');
const [, moduleName, rest] = /^([^.]*)\.(.*)$/.exec(handlerSetting.slice(slash + 1));

async function load() {
  const base = path.join(moduleRoot, moduleName);
  for (const extension of ['.js', '.cjs']) {
    if (fs.existsSync(base + extension)) {
      try {
        return require(base + extension);
      } catch (error) {
        if (error.code !== 'ERR_REQUIRE_ESM') throw error;
        return import(pathToFileURL(base + extension).href);
      }
    }
  }
  if (fs.existsSync(base + '.mjs')) return import(pathToFileURL(base + '.mjs').href);
  return require(base);
}

let handler;
try {
  const exported = await load();
  handler = rest.split('.').reduce((value, name) => (value == null ? undefined : value[name]), exported);
  if (typeof handler !== 'function') throw new Error(`${handlerSetting} is undefined or not exported`);
} catch (error) {
  seen.initError = [error.name, String(error.message).split('\n')[0]];
  console.log(JSON.stringify(seen));
  process.exit(0);
}
seen.wrapped = Boolean(handler[Symbol.for('impact.lambda.wrapped')]);
seen.length = handler.length;
seen.handlerEnvironment = process.env._HANDLER;

function context(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  return {
    invokedFunctionArn: invokedArn,
    awsRequestId: 'request',
    getRemainingTimeInMillis: () => deadline - Date.now(),
  };
}

for (let number = 0; number < Number(process.argv[2] || 1); number += 1) {
  const begin = Date.now();
  const ctx = context(Number(process.env.FAKE_TIMEOUT_MS || 3000));
  const event = { order: `A-${number}` };
  let outcome;
  try {
    if (handler.length >= 3) {
      outcome = await new Promise((resolve) => {
        const returned = handler(event, ctx, (error, result) => resolve(error ? { error: [error.name, error.message] } : { result }));
        if (returned && typeof returned.then === 'function') returned.then((result) => resolve({ result }), (error) => resolve({ error: [error.name, error.message] }));
      });
    } else {
      outcome = { result: await handler(event, ctx) };
    }
  } catch (error) {
    outcome = { error: [error.name, error.message] };
  }
  outcome.ms = Date.now() - begin;
  seen.invocations.push(outcome);
}
console.log(JSON.stringify(seen));
process.exit(0);
