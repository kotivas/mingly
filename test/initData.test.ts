import { describe, expect, it } from 'vitest';
import { InitDataError, validateInitData } from '../src/auth/initData.js';
import { TEST_BOT_TOKEN, buildInitData } from './helpers/initData.js';

const NOW = 1_700_000_000;
const OPTS = { maxAgeSec: 86_400, nowSec: NOW };

// Produced by an independent Python implementation of the Telegram algorithm.
const PYTHON_VECTOR =
  'auth_date=1700000000&chat_instance=-123456789&chat_type=supergroup&start_param=AbC123_-xYz9&user=%7B%22id%22%3A42%2C%22first_name%22%3A%22Test%22%2C%22last_name%22%3A%22User%22%2C%22username%22%3A%22test_user%22%2C%22language_code%22%3A%22en%22%7D&hash=429d802eed6a78346504efad5da54920bf821892e38fc1e81c4b3913b1631131';

function codeOf(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    return err instanceof InitDataError ? err.code : `unexpected:${String(err)}`;
  }
  return undefined;
}

describe('validateInitData', () => {
  it('accepts a vector signed by an independent implementation', () => {
    const data = validateInitData(PYTHON_VECTOR, TEST_BOT_TOKEN, OPTS);
    expect(data.user).toEqual({
      id: 42,
      firstName: 'Test',
      lastName: 'User',
      username: 'test_user',
      languageCode: 'en',
      photoUrl: null,
      allowsWriteToPm: false,
    });
    expect(data.startParam).toBe('AbC123_-xYz9');
    expect(data.chatType).toBe('supergroup');
    expect(data.authDate).toBe(NOW);
  });

  it('reads whether the user allows the bot to write to them', () => {
    const user = { id: 42, first_name: 'Test' };
    const allowed = buildInitData({ authDate: NOW, user: { ...user, allows_write_to_pm: true } });
    expect(validateInitData(allowed, TEST_BOT_TOKEN, OPTS).user.allowsWriteToPm).toBe(true);
    // Anything but a literal true counts as not allowed.
    const odd = buildInitData({ authDate: NOW, user: { ...user, allows_write_to_pm: 'yes' } });
    expect(validateInitData(odd, TEST_BOT_TOKEN, OPTS).user.allowsWriteToPm).toBe(false);
  });

  it('accepts data produced by the test signer', () => {
    const raw = buildInitData({ authDate: NOW, startParam: 'room1' });
    expect(validateInitData(raw, TEST_BOT_TOKEN, OPTS).startParam).toBe('room1');
  });

  it('rejects a different bot token', () => {
    expect(codeOf(() => validateInitData(PYTHON_VECTOR, '999:OTHER', OPTS))).toBe('bad_hash');
  });

  it('rejects tampered fields', () => {
    const raw = PYTHON_VECTOR.replace('AbC123_-xYz9', 'AbC123_-xYz8');
    expect(codeOf(() => validateInitData(raw, TEST_BOT_TOKEN, OPTS))).toBe('bad_hash');

    const swapped = PYTHON_VECTOR.replace('%22id%22%3A42', '%22id%22%3A43');
    expect(codeOf(() => validateInitData(swapped, TEST_BOT_TOKEN, OPTS))).toBe('bad_hash');
  });

  it('rejects an extra unsigned field', () => {
    expect(codeOf(() => validateInitData(`${PYTHON_VECTOR}&foo=bar`, TEST_BOT_TOKEN, OPTS))).toBe(
      'bad_hash',
    );
  });

  it('rejects a missing or malformed hash', () => {
    const noHash = PYTHON_VECTOR.replace(/&hash=.*$/, '');
    expect(codeOf(() => validateInitData(noHash, TEST_BOT_TOKEN, OPTS))).toBe('malformed');
    expect(codeOf(() => validateInitData(`${noHash}&hash=zz`, TEST_BOT_TOKEN, OPTS))).toBe(
      'bad_hash',
    );
  });

  it('rejects duplicate keys', () => {
    expect(
      codeOf(() => validateInitData(`${PYTHON_VECTOR}&auth_date=1`, TEST_BOT_TOKEN, OPTS)),
    ).toBe('malformed');
  });

  it('rejects empty, oversized and non-string input', () => {
    expect(codeOf(() => validateInitData('', TEST_BOT_TOKEN, OPTS))).toBe('malformed');
    expect(codeOf(() => validateInitData('a'.repeat(9000), TEST_BOT_TOKEN, OPTS))).toBe('malformed');
    expect(codeOf(() => validateInitData(undefined as any, TEST_BOT_TOKEN, OPTS))).toBe('malformed');
  });

  it('rejects expired data and data from the future', () => {
    const old = buildInitData({ authDate: NOW - 86_401 });
    expect(codeOf(() => validateInitData(old, TEST_BOT_TOKEN, OPTS))).toBe('expired');

    const edge = buildInitData({ authDate: NOW - 86_400 });
    expect(codeOf(() => validateInitData(edge, TEST_BOT_TOKEN, OPTS))).toBeUndefined();

    const future = buildInitData({ authDate: NOW + 3600 });
    expect(codeOf(() => validateInitData(future, TEST_BOT_TOKEN, OPTS))).toBe('from_future');
  });

  it('rejects signed data with a bad user payload', () => {
    const cases: Array<Record<string, unknown> | null> = [
      null,
      { first_name: 'NoId' },
      { id: 'abc', first_name: 'X' },
      { id: -5, first_name: 'X' },
      { id: 1.5, first_name: 'X' },
      { id: 1 },
      { id: 1, first_name: '' },
    ];
    for (const user of cases) {
      const raw = buildInitData({ authDate: NOW, user });
      expect(codeOf(() => validateInitData(raw, TEST_BOT_TOKEN, OPTS))).toBe('bad_user');
    }
  });

  it('treats a missing start_param as null', () => {
    const raw = buildInitData({ authDate: NOW });
    expect(validateInitData(raw, TEST_BOT_TOKEN, OPTS).startParam).toBeNull();
  });
});
