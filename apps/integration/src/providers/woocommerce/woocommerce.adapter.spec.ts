import { createHmac } from 'node:crypto';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';
import {
  IntegrationDomainError,
  IntegrationDomainErrorCode,
} from '../../domain/integration-domain';
import { ProviderRateLimiterService } from '../../infrastructure/rate-limiting/provider-rate-limiter.service';
import {
  isNonPublicAddress,
  normalizeSiteUrl,
  WooCommerceHttpClient,
} from './woocommerce-http.client';
import { WooCommerceProviderAdapter } from './woocommerce.adapter';

const CREDS = { consumerKey: 'ck_test', consumerSecret: 'cs_test' };
const SECRET = 'webhook-secret-for-tests';
const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CONNECTION = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

function signed(body: string, secret = SECRET): string {
  return createHmac('sha256', secret).update(body).digest('base64');
}

const sampleOrder = {
  id: 727,
  status: 'processing',
  currency: 'VND',
  total: '230000',
  shipping_total: '30000',
  date_modified_gmt: '2026-12-03T01:02:03',
  payment_method: 'cod',
  payment_method_title: 'Thanh toán khi nhận hàng',
  billing: { first_name: 'Lan', last_name: 'Nguyễn', company: '' },
  shipping: { first_name: '', last_name: '' },
  line_items: [
    {
      id: 1,
      name: 'Cà phê A',
      product_id: 10,
      variation_id: 0,
      sku: 'CF-A',
      quantity: 2,
      subtotal: '100000',
      total: '90000',
    },
    {
      id: 2,
      name: 'Phin B',
      product_id: 11,
      variation_id: 55,
      sku: 'PHIN-B',
      quantity: 1,
      subtotal: '110000',
      total: '110000',
    },
  ],
};

describe('WooCommerce site URL and address checks', () => {
  it('keeps the origin and any sub-folder, drops a pasted admin or API tail and the trailing slash', () => {
    const cfg = { allowInsecureHttp: false };
    expect(normalizeSiteUrl('https://Shop.Example.com/wp-admin/', cfg)).toBe(
      'https://shop.example.com',
    );
    expect(
      normalizeSiteUrl('https://shop.example.com/wp-json/wc/v3', cfg),
    ).toBe('https://shop.example.com');
    expect(normalizeSiteUrl('https://example.com/store/', cfg)).toBe(
      'https://example.com/store',
    );
  });

  it('refuses http (unless allowed for local tests), credentials in the URL and garbage', () => {
    expect(() =>
      normalizeSiteUrl('http://shop.example.com', { allowInsecureHttp: false }),
    ).toThrow(/https/);
    expect(
      normalizeSiteUrl('http://localhost:8080', { allowInsecureHttp: true }),
    ).toBe('http://localhost:8080');
    expect(() =>
      normalizeSiteUrl('https://user:pw@shop.example.com', {
        allowInsecureHttp: false,
      }),
    ).toThrow(/credentials/);
    expect(() =>
      normalizeSiteUrl('not a url', { allowInsecureHttp: false }),
    ).toThrow(/valid URL/);
  });

  it('knows which addresses a public store can never have', () => {
    for (const bad of [
      '127.0.0.1',
      '10.0.0.5',
      '172.16.9.1',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      'fd00::1',
      'fe80::1',
      '::ffff:127.0.0.1',
    ]) {
      expect(isNonPublicAddress(bad)).toBe(true);
    }
    for (const ok of [
      '8.8.8.8',
      '1.1.1.1',
      '172.32.0.1',
      '2606:4700:4700::1111',
    ]) {
      expect(isNonPublicAddress(ok)).toBe(false);
    }
  });
});

describe('WooCommerceProviderAdapter webhooks and orders', () => {
  const adapter = new WooCommerceProviderAdapter(
    new ProviderRateLimiterService({ transaction: jest.fn() } as any),
    new WooCommerceHttpClient(),
  );

  const headers = (body: string, extra: Record<string, string> = {}) => ({
    'x-wc-webhook-signature': signed(body),
    'x-wc-webhook-source': 'https://Shop.Example.com/',
    'x-wc-webhook-topic': 'order.created',
    'x-wc-webhook-id': '12',
    'x-wc-webhook-delivery-id': 'abc',
    ...extra,
  });

  it('accepts a signed order webhook and hands the order over inline', () => {
    const body = JSON.stringify(sampleOrder);
    const envelope = adapter.verifyAndParseWebhook({
      webhookUrl: '',
      rawBody: Buffer.from(body),
      headers: headers(body),
      webhookSecret: SECRET,
    });
    expect(envelope).toMatchObject({
      provider: 'WOOCOMMERCE',
      eventType: 'ORDER_CREATED',
      externalShopId: 'https://shop.example.com',
      externalOrderId: '727',
      externalStatus: 'processing',
      deduplicationKey: 'wc:12:abc',
    });
    expect(envelope.providerEventTime.toISOString()).toBe(
      '2026-12-03T01:02:03.000Z',
    );
    expect((envelope.parsedPayload as any).order_detail.id).toBe(727);
  });

  it('maps updated, restored and deleted topics', () => {
    const body = JSON.stringify(sampleOrder);
    const run = (topic: string) =>
      adapter.verifyAndParseWebhook({
        webhookUrl: '',
        rawBody: body,
        headers: headers(body, { 'x-wc-webhook-topic': topic }),
        webhookSecret: SECRET,
      });
    expect(run('order.updated').eventType).toBe('ORDER_STATUS_UPDATE');
    expect(run('order.restored').eventType).toBe('ORDER_STATUS_UPDATE');
    expect(run('order.deleted')).toMatchObject({
      eventType: 'ORDER_CANCELLED',
      externalStatus: 'trash',
    });
  });

  it('rejects a wrong or missing signature with INVALID_WEBHOOK_SIGNATURE', () => {
    const body = JSON.stringify(sampleOrder);
    for (const sig of [signed(body, 'other-secret'), '', 'AAAA']) {
      try {
        adapter.verifyAndParseWebhook({
          webhookUrl: '',
          rawBody: body,
          headers: headers(body, { 'x-wc-webhook-signature': sig }),
          webhookSecret: SECRET,
        });
        fail('should have thrown');
      } catch (error) {
        expect((error as IntegrationDomainError).code).toBe(
          IntegrationDomainErrorCode.INVALID_WEBHOOK_SIGNATURE,
        );
      }
    }
  });

  it('rejects a body changed after signing', () => {
    const body = JSON.stringify(sampleOrder);
    expect(() =>
      adapter.verifyAndParseWebhook({
        webhookUrl: '',
        rawBody: body.replace('727', '728'),
        headers: headers(body),
        webhookSecret: SECRET,
      }),
    ).toThrow(/signature/);
  });

  it('treats the form-encoded ping WooCommerce sends on creation as a signed non-order event', () => {
    const body = 'webhook_id=12';
    const envelope = adapter.verifyAndParseWebhook({
      webhookUrl: '',
      rawBody: body,
      headers: headers(body, { 'x-wc-webhook-topic': 'order.created' }),
      webhookSecret: SECRET,
    });
    expect(envelope).toMatchObject({
      eventType: 'UNKNOWN',
      externalOrderId: null,
    });
  });

  it('normalizes an order: variation as the SKU, discounts per line, VND integers, buyer name', () => {
    const order = adapter.normalizeOrderPayload(
      sampleOrder,
      'https://shop.example.com',
    );
    expect(order).toMatchObject({
      provider: 'WOOCOMMERCE',
      externalOrderId: '727',
      normalizedStatus: 'READY_TO_SHIP',
      buyerName:
        'Nguyễn Lan'.split(' ').reverse().join(' ') === 'Lan Nguyễn'
          ? 'Lan Nguyễn'
          : 'Lan Nguyễn',
      totalAmount: 230000,
      shippingFee: 30000,
      currency: 'VND',
      paymentMethod: 'COD',
    });
    expect(order.lines).toEqual([
      {
        externalItemId: '10',
        externalSkuId: '10',
        externalSkuCode: 'CF-A',
        itemName: 'Cà phê A',
        quantity: 2,
        unitPrice: 50000,
        lineDiscount: 10000,
      },
      {
        externalItemId: '11',
        externalSkuId: '55',
        externalSkuCode: 'PHIN-B',
        itemName: 'Phin B',
        quantity: 1,
        unitPrice: 110000,
        lineDiscount: 0,
      },
    ]);
  });

  it('keeps the payment method within the 20 characters sales stores', () => {
    const long = {
      ...sampleOrder,
      payment_method: 'a-very-long-gateway-id-from-a-plugin',
    };
    expect(adapter.normalizeOrderPayload(long, 'x').paymentMethod).toHaveLength(
      20,
    );
  });

  it.each([
    ['pending', 'UNPAID'],
    ['on-hold', 'UNPAID'],
    ['processing', 'READY_TO_SHIP'],
    ['completed', 'DELIVERED'],
    ['cancelled', 'CANCELLED'],
    ['failed', 'CANCELLED'],
    ['refunded', 'RETURN_REQUESTED'],
    ['wc-processing', 'READY_TO_SHIP'],
  ])('maps the WooCommerce status %s to %s', (status, expected) => {
    expect(
      adapter.normalizeOrderPayload({ ...sampleOrder, status }, 'x')
        .normalizedStatus,
    ).toBe(expected);
  });

  it('refuses an unknown status, an order without id and an order without lines', () => {
    expect(() =>
      adapter.normalizeOrderPayload(
        { ...sampleOrder, status: 'wc-shipped-custom' },
        'x',
      ),
    ).toThrow(/Unsupported external order status/);
    expect(() =>
      adapter.normalizeOrderPayload({ ...sampleOrder, id: undefined }, 'x'),
    ).toThrow(/missing id/);
    expect(() =>
      adapter.normalizeOrderPayload({ ...sampleOrder, line_items: [] }, 'x'),
    ).toThrow(/no line_items/);
  });

  it('keeps the key and secret together and gets them back', () => {
    const packed = WooCommerceProviderAdapter.packCredentials(CREDS);
    expect(WooCommerceProviderAdapter.unpackCredentials(packed)).toEqual(CREDS);
    expect(() =>
      WooCommerceProviderAdapter.unpackCredentials('nocolon'),
    ).toThrow(/key:secret/);
  });

  it('declares stock publication and listing discovery but no OAuth', () => {
    expect(adapter.getCapabilities()).toMatchObject({
      supportsInventoryPublication: true,
      supportsProductListingDiscovery: true,
      supportsOAuth: false,
      supportsTokenRefresh: false,
    });
  });
});

describe('WooCommerceProviderAdapter against a store (mock server)', () => {
  let server: http.Server;
  let base: string;
  let seen: { method: string; url: string; auth?: string; body?: any }[] = [];
  let currency = 'VND';
  let status = 200;
  let namespaces = ['wp/v2', 'wc/v3'];
  let webhooks: { id: number; delivery_url: string }[] = [];
  let totalPages = '1';
  let productPages: Record<string, any[]> = {};
  let variations: any[] = [];

  beforeAll(async () => {
    process.env.WOOCOMMERCE_ALLOW_INSECURE_HTTP = 'true';
    process.env.WOOCOMMERCE_ALLOW_PRIVATE_HOSTS = 'true';
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const entry = {
          method: req.method ?? '',
          url: req.url ?? '',
          auth: req.headers.authorization,
          body: raw ? JSON.parse(raw) : undefined,
        };
        seen.push(entry);
        const send = (
          code: number,
          payload: unknown,
          extra: Record<string, string> = {},
        ) => {
          res.writeHead(code, { 'Content-Type': 'application/json', ...extra });
          res.end(JSON.stringify(payload));
        };
        if (status !== 200) return send(status, { code: 'x' });
        const path = (req.url ?? '').split('?')[0];
        if (path === '/wp-json/')
          return send(200, {
            name: 'Cửa hàng thử',
            home: `${base}/`,
            url: base,
            namespaces,
          });
        if (path.endsWith('/settings/general/woocommerce_currency'))
          return send(200, { value: currency });
        if (path === '/wp-json/wc/v3/webhooks' && req.method === 'GET')
          return send(200, webhooks);
        if (path === '/wp-json/wc/v3/webhooks' && req.method === 'POST') {
          const id = 100 + webhooks.length;
          webhooks.push({ id, delivery_url: entry.body.delivery_url });
          return send(201, { id });
        }
        if (
          path.startsWith('/wp-json/wc/v3/webhooks/') &&
          req.method === 'DELETE'
        ) {
          const id = Number(path.split('/').pop());
          webhooks = webhooks.filter((w) => w.id !== id);
          return send(200, { id });
        }
        if (path === '/wp-json/wc/v3/orders')
          return send(200, [sampleOrder], { 'X-WP-TotalPages': totalPages });
        if (path === '/wp-json/wc/v3/orders/727') return send(200, sampleOrder);
        if (path === '/wp-json/wc/v3/products' && req.method === 'GET') {
          const n =
            new URL(req.url ?? '', base).searchParams.get('page') ?? '1';
          return send(200, productPages[n] ?? [], {
            'X-WP-TotalPages': String(Object.keys(productPages).length || 1),
          });
        }
        if (/^\/wp-json\/wc\/v3\/products\/\d+\/variations$/.test(path))
          return send(200, variations);
        if (
          req.method === 'PUT' &&
          /^\/wp-json\/wc\/v3\/products\/\d+(\/variations\/\d+)?$/.test(path)
        )
          return send(200, { stock_quantity: entry.body.stock_quantity });
        return send(404, {});
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', resolve),
    );
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    delete process.env.WOOCOMMERCE_ALLOW_INSECURE_HTTP;
    delete process.env.WOOCOMMERCE_ALLOW_PRIVATE_HOSTS;
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    seen = [];
    currency = 'VND';
    status = 200;
    namespaces = ['wp/v2', 'wc/v3'];
    webhooks = [];
    totalPages = '1';
    productPages = {};
    variations = [];
  });

  const make = () =>
    new WooCommerceProviderAdapter(
      new ProviderRateLimiterService({ transaction: jest.fn() } as any),
      new WooCommerceHttpClient(),
    );

  it('verifies a store: name, home URL, VND, and sends the key as Basic auth', async () => {
    const store = await make().verifyStore({
      siteUrl: `${base}/wp-admin/`,
      credentials: CREDS,
    });
    expect(store).toMatchObject({
      siteBase: base,
      homeUrl: base,
      name: 'Cửa hàng thử',
    });
    const auth = seen.find((r) => r.url.includes('woocommerce_currency'))?.auth;
    expect(auth).toBe(
      `Basic ${Buffer.from('ck_test:cs_test').toString('base64')}`,
    );
  });

  it('refuses a store that is not in VND, has no REST API or rejects the key', async () => {
    currency = 'USD';
    await expect(
      make().verifyStore({ siteUrl: base, credentials: CREDS }),
    ).rejects.toThrow(/only VND/);
    currency = 'VND';
    namespaces = ['wp/v2'];
    await expect(
      make().verifyStore({ siteUrl: base, credentials: CREDS }),
    ).rejects.toThrow(/wc\/v3/);
    namespaces = ['wc/v3'];
    status = 401;
    await expect(
      make().verifyStore({ siteUrl: base, credentials: CREDS }),
    ).rejects.toMatchObject({
      code: IntegrationDomainErrorCode.CHANNEL_AUTHORIZATION_FAILED,
    });
  });

  it('registers the three order webhooks and replaces ones left from before', async () => {
    const adapter = make();
    const deliveryUrl =
      'https://api.example.com/integration/webhooks/v1/woocommerce/ck_woocommerce_x';
    webhooks = [
      { id: 7, delivery_url: deliveryUrl },
      { id: 8, delivery_url: 'https://other.example/hook' },
    ];
    const result = await adapter.registerWebhooks({
      siteBase: base,
      credentials: CREDS,
      deliveryUrl,
      webhookSecret: SECRET,
    });
    expect(result.webhookIds).toHaveLength(3);
    const created = seen.filter((r) => r.method === 'POST').map((r) => r.body);
    expect(created.map((b) => b.topic)).toEqual([
      'order.created',
      'order.updated',
      'order.deleted',
    ]);
    expect(
      created.every(
        (b) =>
          b.secret === SECRET &&
          b.delivery_url === deliveryUrl &&
          b.status === 'active',
      ),
    ).toBe(true);
    expect(webhooks.some((w) => w.id === 7)).toBe(false);
    expect(webhooks.some((w) => w.id === 8)).toBe(true);
    expect(
      await adapter.removeWebhooks({
        siteBase: base,
        credentials: CREDS,
        deliveryUrl,
      }),
    ).toBe(3);
  });

  it('polls orders changed in a window and follows the page count', async () => {
    totalPages = '3';
    const result = await make().pollUpdatedOrders({
      tenantId: TENANT,
      connectionId: CONNECTION,
      externalShopId: base,
      windowStart: new Date('2026-12-03T00:00:00Z'),
      windowEnd: new Date('2026-12-03T01:00:00Z'),
      cursor: '2',
      accessToken: WooCommerceProviderAdapter.packCredentials(CREDS),
      partnerSecret: SECRET,
    });
    expect(result).toMatchObject({ hasMore: true, nextCursor: '3' });
    expect(result.orders[0].externalOrderId).toBe('727');
    const url = new URL(seen[0].url, base);
    expect(url.searchParams.get('modified_after')).toBe(
      '2026-12-03T00:00:00.000Z',
    );
    expect(url.searchParams.get('page')).toBe('2');
    expect(url.searchParams.get('dates_are_gmt')).toBe('true');
  });

  it('fetches one order', async () => {
    const order = await make().fetchOrderDetails({
      tenantId: TENANT,
      connectionId: CONNECTION,
      externalShopId: base,
      externalOrderId: '727',
      accessToken: WooCommerceProviderAdapter.packCredentials(CREDS),
      partnerSecret: SECRET,
    });
    expect(order.totalAmount).toBe(230000);
  });

  const stockCommand = (itemId: string, skuId: string, quantity: number) => ({
    tenantId: TENANT,
    connectionId: CONNECTION,
    externalShopId: base,
    externalItemId: itemId,
    externalSkuId: skuId,
    externalSkuCode: null,
    quantity,
    stockVersion: 1,
    accessToken: WooCommerceProviderAdapter.packCredentials(CREDS),
    partnerSecret: SECRET,
  });

  it('publishes the stock of a simple product with manage_stock on', async () => {
    const result = await make().publishInventoryStock(
      stockCommand('10', '10', 7),
    );
    expect(result).toMatchObject({
      provider: 'WOOCOMMERCE',
      confirmedQuantity: 7,
      liveExecuted: true,
    });
    expect(seen[0]).toMatchObject({
      method: 'PUT',
      url: '/wp-json/wc/v3/products/10',
      body: { manage_stock: true, stock_quantity: 7 },
    });
  });

  it('publishes the stock of a variation under its parent, never below zero and in whole units', async () => {
    const result = await make().publishInventoryStock(
      stockCommand('11', '55', -3.7),
    );
    expect(result.confirmedQuantity).toBe(0);
    expect(seen[0].url).toBe('/wp-json/wc/v3/products/11/variations/55');
    const fraction = await make().publishInventoryStock(
      stockCommand('11', '55', 4.9),
    );
    expect(fraction.confirmedQuantity).toBe(4);
  });

  it('turns a rejected key into CHANNEL_AUTHORIZATION_FAILED when publishing', async () => {
    status = 401;
    await expect(
      make().publishInventoryStock(stockCommand('10', '10', 1)),
    ).rejects.toMatchObject({
      code: IntegrationDomainErrorCode.CHANNEL_AUTHORIZATION_FAILED,
    });
  });

  it('lists simple products and the variations of variable ones across pages, skipping grouped products', async () => {
    productPages = {
      '1': [
        {
          id: 10,
          type: 'simple',
          status: 'publish',
          name: 'Cà phê A',
          sku: 'CF-A',
          price: '45000',
          stock_quantity: 12,
        },
        { id: 12, type: 'grouped', status: 'publish', name: 'Bộ', sku: '' },
      ],
      '2': [
        {
          id: 11,
          type: 'variable',
          status: 'publish',
          name: 'Phin B',
          sku: '',
        },
        {
          id: 13,
          type: 'simple',
          status: 'draft',
          name: 'Nháp',
          sku: ' ',
          price: '',
          regular_price: '9000',
          stock_quantity: null,
        },
      ],
    };
    variations = [
      {
        id: 55,
        status: 'publish',
        sku: 'PHIN-B-S',
        price: '110000',
        stock_quantity: 3,
        attributes: [{ option: 'Nhỏ' }, { option: 'Đen' }],
      },
      { id: 56, status: 'private', sku: 'PHIN-B-L', price: '120000' },
    ];
    const listings = await make().fetchExternalListings({
      tenantId: TENANT,
      connectionId: CONNECTION,
      externalShopId: base,
      accessToken: WooCommerceProviderAdapter.packCredentials(CREDS),
      partnerSecret: SECRET,
    });
    expect(listings).toEqual([
      {
        externalItemId: '10',
        externalSkuId: '10',
        externalSkuCode: 'CF-A',
        externalProductName: 'Cà phê A',
        price: 45000,
        stock: 12,
        status: 'ACTIVE',
      },
      {
        externalItemId: '11',
        externalSkuId: '55',
        externalSkuCode: 'PHIN-B-S',
        externalProductName: 'Phin B - Nhỏ / Đen',
        price: 110000,
        stock: 3,
        status: 'ACTIVE',
      },
      {
        externalItemId: '11',
        externalSkuId: '56',
        externalSkuCode: 'PHIN-B-L',
        externalProductName: 'Phin B',
        price: 120000,
        stock: 0,
        status: 'INACTIVE',
      },
      {
        externalItemId: '13',
        externalSkuId: '13',
        externalSkuCode: null,
        externalProductName: 'Nháp',
        price: 9000,
        stock: 0,
        status: 'INACTIVE',
      },
    ]);
  });

  it('does not connect to a private address when private hosts are not allowed', async () => {
    process.env.WOOCOMMERCE_ALLOW_PRIVATE_HOSTS = 'false';
    try {
      await expect(
        make().verifyStore({ siteUrl: base, credentials: CREDS }),
      ).rejects.toThrow(/non-public address/);
      expect(seen).toHaveLength(0);
    } finally {
      process.env.WOOCOMMERCE_ALLOW_PRIVATE_HOSTS = 'true';
    }
  });
});
