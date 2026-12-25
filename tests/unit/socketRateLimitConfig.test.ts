/**
 * Validated configuration for per-connection socket budgets (#407).
 *
 * `env.ts` parses `process.env` once at import, so each case re-imports it
 * through a fresh module registry (same technique as env.schema.test.ts).
 */

describe('socket rate-limit configuration', () => {
  const ORIGINAL_ENV = process.env;

  const loadEnv = async (
    extra: Record<string, string | undefined>,
  ): Promise<(typeof import('../../src/config/env'))['default']> => {
    jest.resetModules();
    process.env = { ...ORIGINAL_ENV, NODE_ENV: 'test', ...extra };
    jest.spyOn(process, 'exit').mockImplementation((() => {
      throw new Error('process.exit called during env parse');
    }) as never);
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const mod = await import('../../src/config/env');
    return mod.default;
  };

  const RATE_LIMIT_VARS = {
    SOCKET_MAX_TOPICS_PER_CONNECTION: undefined,
    SOCKET_MAX_MESSAGES_PER_SECOND: undefined,
    SOCKET_MESSAGE_BURST: undefined,
    SOCKET_MAX_BACKLOG: undefined,
    SOCKET_RATE_LIMIT_EXEMPT_USER_IDS: undefined,
  };

  afterEach(() => {
    jest.restoreAllMocks();
  });

  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  it('applies documented defaults when unset or blank', async () => {
    const env = await loadEnv({ ...RATE_LIMIT_VARS, SOCKET_MAX_BACKLOG: '' });

    expect(env.SOCKET_MAX_TOPICS_PER_CONNECTION).toBe(50);
    expect(env.SOCKET_MAX_MESSAGES_PER_SECOND).toBe(20);
    expect(env.SOCKET_MESSAGE_BURST).toBe(40);
    expect(env.SOCKET_MAX_BACKLOG).toBe(1000);
    expect(env.SOCKET_RATE_LIMIT_EXEMPT_USER_IDS).toEqual([]);
  });

  it('parses the exemption whitelist as a trimmed list of ObjectIds', async () => {
    const env = await loadEnv({
      SOCKET_RATE_LIMIT_EXEMPT_USER_IDS: ' 64b7f0c2a1b2c3d4e5f60718 ,64B7F0C2A1B2C3D4E5F60719,, ',
    });

    expect(env.SOCKET_RATE_LIMIT_EXEMPT_USER_IDS).toEqual([
      '64b7f0c2a1b2c3d4e5f60718',
      '64B7F0C2A1B2C3D4E5F60719',
    ]);
  });

  it.each([
    ['SOCKET_MAX_TOPICS_PER_CONNECTION', '0'],
    ['SOCKET_MAX_TOPICS_PER_CONNECTION', '1001'],
    ['SOCKET_MAX_MESSAGES_PER_SECOND', '2.5'],
    ['SOCKET_MESSAGE_BURST', 'lots'],
    ['SOCKET_MAX_BACKLOG', '-1'],
    ['SOCKET_RATE_LIMIT_EXEMPT_USER_IDS', 'svc-indexer'],
    ['SOCKET_RATE_LIMIT_EXEMPT_USER_IDS', '64b7f0c2a1b2c3d4e5f60718,not-an-id'],
  ])('rejects %s=%p at startup', async (name, value) => {
    await expect(loadEnv({ [name]: value })).rejects.toThrow('process.exit called');
  });

  it('falls back to the reconnect-replay defaults when those settings are blank', async () => {
    const env = await loadEnv({ SOCKET_REPLAY_MAX_BATCH: '', SOCKET_REPLAY_CURSOR_TTL_MS: ' ' });

    expect(env.SOCKET_REPLAY_MAX_BATCH).toBe(100);
    expect(env.SOCKET_REPLAY_CURSOR_TTL_MS).toBe(24 * 60 * 60 * 1000);
  });

  it('rejects a burst lower than the sustained rate', async () => {
    await expect(
      loadEnv({ SOCKET_MAX_MESSAGES_PER_SECOND: '30', SOCKET_MESSAGE_BURST: '10' }),
    ).rejects.toThrow('process.exit called');
  });
});
