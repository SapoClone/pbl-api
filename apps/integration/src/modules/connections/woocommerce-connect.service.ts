import { Injectable, Logger } from '@nestjs/common';
import { TenantContext } from '@pbl/common';
import { randomBytes } from 'node:crypto';
import { readWooCommerceConfig } from '../../config/integration.config';
import {
  IntegrationDomainError,
  IntegrationDomainErrorCode,
} from '../../domain/integration-domain';
import { WooCommerceProviderAdapter } from '../../providers/woocommerce/woocommerce.adapter';
import type { ConnectWooCommerceDto } from './connections.dto';
import {
  ConnectionsService,
  type SanitizedChannelConnectionView,
} from './connections.service';

/**
 * Connects a WooCommerce store: checks the key against the store, saves the connection, then registers the order
 * webhooks on the store itself, so the owner never has to open WooCommerce to set them up. If the webhooks cannot be
 * registered the connection is removed again (a connection that never receives orders would look healthy but be dead).
 * Connecting a store that already has a connection (a new key, or after a disconnect) updates that connection instead.
 */
@Injectable()
export class WooCommerceConnectService {
  private readonly logger = new Logger(WooCommerceConnectService.name);

  constructor(
    private readonly connections: ConnectionsService,
    private readonly woo: WooCommerceProviderAdapter,
  ) {}

  /** Where WooCommerce is told to post: the public gateway base, the provider, and the connection's routing key */
  private deliveryUrl(connectionKey: string): string {
    const base = readWooCommerceConfig().webhookBaseUrl;
    if (!base) {
      throw new IntegrationDomainError(
        IntegrationDomainErrorCode.PROVIDER_UNAVAILABLE,
        'WOOCOMMERCE_WEBHOOK_BASE_URL is not set: WooCommerce has nowhere to send order events',
        503,
      );
    }
    return `${base}/webhooks/v1/woocommerce/${connectionKey}`;
  }

  async connect(
    actorId: string,
    dto: ConnectWooCommerceDto,
  ): Promise<SanitizedChannelConnectionView> {
    // fail before touching the store if there is no public address to register
    this.deliveryUrl('check');
    const credentials = {
      consumerKey: dto.consumerKey.trim(),
      consumerSecret: dto.consumerSecret.trim(),
    };
    const store = await this.woo.verifyStore({
      siteUrl: dto.siteUrl,
      credentials,
    });
    const webhookSecret = randomBytes(32).toString('hex');

    // the same store again (a new key, or a connection that was disconnected): update that connection in place
    const existing = await this.connections.findByShop(
      'WOOCOMMERCE',
      store.homeUrl,
    );
    if (existing) {
      // register first with the new secret, so a refused key leaves the connection as it was
      await this.woo.registerWebhooks({
        siteBase: store.siteBase,
        credentials,
        deliveryUrl: this.deliveryUrl(existing.connectionKey),
        webhookSecret,
      });
      return this.connections.replaceCredentials(actorId, existing.id, {
        accessToken: WooCommerceProviderAdapter.packCredentials(credentials),
        webhookSecret,
        shopName: dto.shopName?.trim() || undefined,
        branchId: dto.branchId,
        warehouseId: dto.warehouseId,
      });
    }

    const view = await this.connections.createConnection(actorId, {
      provider: 'WOOCOMMERCE',
      externalShopId: store.homeUrl,
      shopName: dto.shopName?.trim() || store.name || store.homeUrl,
      branchId: dto.branchId,
      warehouseId: dto.warehouseId,
      webhookSecret,
      partnerId: 'woocommerce',
      accessToken: WooCommerceProviderAdapter.packCredentials(credentials),
    });

    try {
      await this.woo.registerWebhooks({
        siteBase: store.siteBase,
        credentials,
        deliveryUrl: this.deliveryUrl(view.connectionKey),
        webhookSecret,
      });
    } catch (error) {
      this.logger.warn(
        `Webhook registration failed for ${store.homeUrl}; removing connection ${view.id}`,
      );
      await this.connections
        .disconnectConnection(view.id, actorId)
        .catch(() => undefined);
      throw error;
    }
    return view;
  }

  /** Removes our webhooks from the store (best effort), then disconnects. Other providers just disconnect. */
  async disconnect(
    connectionId: string,
    actorId: string,
  ): Promise<SanitizedChannelConnectionView> {
    const tenantId = TenantContext.require();
    const view = await this.connections.getConnectionById(
      connectionId,
      tenantId,
    );
    if (view.provider === 'WOOCOMMERCE' && view.status !== 'DISCONNECTED') {
      try {
        const creds = await this.connections.getDecryptedCredentialsForWorker(
          tenantId,
          connectionId,
        );
        await this.woo.removeWebhooks({
          siteBase: view.externalShopId,
          credentials: WooCommerceProviderAdapter.unpackCredentials(
            creds.accessToken,
          ),
          deliveryUrl: this.deliveryUrl(view.connectionKey),
        });
      } catch (error) {
        this.logger.warn(
          `Could not remove WooCommerce webhooks of ${connectionId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return this.connections.disconnectConnection(connectionId, actorId);
  }
}
