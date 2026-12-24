import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import 'reflect-metadata';
import {
  ConnectWooCommerceDto,
  CreateChannelConnectionDto,
} from './connections.dto';

const BRANCH = '11111111-1111-4111-8111-111111111111';
const WAREHOUSE = '22222222-2222-4222-8222-222222222222';

const invalidProperties = async (dto: object) =>
  (await validate(dto)).map((error) => error.property);

describe('channel connection DTOs require a warehouse', () => {
  const cases = [
    ['LAZADA', CreateChannelConnectionDto, { provider: 'LAZADA' }],
    [
      'WooCommerce',
      ConnectWooCommerceDto,
      {
        siteUrl: 'https://shop.example.com',
        consumerKey: 'ck_test',
        consumerSecret: 'cs_test',
      },
    ],
  ] as const;

  it.each(cases)('%s: rejects a missing warehouse', async (_n, Dto, body) => {
    const dto = plainToInstance(Dto as new () => object, {
      ...body,
      branchId: BRANCH,
    });
    expect(await invalidProperties(dto)).toEqual(['warehouseId']);
  });

  it.each(cases)('%s: accepts a warehouse', async (_n, Dto, body) => {
    const dto = plainToInstance(Dto as new () => object, {
      ...body,
      branchId: BRANCH,
      warehouseId: WAREHOUSE,
    });
    expect(await invalidProperties(dto)).toEqual([]);
  });
});
