import { createHmac } from 'node:crypto';

export const TEST_BOT_TOKEN = '123456:TEST-TOKEN';

export interface BuildOptions {
  botToken?: string;
  user?: Record<string, unknown> | null;
  authDate?: number;
  startParam?: string | null;
  extra?: Record<string, string>;
}

/** Build a correctly signed initData string (test-side signer). */
export function buildInitData(opts: BuildOptions = {}): string {
  const fields: Record<string, string> = { ...opts.extra };
  fields.auth_date = String(opts.authDate ?? Math.floor(Date.now() / 1000));
  if (opts.user !== null) {
    fields.user = JSON.stringify(opts.user ?? { id: 42, first_name: 'Test', last_name: 'User' });
  }
  if (opts.startParam !== null && opts.startParam !== undefined) {
    fields.start_param = opts.startParam;
  }

  const dcs = Object.keys(fields)
    .sort()
    .map((k) => `${k}=${fields[k]}`)
    .join('\n');
  const secret = createHmac('sha256', 'WebAppData')
    .update(opts.botToken ?? TEST_BOT_TOKEN)
    .digest();
  const hash = createHmac('sha256', secret).update(dcs).digest('hex');

  return new URLSearchParams({ ...fields, hash }).toString();
}
