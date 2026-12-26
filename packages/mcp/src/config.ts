/** The public deployment, asked unless `SIGNET_URL` names another. */
export const DEFAULT_SIGNET_URL = 'https://signet-web-pearl.vercel.app';

export interface Config {
  baseUrl: string;
  apiKey: string | undefined;
}

/** Reads `SIGNET_URL` and `SIGNET_API_KEY`. An empty value counts as unset. */
export function configFromEnv(env: Record<string, string | undefined>): Config {
  const baseUrl = env.SIGNET_URL?.trim() || DEFAULT_SIGNET_URL;
  if (!/^https?:$/.test(URL.canParse(baseUrl) ? new URL(baseUrl).protocol : '')) {
    throw new Error('SIGNET_URL must be an http(s) URL, e.g. ' + DEFAULT_SIGNET_URL);
  }
  return { baseUrl, apiKey: env.SIGNET_API_KEY?.trim() || undefined };
}
