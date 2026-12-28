import { Module } from '@nestjs/common';
import { PblAuthModule } from '@pbl/auth';
import { PblHealthModule, PblLoggingModule } from '@pbl/common';
import {
  CONSUMER_ENTITIES,
  CONSUMER_MIGRATIONS,
  PRODUCER_ENTITIES,
  PRODUCER_MIGRATIONS,
  PblDatabaseModule,
  PblEventsModule,
} from '@pbl/events';
import { BranchProjectionEntity } from './branches/branch-projection.entity';
import { M3_SALES_ENTITIES } from './infrastructure/persistence/sales.entities';
import { CreateSalesTables1791800000000 } from './migrations/1791800000000-create-sales-tables';
import { AddOrderIdempotency1791800000200 } from './migrations/1791800000200-add-order-idempotency';
import { CreateCheckoutWorkflow1791800000300 } from './migrations/1791800000300-create-checkout-workflow';
import { CreateM3SalesCore1791900000200 } from './migrations/1791900000200-create-m3-sales-core';
import { AllowOnAccountTender1792100000100 } from './migrations/1792100000100-allow-on-account-tender';
import { CashShiftSession1792200000100 } from './migrations/1792200000100-cash-shift-session';
import { CreateTenantStatus1793100000410 } from './migrations/1793100000410-create-tenant-status';
import { CreateCatalogBranchPriceProjection1793500000000 } from './migrations/1793500000000-create-catalog-branch-price-projection';
import { AddPromotionTargeting1793600000000 } from './migrations/1793600000000-add-promotion-targeting';
import { FixWooOrdersChannel1794000000000 } from './migrations/1794000000000-fix-woo-orders-channel';
import { OrderItemEntity } from './orders/entities/order-item.entity';
import {
  CheckoutWorkflowEntity,
  OrderEntity,
} from './orders/entities/order.entity';
import { OrdersModule } from './orders/orders.module';
import { TenantStatusEntity } from './tenant-status/tenant-status.entity';

@Module({
  // Every route requires a platform-issued access token unless @Public()
  // (ADR-0004); keys come from platform's JWKS at AUTH_JWKS_URL.
  imports: [
    PblLoggingModule.forRoot('sales'),
    PblAuthModule.forRemoteJwks(),
    PblHealthModule.forRoot({
      service: 'sales',
      redisFromEnv: true,
      database: true,
    }),
    PblDatabaseModule.forRoot({
      entities: [
        OrderEntity,
        OrderItemEntity,
        CheckoutWorkflowEntity,
        BranchProjectionEntity,
        TenantStatusEntity,
        ...M3_SALES_ENTITIES,
        ...PRODUCER_ENTITIES,
        ...CONSUMER_ENTITIES,
      ],
      migrations: [
        ...PRODUCER_MIGRATIONS,
        ...CONSUMER_MIGRATIONS,
        CreateSalesTables1791800000000,
        AddOrderIdempotency1791800000200,
        CreateCheckoutWorkflow1791800000300,
        CreateM3SalesCore1791900000200,
        AllowOnAccountTender1792100000100,
        CashShiftSession1792200000100,
        CreateTenantStatus1793100000410,
        CreateCatalogBranchPriceProjection1793500000000,
        AddPromotionTargeting1793600000000,
        FixWooOrdersChannel1794000000000,
      ],
    }),
    PblEventsModule.forRoot({ service: 'sales' }),
    OrdersModule,
  ],
})
export class AppModule {}
