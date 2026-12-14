import { WooCommerceProviderAdapter } from '../../providers/woocommerce/woocommerce.adapter';
import { WooCommerceConnectService } from './woocommerce-connect.service';

const dto = {
  siteUrl: 'https://shop.example.test',
  consumerKey: 'ck_new',
  consumerSecret: 'cs_new',
  branchId: 'branch-1',
};
const store = {
  homeUrl: 'https://shop.example.test',
  siteBase: 'https://shop.example.test',
  name: 'Shop',
};

describe('WooCommerceConnectService.connect', () => {
  const OLD_ENV = process.env.WOOCOMMERCE_WEBHOOK_BASE_URL;
  beforeAll(() => {
    process.env.WOOCOMMERCE_WEBHOOK_BASE_URL =
      'https://api.example.test/integration';
  });
  afterAll(() => {
    process.env.WOOCOMMERCE_WEBHOOK_BASE_URL = OLD_ENV;
  });

  function build(existing: unknown) {
    const connections = {
      findByShop: jest.fn().mockResolvedValue(existing),
      createConnection: jest
        .fn()
        .mockResolvedValue({
          id: 'new-id',
          connectionKey: 'ck_woocommerce_new',
        }),
      replaceCredentials: jest.fn().mockResolvedValue({ id: 'old-id' }),
      disconnectConnection: jest.fn().mockResolvedValue({}),
    };
    const woo = {
      verifyStore: jest.fn().mockResolvedValue(store),
      registerWebhooks: jest.fn().mockResolvedValue({ webhookIds: [1, 2, 3] }),
    };
    const service = new WooCommerceConnectService(
      connections as never,
      woo as never,
    );
    return { service, connections, woo };
  }

  it('creates a connection for a new store', async () => {
    const { service, connections, woo } = build(null);
    await service.connect('actor', dto as never);
    expect(connections.createConnection).toHaveBeenCalledTimes(1);
    expect(connections.replaceCredentials).not.toHaveBeenCalled();
    expect(woo.registerWebhooks).toHaveBeenCalledTimes(1);
  });

  it('updates the existing connection (new key or after a disconnect) instead of failing on the unique shop', async () => {
    const { service, connections, woo } = build({
      id: 'old-id',
      connectionKey: 'ck_woocommerce_old',
      status: 'DISCONNECTED',
    });
    const view = await service.connect('actor', dto as never);
    expect(view).toEqual({ id: 'old-id' });
    expect(connections.createConnection).not.toHaveBeenCalled();
    expect(woo.registerWebhooks).toHaveBeenCalledWith(
      expect.objectContaining({
        deliveryUrl:
          'https://api.example.test/integration/webhooks/v1/woocommerce/ck_woocommerce_old',
      }),
    );
    expect(connections.replaceCredentials).toHaveBeenCalledWith(
      'actor',
      'old-id',
      expect.objectContaining({
        accessToken: WooCommerceProviderAdapter.packCredentials({
          consumerKey: 'ck_new',
          consumerSecret: 'cs_new',
        }),
        branchId: 'branch-1',
      }),
    );
  });

  it('leaves the existing connection untouched when the store refuses the webhooks', async () => {
    const { service, connections, woo } = build({
      id: 'old-id',
      connectionKey: 'ck_woocommerce_old',
    });
    woo.registerWebhooks.mockRejectedValue(new Error('read-only key'));
    await expect(service.connect('actor', dto as never)).rejects.toThrow(
      'read-only key',
    );
    expect(connections.replaceCredentials).not.toHaveBeenCalled();
    expect(connections.disconnectConnection).not.toHaveBeenCalled();
  });
});
