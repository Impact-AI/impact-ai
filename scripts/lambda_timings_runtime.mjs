// SPDX-License-Identifier: Apache-2.0

// A stand-in for Lambda's Node.js runtime, for the `local` mode of scripts/lambda_timings.py.
//
// It does what the runtime interface client does before and around the handler, written independently of the layer: reads
// _HANDLER once, at start (after the layer's wrapper and preload have run, as they do before Lambda's own runtime), loads the
// module it names from LAMBDA_TASK_ROOT or from the absolute directory the setting names (CommonJS by require, an ES module by
// import), finds the function in its exports and invokes it `n` times with an event and a context. It says how long the
// load took counted from the start of the process (Lambda's Init Duration, with Node's own start in it) and the CPU time the
// process had used by then, how long each invocation took, and the process's peak resident set, as one JSON line, and ends the process at once.
//
//     node lambda_timings_runtime.mjs <invocations>

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const setting = process.env._HANDLER;
const root = process.env.LAMBDA_TASK_ROOT;
const slash = setting.lastIndexOf('/');
const moduleRoot = path.resolve(root, slash >= 0 ? setting.slice(0, slash) : '.');
const [, moduleName, rest] = /^([^.]*)\.(.*)$/.exec(setting.slice(slash + 1));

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

function finish(found) {
  console.log(JSON.stringify(found));
  process.exit(found.error ? 1 : 0);
}

let handler;
try {
  const exported = await load();
  handler = rest.split('.').reduce((value, name) => (value == null ? undefined : value[name]), exported);
  if (typeof handler !== 'function') throw new Error(`${setting} is undefined or not exported`);
} catch (error) {
  finish({ error: `${error.name}: ${String(error.message).split('\n')[0]}` });
}
// performance.now() counts from the start of the process: Node's own start, the layer's preload and the handler's load.
const initMs = performance.now();
const usage = process.cpuUsage();
const initCpuMs = (usage.user + usage.system) / 1000;  // CPU the process used by then: less moved by other work on the machine

const durationsMs = [];
const results = [];
for (let number = 0; number < Number(process.argv[2] || 1); number += 1) {
  const deadline = Date.now() + 30000;
  const context = {
    invokedFunctionArn: 'arn:aws:lambda:eu-west-1:123456789012:function:timings:live',
    awsRequestId: 'request',
    getRemainingTimeInMillis: () => deadline - Date.now(),
  };
  const begin = performance.now();
  try {
    results.push(JSON.stringify(await handler({ order: `A-${number}` }, context)));
  } catch (error) {
    finish({ error: `${error.name}: ${String(error.message).split('\n')[0]}` });
  }
  durationsMs.push(performance.now() - begin);
}
// no `beforeExit` and no exit handlers: Lambda ends or freezes an environment without telling the function
finish({ initMs, initCpuMs, durationsMs, results, maxRssMiB: process.resourceUsage().maxRSS / 1024 });
