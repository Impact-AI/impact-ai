#!/usr/bin/env node
// SPDX-License-Identifier: Apache-2.0

// npx @impactai/setup: see ../README.md, or run it with --help.

import { main } from "../src/main.js";

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (error) => {
    process.stderr.write(`Failed: ${error?.message ?? error}\n`);
    process.exit(1);
  },
);
