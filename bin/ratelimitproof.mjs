#!/usr/bin/env node
import { run } from '../src/cli.mjs';

const { code, output } = run(process.argv.slice(2));
if (output !== '') process.stdout.write(`${output}\n`);
process.exitCode = code;
