import { BadRequestException } from '@nestjs/common';
import { TenantContext } from '@pbl/common';
import { InternalOrdersController } from './internal-orders.controller';

const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ID = '1a1a1a1a-1a1a-4a1a-8a1a-1a1a1a1a1a1a';

describe('InternalOrdersController cancel', () => {
  let seen: string | undefined;
  const orders = {
    cancelOrder: jest.fn(async () => {
      seen = TenantContext.current();
      return { id: ID, orderStatus: 'CANCELLED' };
    }),
  };
  const controller = new InternalOrdersController(orders as never, {} as never);

  beforeEach(() => {
    jest.clearAllMocks();
    seen = undefined;
  });

  it('cancels inside the tenant of X-Tenant-Id, for every branch', async () => {
    const dto = { reason: 'MARKETPLACE_CANCELLED' };
    await expect(
      controller.cancelOmnichannel(TENANT, ID, dto),
    ).resolves.toEqual({ id: ID, orderStatus: 'CANCELLED' });
    expect(orders.cancelOrder).toHaveBeenCalledWith(
      ID,
      '00000000-0000-0000-0000-000000000000',
      null,
      dto,
    );
    expect(seen).toBe(TENANT);
  });

  it.each([undefined, '', 'not-a-uuid'])(
    'refuses a missing or malformed tenant header (%p)',
    async (header) => {
      await expect(
        controller.cancelOmnichannel(header, ID, {}),
      ).rejects.toThrow(BadRequestException);
      expect(orders.cancelOrder).not.toHaveBeenCalled();
    },
  );
});
