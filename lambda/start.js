// SPDX-License-Identifier: Apache-2.0
'use strict';

// impact.ai on AWS Lambda for Node.js: the layer's start, at /opt/impact-ai/lambda/start.js.
//
// The layer's wrapper (/opt/impact-ai-instrument) puts `--require` and this file in NODE_OPTIONS, so Node loads it when the
// runtime's process starts, before the runtime has loaded anything of the function. It starts the package from
// /opt/impact-ai/nodejs (impact/aws-lambda.js), which takes the layer's `--require` out of NODE_OPTIONS again, stands down
// beside another tracer's Lambda wrapper, and otherwise has the runtime load the function through lambda/handler.mjs.
//
// Nothing here may stop the function: every failure is caught.

try {
  if (process.env.AWS_LAMBDA_FUNCTION_NAME && process.env.LAMBDA_TASK_ROOT) {
    require('../nodejs/impact/aws-lambda').start({ startFile: __filename });
  }
} catch (error) {
  // the function starts whatever happens here
}
