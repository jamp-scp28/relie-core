#!/usr/bin/env node
import { runCli } from '../src/api/cli/index.mjs';

process.exitCode = await runCli(process.argv.slice(2));
