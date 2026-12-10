import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runtimeModeSchema, type RuntimeMode } from '@cc-desk-tunnel/protocol';
import { phrase } from '@cc-desk-tunnel/i18n';
import { DomainError } from './errors.ts';
import { replaceFile } from './replace-file.ts';

// A missing setting takes the service's default (TUI for the service itself, SDK where it is not
// configured, as in tests). Failing to read a saved setting must not send turns through a runtime
// the user did not choose.
const path = (directory: string) => join(directory, 'runtime.json');
export function readRuntime(directory: string, fallback: RuntimeMode = 'sdk'): RuntimeMode {
  try {
    return runtimeModeSchema.parse(JSON.parse(readFileSync(path(directory), 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return fallback;
    throw error;
  }
}

export function writeRuntime(directory: string, runtime: RuntimeMode) {
  replaceFile(path(directory), JSON.stringify(runtime) + '\n');
}

// A TUI send has exactly one destination and has to be allowed before touching its terminal.
export function checkTurnRuntime(
  runtime: RuntimeMode,
  { browser, acp, sdkRun }: { browser: boolean; acp: boolean; sdkRun: boolean },
) {
  if (runtime === 'sdk') return;
  if (browser) throw new DomainError('runtime_browser', phrase('service:runtime.browser'));
  if (acp) throw new DomainError('runtime_acp', phrase('service:runtime.acp'));
  if (sdkRun) throw new DomainError('runtime_switching', phrase('service:runtime.switching'));
}
