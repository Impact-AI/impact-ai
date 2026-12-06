// SPDX-License-Identifier: Apache-2.0

// impact.ai on AWS Lambda for Node.js: the handler the runtime loads, at /opt/impact-ai/lambda/handler.mjs.
//
// When the package starts for a function it points `_HANDLER` here and keeps the function's own setting in
// IMPACT_LAMBDA_HANDLER. This module loads the function's module as the runtime would (the same file, as a CommonJS or an ES
// module), at the same time (during init, so that the function's own load errors surface there), and exports the function's
// handler wrapped (impact/aws-lambda.js): the same arguments, the same result, the same errors, and a bounded send of the
// spans at the end of each invocation.

import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const lambda = require('../nodejs/impact/aws-lambda');

const setting = process.env[lambda.ORIGINAL_HANDLER] || '';
const parts = lambda.parseHandler(setting);
if (!parts) {
  throw new Error(`Malformed handler name: ${setting}`);
}
// The runtime has read the setting: the function sees the one it was given.
process.env._HANDLER = setting;
delete process.env[lambda.ORIGINAL_HANDLER];
// The ingest key comes from the customer's own secret, once, in init, before the function loads (never into the environment).
await lambda.loadIngestKey();
const root = process.env.LAMBDA_TASK_ROOT || process.cwd();
const file = lambda.resolveModule(root, parts);

let exported;
if (file === null) {
  // no file by the runtime's names: require() says what the runtime would have said
  exported = require(path.resolve(root, parts.directory || '.', parts.module));
} else if (lambda.moduleKind(file) === 'esm') {
  exported = await import(pathToFileURL(file).href);
} else {
  exported = require(file);
}

const found = lambda.wrapNamed(exported, parts.properties);
if (typeof found !== 'function') {
  throw new Error(`${setting} is undefined or not a function`);
}

export const handler = found;
