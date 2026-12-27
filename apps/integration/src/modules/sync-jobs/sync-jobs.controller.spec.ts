import { SyncJobsController } from './sync-jobs.controller';

const CONNECTION_ID = '11111111-1111-4111-8111-111111111111';
const ctx = { tenantId: 'tenant-1', userId: 'user-1' } as never;

function setup() {
  const service = {
    enqueueSyncJob: jest
      .fn()
      .mockResolvedValue({ job: { id: 'job-1' }, deduplicated: false }),
  };
  const scope = { assertConnection: jest.fn().mockResolvedValue(undefined) };
  const controller = new SyncJobsController(service as never, scope as never);
  const keys = () =>
    service.enqueueSyncJob.mock.calls.map(([input]) => input.idempotencyKey);
  return { controller, keys };
}

describe('SyncJobsController order sync', () => {
  it('imports the same order again when asked again, so a later cancellation is read', async () => {
    const { controller, keys } = setup();
    const dto = { externalOrderId: '535548129380318' };
    await controller.triggerOrderSync(null, CONNECTION_ID, ctx, dto);
    await controller.triggerOrderSync(null, CONNECTION_ID, ctx, dto);
    expect(new Set(keys()).size).toBe(2);
  });

  it('keeps the idempotency key the caller sends', async () => {
    const { controller, keys } = setup();
    const dto = { externalOrderId: '535548129380318', idempotencyKey: 'k-1' };
    await controller.triggerOrderSync(null, CONNECTION_ID, ctx, dto);
    await controller.triggerOrderSync(null, CONNECTION_ID, ctx, dto);
    expect(keys()).toEqual(['k-1', 'k-1']);
  });
});
