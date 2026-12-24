import { databaseOptions } from './pbl-database.module';

describe('databaseOptions', () => {
  it('keeps idle connections open longer than the 10 s default of pg', () => {
    const { extra } = databaseOptions({ entities: [], migrations: [] }) as {
      extra?: { idleTimeoutMillis?: number; keepAlive?: boolean };
    };
    expect(extra).toEqual({ idleTimeoutMillis: 300_000, keepAlive: true });
  });
});
