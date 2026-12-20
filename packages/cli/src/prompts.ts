/**
 * Interactive prompt helpers built on @clack/prompts.
 *
 * All prompt UI and diagnostics go to stderr — stdout is reserved for
 * machine-readable data (docs/conventions.md §7).
 * Interactive prompts exit the process when the user cancels (Ctrl+C),
 * so call sites never see a cancel symbol.
 */
import * as p from "@clack/prompts";

const output = process.stderr;

export const intro = (title: string): void => p.intro(title, { output });

export const outro = (message: string): void => p.outro(message, { output });

export const note = (message: string, title?: string): void => p.note(message, title, { output });

export const log = {
  info: (message: string): void => p.log.info(message, { output }),
  success: (message: string): void => p.log.success(message, { output }),
  step: (message: string): void => p.log.step(message, { output }),
  warn: (message: string): void => p.log.warn(message, { output }),
  error: (message: string): void => p.log.error(message, { output }),
};

export const spinner = (): p.SpinnerResult => p.spinner({ output });

const exitOnCancel = <T>(result: T | typeof p.CANCEL_SYMBOL): T => {
  if (p.isCancel(result)) {
    p.cancel("Cancelled", { output });
    process.exit(1);
  }
  return result;
};

type WithoutCommon<T> = Omit<T, keyof p.CommonOptions>;

export const select = async <Value>(opts: WithoutCommon<p.SelectOptions<Value>>): Promise<Value> =>
  exitOnCancel(await p.select({ ...opts, output }));

export const confirm = async (opts: WithoutCommon<p.ConfirmOptions>): Promise<boolean> =>
  exitOnCancel(await p.confirm({ ...opts, output }));

export const password = async (opts: WithoutCommon<p.PasswordOptions>): Promise<string> =>
  exitOnCancel(await p.password({ ...opts, output }));

export const text = async (opts: WithoutCommon<p.TextOptions>): Promise<string> =>
  exitOnCancel(await p.text({ ...opts, output }));
