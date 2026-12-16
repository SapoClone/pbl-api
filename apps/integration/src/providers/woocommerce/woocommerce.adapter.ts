import { Injectable } from '@nestjs/common';
import {
  createHash,
  createHmac,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { roundVnd } from '../../common/money';
import {
  IntegrationDomainError,
  IntegrationDomainErrorCode,
  normalizeProviderOrderStatus,
} from '../../domain/integration-domain';
import { ProviderRateLimiterService } from '../../infrastructure/rate-limiting/provider-rate-limiter.service';
import type {
  ExternalProductListingVariation,
  InventoryPublicationCommand,
  InventoryPublicationResult,
  MarketplaceProviderAdapter,
  NormalizedExternalOrder,
  NormalizedExternalOrderLine,
  NormalizedWebhookEnvelope,
  OAuthAuthorizationUrlResult,
  ProviderCapabilityDeclaration,
  TokenExchangeResult,
} from '../contracts/provider.contracts';
import {
  normalizeSiteUrl,
  WooCommerceCredentials,
  WooCommerceHttpClient,
} from './woocommerce-http.client';

const WEBHOOK_TOPICS = ['order.created', 'order.updated', 'order.deleted'];
const WEBHOOK_NAME_PREFIX = 'PBL Sapo Clone';
/** 100 products a page: a store with more than 5,000 products is listed up to there */
const MAX_LISTING_PAGES = 50;

type RawOrder = Record<string, any>;

/**
 * WooCommerce as a channel. There is no OAuth: the store owner makes a REST API key (Read/Write) in WooCommerce and the
 * connection keeps `consumerKey:consumerSecret` as its encrypted access token. Orders arrive by webhook (WooCommerce
 * signs the body with a secret we choose and register ourselves) and by polling `modified_after`. Stock is published
 * back with a PUT on the product or variation, and the store's products are listed to find SKUs to map. Prices are not
 * published back.
 */
@Injectable()
export class WooCommerceProviderAdapter implements MarketplaceProviderAdapter {
  readonly provider = 'WOOCOMMERCE' as const;

  constructor(
    private readonly rateLimiter: ProviderRateLimiterService,
    private readonly http: WooCommerceHttpClient,
  ) {}

  getCapabilities(): ProviderCapabilityDeclaration {
    return {
      provider: 'WOOCOMMERCE',
      apiVersion: 'wc/v3',
      supportsOAuth: false,
      supportsTokenRefresh: false,
      supportsWebhookSignatureVerification: true,
      supportsIncrementalOrderPolling: true,
      supportsBatchOrderFetch: false,
      supportsInventoryPublication: true,
      supportsProductListingDiscovery: true,
      liveCredentialsConfigured: true,
    };
  }

  // ----- connecting a store (no OAuth) -----

  /** The consumer key and secret travel in one encrypted value, `key:secret` */
  static packCredentials(creds: WooCommerceCredentials): string {
    return `${creds.consumerKey}:${creds.consumerSecret}`;
  }

  static unpackCredentials(packed: string): WooCommerceCredentials {
    const at = packed.indexOf(':');
    if (at <= 0 || at === packed.length - 1) {
      throw new IntegrationDomainError(
        IntegrationDomainErrorCode.CHANNEL_AUTHORIZATION_FAILED,
        'WooCommerce credentials are not stored as key:secret',
        401,
      );
    }
    return {
      consumerKey: packed.slice(0, at),
      consumerSecret: packed.slice(at + 1),
    };
  }

  normalizeSiteUrl(input: string): string {
    return normalizeSiteUrl(input, this.http.config);
  }

  /**
   * Proves the store is reachable and the key works, and returns the canonical home URL (what WooCommerce puts in the
   * webhook `X-WC-Webhook-Source` header), the store name and its currency. Only VND is accepted: amounts are whole VND.
   */
  async verifyStore(params: {
    siteUrl: string;
    credentials: WooCommerceCredentials;
  }): Promise<{ siteBase: string; homeUrl: string; name: string }> {
    const siteBase = this.normalizeSiteUrl(params.siteUrl);
    const root = await this.http.requestOk({
      siteBase,
      credentials: params.credentials,
      path: '/wp-json/',
    });
    const info = (root.body ?? {}) as {
      name?: string;
      home?: string;
      url?: string;
      namespaces?: string[];
    };
    if (!Array.isArray(info.namespaces) || !info.namespaces.includes('wc/v3')) {
      throw new IntegrationDomainError(
        IntegrationDomainErrorCode.PROVIDER_UNAVAILABLE,
        'The site does not expose the WooCommerce REST API (wc/v3)',
        422,
      );
    }
    const currency = await this.http.requestOk({
      siteBase,
      credentials: params.credentials,
      path: '/wp-json/wc/v3/settings/general/woocommerce_currency',
    });
    const code = String((currency.body as { value?: string })?.value ?? '');
    if (code !== 'VND') {
      throw new IntegrationDomainError(
        IntegrationDomainErrorCode.VALIDATION_ERROR,
        `The store currency is ${code || 'unknown'}; only VND stores can be connected`,
        422,
      );
    }
    return {
      siteBase,
      homeUrl: normalizeSiteUrl(info.home ?? info.url ?? siteBase, {
        allowInsecureHttp: this.http.config.allowInsecureHttp,
      }),
      name: String(info.name ?? '').trim(),
    };
  }

  /** Registers the three order webhooks pointing at `deliveryUrl`, replacing any left from an earlier connection of ours */
  async registerWebhooks(params: {
    siteBase: string;
    credentials: WooCommerceCredentials;
    deliveryUrl: string;
    webhookSecret: string;
  }): Promise<{ webhookIds: number[] }> {
    await this.removeWebhooks(params);
    // WooCommerce pings the delivery URL while it creates each webhook (about 3 s each on a slow host), so the three
    // are created at once: one after the other they would outlast the gateway's timeout
    const webhookIds = await Promise.all(
      WEBHOOK_TOPICS.map(async (topic) => {
        const created = await this.http.requestOk({
          siteBase: params.siteBase,
          credentials: params.credentials,
          path: '/wp-json/wc/v3/webhooks',
          method: 'POST',
          body: {
            name: `${WEBHOOK_NAME_PREFIX} - ${topic}`,
            topic,
            delivery_url: params.deliveryUrl,
            secret: params.webhookSecret,
            status: 'active',
          },
        });
        return Number((created.body as { id?: number })?.id);
      }),
    );
    return { webhookIds };
  }

  /** Deletes the webhooks that deliver to `deliveryUrl` (best effort for disconnect, and a clean start for a reconnect) */
  async removeWebhooks(params: {
    siteBase: string;
    credentials: WooCommerceCredentials;
    deliveryUrl: string;
  }): Promise<number> {
    const listed = await this.http.requestOk({
      siteBase: params.siteBase,
      credentials: params.credentials,
      path: '/wp-json/wc/v3/webhooks',
      query: { per_page: 100 },
    });
    const mine = (Array.isArray(listed.body) ? listed.body : []).filter(
      (w: { delivery_url?: string }) => w.delivery_url === params.deliveryUrl,
    );
    await Promise.all(
      (mine as { id: number }[]).map((hook) =>
        this.http.requestOk({
          siteBase: params.siteBase,
          credentials: params.credentials,
          path: `/wp-json/wc/v3/webhooks/${hook.id}`,
          method: 'DELETE',
          query: { force: 'true' },
        }),
      ),
    );
    return mine.length;
  }

  // ----- channel auth: not applicable -----

  buildAuthorizationUrl(): OAuthAuthorizationUrlResult {
    throw this.unsupported('OAuth authorization');
  }

  exchangeAuthorizationCode(): Promise<TokenExchangeResult> {
    return Promise.reject(this.unsupported('OAuth code exchange'));
  }

  refreshAccessToken(): Promise<TokenExchangeResult> {
    return Promise.reject(this.unsupported('token refresh'));
  }

  // ----- webhooks -----

  verifyAndParseWebhook(params: {
    webhookUrl: string;
    rawBody: Buffer | string;
    headers: Record<string, string | string[] | undefined>;
    webhookSecret: string;
    nowMs?: number;
  }): NormalizedWebhookEnvelope {
    const header = (name: string): string => {
      const value = params.headers[name];
      return (Array.isArray(value) ? value[0] : value)?.trim() ?? '';
    };
    const rawBuffer = Buffer.isBuffer(params.rawBody)
      ? params.rawBody
      : Buffer.from(params.rawBody, 'utf8');

    // WooCommerce signs the exact body with HMAC-SHA256 and sends it base64 in X-WC-Webhook-Signature
    const provided = header('x-wc-webhook-signature');
    const expected = createHmac('sha256', params.webhookSecret)
      .update(rawBuffer)
      .digest('base64');
    const a = Buffer.from(provided, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    if (!provided || a.length !== b.length || !timingSafeEqual(a, b)) {
      throw new IntegrationDomainError(
        IntegrationDomainErrorCode.INVALID_WEBHOOK_SIGNATURE,
        'WooCommerce webhook signature verification failed',
        401,
      );
    }

    const source = header('x-wc-webhook-source');
    if (!source) {
      throw new IntegrationDomainError(
        IntegrationDomainErrorCode.WEBHOOK_PAYLOAD_UNSUPPORTED,
        'WooCommerce webhook has no X-WC-Webhook-Source header',
        422,
      );
    }
    const externalShopId = normalizeSiteUrl(source, {
      allowInsecureHttp: this.http.config.allowInsecureHttp,
    });
    const topic = header('x-wc-webhook-topic');
    const webhookId = header('x-wc-webhook-id');
    const bodyHash = createHash('sha256').update(rawBuffer).digest('hex');
    const deduplicationKey = `wc:${webhookId || 'none'}:${header('x-wc-webhook-delivery-id') || bodyHash}`;

    let order: RawOrder | null = null;
    try {
      const parsed = JSON.parse(rawBuffer.toString('utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        order = parsed as RawOrder;
      }
    } catch {
      // the ping sent when a webhook is created is form-encoded (webhook_id=N): signed, but not an order
    }

    const isOrderTopic = topic.startsWith('order.') && order?.id !== undefined;
    let eventType: NormalizedWebhookEnvelope['eventType'] = 'UNKNOWN';
    if (isOrderTopic) {
      eventType =
        topic === 'order.created'
          ? 'ORDER_CREATED'
          : topic === 'order.deleted'
            ? 'ORDER_CANCELLED'
            : 'ORDER_STATUS_UPDATE';
    }

    return {
      provider: 'WOOCOMMERCE',
      externalEventId: deduplicationKey,
      deduplicationKey,
      eventType,
      externalShopId,
      externalOrderId: isOrderTopic ? String(order!.id) : null,
      externalStatus: isOrderTopic
        ? topic === 'order.deleted'
          ? 'trash'
          : String(order!.status ?? '')
        : null,
      providerEventTime: this.orderModifiedAt(order ?? {}),
      // `order_detail` is where the order import looks for an order that came inline with the webhook
      parsedPayload: isOrderTopic
        ? { topic, order_detail: order }
        : { topic, ignored: true },
    };
  }

  // ----- orders -----

  normalizeOrderPayload(
    rawOrder: RawOrder,
    defaultExternalShopId: string,
  ): NormalizedExternalOrder {
    const externalOrderId = String(rawOrder.id ?? '').trim();
    if (!externalOrderId) {
      throw new IntegrationDomainError(
        IntegrationDomainErrorCode.WEBHOOK_PAYLOAD_UNSUPPORTED,
        'WooCommerce order payload is missing id',
        422,
      );
    }
    const items: RawOrder[] = Array.isArray(rawOrder.line_items)
      ? rawOrder.line_items
      : [];
    if (items.length === 0) {
      throw new IntegrationDomainError(
        IntegrationDomainErrorCode.WEBHOOK_PAYLOAD_UNSUPPORTED,
        `WooCommerce order ${externalOrderId} has no line_items`,
        422,
      );
    }
    const rawStatus = String(rawOrder.status ?? 'pending');
    const normalizedStatus = normalizeProviderOrderStatus(
      'WOOCOMMERCE',
      rawStatus,
    );

    const lines: NormalizedExternalOrderLine[] = items.map((item) => {
      const quantity = Math.max(1, Number(item.quantity ?? 1));
      const subtotal = Number(item.subtotal ?? item.total ?? 0);
      const total = Number(item.total ?? subtotal);
      const variationId = Number(item.variation_id ?? 0);
      const productId = String(item.product_id ?? '');
      return {
        externalItemId: productId,
        // a variation is the sellable SKU; a simple product is its own SKU
        externalSkuId: variationId > 0 ? String(variationId) : productId,
        externalSkuCode: item.sku ? String(item.sku).trim() : null,
        itemName: String(item.name ?? 'WooCommerce Item').trim(),
        quantity,
        unitPrice: roundVnd(subtotal / quantity),
        lineDiscount: roundVnd(Math.max(0, subtotal - total)),
      };
    });

    const billing = (rawOrder.billing ?? {}) as RawOrder;
    const shipping = (rawOrder.shipping ?? {}) as RawOrder;
    const person = (o: RawOrder) =>
      [o.first_name, o.last_name]
        .filter((p) => typeof p === 'string' && p.trim())
        .map((p) => String(p).trim())
        .join(' ');
    const buyerName =
      person(billing) ||
      person(shipping) ||
      String(billing.company ?? '').trim() ||
      'WooCommerce Buyer';

    return {
      provider: 'WOOCOMMERCE',
      externalShopId: defaultExternalShopId,
      externalOrderId,
      externalStatus: rawStatus,
      normalizedStatus,
      externalUpdatedAt: this.orderModifiedAt(rawOrder),
      buyerName,
      currency: String(rawOrder.currency ?? 'VND'),
      totalAmount: roundVnd(rawOrder.total ?? 0),
      shippingFee: roundVnd(rawOrder.shipping_total ?? 0),
      // sales keeps this in varchar(20): the method code (cod, bacs, ...), not the long display title
      paymentMethod: String(rawOrder.payment_method || 'cod')
        .toUpperCase()
        .slice(0, 20),
      lines,
      rawPayload: rawOrder,
    };
  }

  async fetchOrderDetails(params: {
    tenantId: string;
    connectionId: string;
    externalShopId: string;
    externalOrderId: string;
    accessToken: string;
    partnerSecret: string;
    partnerId?: string | null;
  }): Promise<NormalizedExternalOrder> {
    const path = `/wp-json/wc/v3/orders/${encodeURIComponent(params.externalOrderId)}`;
    return this.rateLimiter.executeGuardedProviderCall(
      {
        tenantId: params.tenantId,
        connectionId: params.connectionId,
        provider: 'WOOCOMMERCE',
        operation: 'get_order',
        endpoint: path,
      },
      async () => {
        const reply = await this.http.requestOk({
          siteBase: params.externalShopId,
          credentials: WooCommerceProviderAdapter.unpackCredentials(
            params.accessToken,
          ),
          path,
        });
        return this.normalizeOrderPayload(
          reply.body as RawOrder,
          params.externalShopId,
        );
      },
    );
  }

  async pollUpdatedOrders(params: {
    tenantId: string;
    connectionId: string;
    externalShopId: string;
    windowStart: Date;
    windowEnd: Date;
    cursor?: string | null;
    accessToken: string;
    partnerSecret: string;
    partnerId?: string | null;
  }): Promise<{
    orders: NormalizedExternalOrder[];
    nextCursor: string | null;
    hasMore: boolean;
  }> {
    const page = Math.max(1, Number(params.cursor) || 1);
    const path = '/wp-json/wc/v3/orders';
    return this.rateLimiter.executeGuardedProviderCall(
      {
        tenantId: params.tenantId,
        connectionId: params.connectionId,
        provider: 'WOOCOMMERCE',
        operation: 'list_orders',
        endpoint: path,
      },
      async () => {
        const reply = await this.http.requestOk({
          siteBase: params.externalShopId,
          credentials: WooCommerceProviderAdapter.unpackCredentials(
            params.accessToken,
          ),
          path,
          query: {
            modified_after: params.windowStart.toISOString(),
            modified_before: params.windowEnd.toISOString(),
            dates_are_gmt: 'true',
            orderby: 'modified',
            order: 'asc',
            per_page: 50,
            page,
          },
        });
        const rows = Array.isArray(reply.body)
          ? (reply.body as RawOrder[])
          : [];
        const totalPages = Number(reply.headers['x-wp-totalpages'] ?? 1);
        return {
          orders: rows.map((row) =>
            this.normalizeOrderPayload(row, params.externalShopId),
          ),
          nextCursor: page < totalPages ? String(page + 1) : null,
          hasMore: page < totalPages,
        };
      },
    );
  }

  // ----- stock and listings -----

  /**
   * Sets the stock of one product or variation. A variation is addressed under its parent (`externalItemId` is the
   * product, `externalSkuId` the variation); a simple product is its own SKU, so both ids are the same.
   */
  async publishInventoryStock(
    command: InventoryPublicationCommand,
  ): Promise<InventoryPublicationResult> {
    const productId = encodeURIComponent(command.externalItemId);
    const isVariation = command.externalSkuId !== command.externalItemId;
    const path = isVariation
      ? `/wp-json/wc/v3/products/${productId}/variations/${encodeURIComponent(command.externalSkuId)}`
      : `/wp-json/wc/v3/products/${productId}`;
    const quantity = Math.max(0, Math.floor(command.quantity));
    return this.rateLimiter.executeGuardedProviderCall(
      {
        tenantId: command.tenantId,
        connectionId: command.connectionId,
        provider: 'WOOCOMMERCE',
        operation: 'update_stock',
        endpoint: path,
      },
      async () => {
        const reply = await this.http.requestOk({
          siteBase: command.externalShopId,
          credentials: WooCommerceProviderAdapter.unpackCredentials(
            command.accessToken,
          ),
          path,
          method: 'PUT',
          body: { manage_stock: true, stock_quantity: quantity },
        });
        const confirmed = Number(
          (reply.body as RawOrder | null)?.stock_quantity,
        );
        if (!Number.isFinite(confirmed)) {
          throw new IntegrationDomainError(
            IntegrationDomainErrorCode.PROVIDER_UNAVAILABLE,
            `WooCommerce did not confirm the stock of ${command.externalSkuId}`,
            503,
          );
        }
        return {
          provider: 'WOOCOMMERCE',
          externalItemId: command.externalItemId,
          externalSkuId: command.externalSkuId,
          confirmedQuantity: confirmed,
          providerRequestId: `woo-stk-${randomUUID().slice(0, 12)}`,
          signedEndpoint: path,
          requestSignature: '', // Basic auth over TLS: nothing is signed per request
          liveExecuted: true,
        };
      },
    );
  }

  /** Every product and variation of the store, one entry per sellable SKU (grouped and external products have no stock) */
  async fetchExternalListings(params: {
    tenantId: string;
    connectionId: string;
    externalShopId: string;
    accessToken: string;
    partnerSecret: string;
    partnerId?: string | null;
  }): Promise<ExternalProductListingVariation[]> {
    const credentials = WooCommerceProviderAdapter.unpackCredentials(
      params.accessToken,
    );
    const page = (path: string, pageNumber: number) =>
      this.rateLimiter.executeGuardedProviderCall(
        {
          tenantId: params.tenantId,
          connectionId: params.connectionId,
          provider: 'WOOCOMMERCE',
          operation: 'list_products',
          endpoint: path,
        },
        () =>
          this.http.requestOk({
            siteBase: params.externalShopId,
            credentials,
            path,
            query: { status: 'any', per_page: 100, page: pageNumber },
          }),
      );
    const all = async (path: string): Promise<RawOrder[]> => {
      const rows: RawOrder[] = [];
      for (let n = 1; n <= MAX_LISTING_PAGES; n += 1) {
        const reply = await page(path, n);
        if (Array.isArray(reply.body)) rows.push(...(reply.body as RawOrder[]));
        if (n >= Number(reply.headers['x-wp-totalpages'] ?? 1)) break;
      }
      return rows;
    };

    const listings: ExternalProductListingVariation[] = [];
    const stockOf = (row: RawOrder) =>
      Math.max(0, Math.floor(Number(row.stock_quantity ?? 0)) || 0);
    const priceOf = (row: RawOrder) =>
      roundVnd(row.price || row.regular_price || 0);
    const skuOf = (row: RawOrder) =>
      row.sku ? String(row.sku).trim() || null : null;

    for (const product of await all('/wp-json/wc/v3/products')) {
      const itemId = String(product.id ?? '').trim();
      if (!itemId) continue;
      const name = String(
        product.name ?? `WooCommerce Product ${itemId}`,
      ).trim();
      const productActive = product.status === 'publish';
      if (product.type === 'variable') {
        const variations = await all(
          `/wp-json/wc/v3/products/${encodeURIComponent(itemId)}/variations`,
        );
        for (const variation of variations) {
          const skuId = String(variation.id ?? '').trim();
          if (!skuId) continue;
          const options = (
            Array.isArray(variation.attributes) ? variation.attributes : []
          )
            .map((a: RawOrder) => String(a.option ?? '').trim())
            .filter(Boolean);
          listings.push({
            externalItemId: itemId,
            externalSkuId: skuId,
            externalSkuCode: skuOf(variation),
            externalProductName: options.length
              ? `${name} - ${options.join(' / ')}`
              : name,
            price: priceOf(variation),
            stock: stockOf(variation),
            status:
              productActive && variation.status === 'publish'
                ? 'ACTIVE'
                : 'INACTIVE',
          });
        }
      } else if (product.type === 'simple') {
        listings.push({
          externalItemId: itemId,
          externalSkuId: itemId,
          externalSkuCode: skuOf(product),
          externalProductName: name,
          price: priceOf(product),
          stock: stockOf(product),
          status: productActive ? 'ACTIVE' : 'INACTIVE',
        });
      }
    }
    return listings;
  }

  private unsupported(what: string): IntegrationDomainError {
    return new IntegrationDomainError(
      IntegrationDomainErrorCode.PROVIDER_CAPABILITY_UNSUPPORTED,
      `WooCommerce does not support ${what} yet`,
      400,
    );
  }

  /** WooCommerce sends dates without a zone; the `_gmt` fields are UTC */
  private orderModifiedAt(order: RawOrder): Date {
    const text = order.date_modified_gmt ?? order.date_created_gmt;
    if (typeof text === 'string' && text) {
      const parsed = new Date(
        /[zZ]|[+-]\d\d:?\d\d$/.test(text) ? text : `${text}Z`,
      );
      if (!Number.isNaN(parsed.getTime())) return parsed;
    }
    return new Date();
  }
}
