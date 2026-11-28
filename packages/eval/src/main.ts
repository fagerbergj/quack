// Entry point for `quack eval ...`: delegates to the `/apps/eval` HTTP CLI.
import { runEvalCli } from './cli.ts';

process.exitCode = await runEvalCli(process.argv.slice(2));
