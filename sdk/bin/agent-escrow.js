#!/usr/bin/env node
import { installBrokenPipeHandler, run } from '../src/cli.js';

// A downstream consumer closing the pipe early (head, a
// closed log collector) is a normal end of output, not a
// crash: stdout EPIPE exits quietly, stderr EPIPE keeps
// whatever exit code the command itself produced.
installBrokenPipeHandler(process.stdout, () => process.exit(0));
installBrokenPipeHandler(process.stderr, () => {});

process.exitCode = await run(process.argv.slice(2));
