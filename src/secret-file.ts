import { readFileSync } from 'node:fs';

/** A secret of the settings: `<name>_FILE` reads it in a file, `<name>` gives it. */
export function secretFrom(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const file = env[`${name}_FILE`]?.trim();
  return (file ? readFileSync(file, 'utf8') : env[name])?.trim() || undefined;
}
