import { signInDays } from '../company/config.js';
import { secretFrom } from '../secret-file.js';
import { GoogleDirectory, MicrosoftDirectory, type WorkDirectory, type WorkProvider } from './directories.js';

/** Sign-in with the account of a company, on a server that is for everyone. */
export interface WorkOptions {
  directories: Partial<Record<WorkProvider, WorkDirectory>>;
  /** Days during which what the directory said of someone is taken as true, without asking it again. */
  days: number;
}

/** Reads the applications registered at Google and at Microsoft; undefined when there is none. */
export function workFromEnv(env: NodeJS.ProcessEnv): WorkOptions | undefined {
  const application = (name: string) => {
    const clientId = env[`AGENTECA_${name}_CLIENT_ID`]?.trim();
    const clientSecret = secretFrom(env, `AGENTECA_${name}_CLIENT_SECRET`);
    if (!clientId && !clientSecret) return undefined;
    if (!clientId || !clientSecret)
      throw new Error(
        `AGENTECA_${name}_CLIENT_ID and AGENTECA_${name}_CLIENT_SECRET (or its _FILE) go together`,
      );
    return { clientId, clientSecret };
  };
  const google = application('GOOGLE');
  const microsoft = application('MICROSOFT');
  if (!google && !microsoft) return undefined;
  return {
    days: signInDays(env),
    directories: {
      ...(google ? { google: new GoogleDirectory(google) } : {}),
      ...(microsoft ? { microsoft: new MicrosoftDirectory(microsoft) } : {}),
    },
  };
}
