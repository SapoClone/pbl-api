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
import { M6_INTEGRATION_ENTITIES } from './infrastructure/persistence/integration.entities';
import { CreateM6IntegrationCore1791900000200 } from './migrations/1791900000200-create-m6-integration-core';
import { AllowSyncJobSchedulerSelect1792500000000 } from './migrations/1792500000000-allow-sync-job-scheduler-select';
import { CreateTenantStatus1793100000420 } from './migrations/1793100000420-create-tenant-status';
import { AddAdminReadAndProjections1793300000000 } from './migrations/1793300000000-add-admin-read-and-projections';
import { AllowWooCommerceProvider1793400000000 } from './migrations/1793400000000-allow-woocommerce-provider';
import { AddConnectionRemovedAt1793500000000 } from './migrations/1793500000000-add-connection-removed-at';
import { AddAutoSyncInventory1793800000000 } from './migrations/1793800000000-add-auto-sync-inventory';
import { IntegrationCoreModule } from './modules/integration-core.module';
import { SyncJobWorker } from './modules/sync-jobs/sync-job-worker';
import {
  BranchProjectionEntity,
  TenantProjectionEntity,
} from './projections/name-projection.entities';
import { TenantStatusEntity } from './tenant-status/tenant-status.entity';

@Module({
  // Every route requires a platform-issued access token unless @Public()
  // (ADR-0004); keys come from platform's JWKS at AUTH_JWKS_URL.
  imports: [
    PblLoggingModule.forRoot('integration'),
    PblAuthModule.forRemoteJwks(),
    PblHealthModule.forRoot({
      service: 'integration',
      redisFromEnv: true,
      database: true,
    }),
    PblDatabaseModule.forRoot({
      entities: [
        ...M6_INTEGRATION_ENTITIES,
        TenantStatusEntity,
        TenantProjectionEntity,
        BranchProjectionEntity,
        ...PRODUCER_ENTITIES,
        ...CONSUMER_ENTITIES,
      ],
      migrations: [
        ...PRODUCER_MIGRATIONS,
        ...CONSUMER_MIGRATIONS,
        CreateM6IntegrationCore1791900000200,
        AllowSyncJobSchedulerSelect1792500000000,
        CreateTenantStatus1793100000420,
        AddAdminReadAndProjections1793300000000,
        AllowWooCommerceProvider1793400000000,
        AddConnectionRemovedAt1793500000000,
        AddAutoSyncInventory1793800000000,
      ],
    }),
    PblEventsModule.forRoot({ service: 'integration' }),
    IntegrationCoreModule,
  ],
  // the app's own: integration tests load IntegrationCoreModule and run jobs themselves
  providers: [SyncJobWorker],
})
export class AppModule {}
