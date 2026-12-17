import { Injectable } from '@nestjs/common';
import { TenantContext } from '@pbl/common';
import { DataSource } from 'typeorm';
import { roundVnd } from '../../common/money';
import {
  IntegrationDomainError,
  IntegrationDomainErrorCode,
} from '../../domain/integration-domain';
import {
  IntegrationCatalogVariantEntity,
  SkuMappingEntity,
  SyncConflictEntity,
} from '../../infrastructure/persistence/integration.entities';
import { ExternalProductListingVariation } from '../../providers/contracts/provider.contracts';
import { ProviderRegistryService } from '../../providers/provider-registry.service';
import { ConflictsService } from '../conflicts/conflicts.service';
import { ConnectionsService } from '../connections/connections.service';
import {
  AutoMatchSelectedPairDto,
  AutoMatchSkuMappingsDto,
} from './sku-mapping.dto';
import { SkuMappingService } from './sku-mapping.service';

export type AutoMatchConfidence =
  | 'EXACT_SKU'
  | 'BARCODE'
  | 'NORMALIZED_SKU'
  | 'UNMATCHED';

export interface AutoMatchCandidate {
  externalItemId: string;
  externalSkuId: string;
  externalSkuCode: string | null;
  externalProductName: string;
  externalPrice: number | null;
  source: 'MARKETPLACE_LISTING' | 'OPEN_CONFLICT';
  conflictId: string | null;
  matched: boolean;
  confidence: AutoMatchConfidence;
  internalVariantId: string | null;
  internalProductId: string | null;
  internalSkuCode: string | null;
  internalVariantName: string | null;
  internalBasePrice: number | null;
  priceDelta: number | null;
}

export interface AutoMatchPreview {
  dryRun: true;
  connectionId: string;
  totalScanned: number;
  alreadyMappedCount: number;
  matchedCount: number;
  unmatchedCount: number;
  suggestions: AutoMatchCandidate[];
}

export interface AutoMatchCommit {
  dryRun: false;
  connectionId: string;
  createdCount: number;
  skippedExistingCount: number;
  resolvedConflictCount: number;
  mappings: SkuMappingEntity[];
}

type Variant = IntegrationCatalogVariantEntity;

/** Lower-case and drop everything but letters and digits ("CF-A" ~ "cf a" ~ "cfa"). */
export function normalizeSkuCode(code: string): string {
  return code.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

export interface VariantIndex {
  bySku: Map<string, Variant[]>;
  byBarcode: Map<string, Variant[]>;
  byNormalized: Map<string, Variant[]>;
}

function push(map: Map<string, Variant[]>, key: string, v: Variant) {
  const list = map.get(key);
  if (list) list.push(v);
  else map.set(key, [v]);
}

export function buildVariantIndex(variants: Variant[]): VariantIndex {
  const index: VariantIndex = {
    bySku: new Map(),
    byBarcode: new Map(),
    byNormalized: new Map(),
  };
  for (const v of variants) {
    const sku = v.skuCode.trim();
    if (sku) push(index.bySku, sku, v);
    const norm = normalizeSkuCode(v.skuCode);
    if (norm) push(index.byNormalized, norm, v);
    const barcode = v.barcode?.trim();
    if (barcode) push(index.byBarcode, barcode, v);
  }
  return index;
}

/**
 * Looks a marketplace code up in the catalog: exact SKU, then barcode, then a
 * normalised SKU. A code that fits more than one variant is never guessed.
 */
export function matchExternalCode(
  code: string | null,
  index: VariantIndex,
): { variant: Variant; confidence: AutoMatchConfidence } | null {
  const trimmed = code?.trim();
  if (!trimmed) return null;
  const steps: Array<[AutoMatchConfidence, Variant[] | undefined]> = [
    ['EXACT_SKU', index.bySku.get(trimmed)],
    ['BARCODE', index.byBarcode.get(trimmed)],
    [
      'NORMALIZED_SKU',
      (() => {
        const norm = normalizeSkuCode(trimmed);
        return norm ? index.byNormalized.get(norm) : undefined;
      })(),
    ],
  ];
  for (const [confidence, found] of steps) {
    if (found?.length === 1) return { variant: found[0], confidence };
  }
  return null;
}

const pairKey = (itemId: string, skuId: string) => `${itemId}:${skuId}`;

@Injectable()
export class SkuAutoMatchService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly connectionsService: ConnectionsService,
    private readonly providerRegistry: ProviderRegistryService,
    private readonly skuMappingService: SkuMappingService,
    private readonly conflictsService: ConflictsService,
  ) {}

  async autoMatch(
    actorId: string,
    dto: AutoMatchSkuMappingsDto,
  ): Promise<AutoMatchPreview | AutoMatchCommit> {
    return dto.dryRun === false
      ? this.commit(actorId, dto.connectionId, dto.selectedPairs ?? [])
      : this.preview(dto.connectionId);
  }

  private async fetchListings(
    tenantId: string,
    connectionId: string,
  ): Promise<ExternalProductListingVariation[]> {
    const creds =
      await this.connectionsService.getDecryptedCredentialsForWorker(
        tenantId,
        connectionId,
      );
    const adapter = this.providerRegistry.getAdapter(creds.connection.provider);
    return adapter.fetchExternalListings({
      tenantId,
      connectionId,
      externalShopId: creds.connection.externalShopId,
      accessToken: creds.accessToken,
      partnerSecret: creds.webhookSecret,
      partnerId: creds.partnerId,
    });
  }

  private async preview(connectionId: string): Promise<AutoMatchPreview> {
    const tenantId = TenantContext.require();
    const listings = await this.fetchListings(tenantId, connectionId);

    const { mappings, variants, conflicts } = await this.dataSource.transaction(
      async (em) => {
        await em.query(`SELECT set_config('app.tenant_id', $1, true)`, [
          tenantId,
        ]);
        return {
          mappings: await em
            .getRepository(SkuMappingEntity)
            .find({ where: { tenantId, connectionId } }),
          variants: await em
            .getRepository(IntegrationCatalogVariantEntity)
            .find({ where: { tenantId, status: 'ACTIVE' } }),
          conflicts: await em.getRepository(SyncConflictEntity).find({
            where: {
              tenantId,
              connectionId,
              conflictType: 'SKU_UNMAPPED',
              status: 'OPEN',
            },
          }),
        };
      },
    );

    const mapped = new Set(
      mappings.map((m) => pairKey(m.externalItemId, m.externalSkuId)),
    );
    const conflictByPair = new Map<string, SyncConflictEntity>();
    for (const c of conflicts) {
      if (c.externalItemId && c.externalSkuId) {
        const key = pairKey(c.externalItemId, c.externalSkuId);
        if (!conflictByPair.has(key)) conflictByPair.set(key, c);
      }
    }
    const index = buildVariantIndex(variants);

    const candidate = (
      base: Pick<
        AutoMatchCandidate,
        | 'externalItemId'
        | 'externalSkuId'
        | 'externalSkuCode'
        | 'externalProductName'
        | 'externalPrice'
        | 'source'
        | 'conflictId'
      >,
    ): AutoMatchCandidate => {
      const found = matchExternalCode(base.externalSkuCode, index);
      const v = found?.variant ?? null;
      return {
        ...base,
        matched: Boolean(v),
        confidence: found?.confidence ?? 'UNMATCHED',
        internalVariantId: v?.variantId ?? null,
        internalProductId: v?.productId ?? null,
        internalSkuCode: v?.skuCode ?? null,
        internalVariantName: v?.name ?? null,
        internalBasePrice: v?.basePrice ?? null,
        priceDelta:
          v && base.externalPrice !== null
            ? base.externalPrice - v.basePrice
            : null,
      };
    };

    const suggestions: AutoMatchCandidate[] = [];
    const seen = new Set<string>();
    let alreadyMappedCount = 0;
    for (const item of listings) {
      const key = pairKey(item.externalItemId, item.externalSkuId);
      seen.add(key);
      if (mapped.has(key)) {
        alreadyMappedCount += 1;
        continue;
      }
      suggestions.push(
        candidate({
          externalItemId: item.externalItemId,
          externalSkuId: item.externalSkuId,
          externalSkuCode: item.externalSkuCode,
          externalProductName: item.externalProductName,
          externalPrice: roundVnd(item.price),
          source: 'MARKETPLACE_LISTING',
          conflictId: conflictByPair.get(key)?.id ?? null,
        }),
      );
    }

    // an order line the shop no longer lists is still blocked until it is mapped
    for (const [key, c] of conflictByPair) {
      if (seen.has(key) || mapped.has(key)) continue;
      const line = (c.details?.unmappedLine ?? {}) as {
        externalSkuCode?: string | null;
        itemName?: string;
        unitPrice?: number;
      };
      suggestions.push(
        candidate({
          externalItemId: c.externalItemId!,
          externalSkuId: c.externalSkuId!,
          externalSkuCode: line.externalSkuCode ?? null,
          externalProductName: line.itemName ?? c.externalSkuId!,
          externalPrice:
            typeof line.unitPrice === 'number'
              ? roundVnd(line.unitPrice)
              : null,
          source: 'OPEN_CONFLICT',
          conflictId: c.id,
        }),
      );
    }

    const matchedCount = suggestions.filter((s) => s.matched).length;
    return {
      dryRun: true,
      connectionId,
      totalScanned: listings.length,
      alreadyMappedCount,
      matchedCount,
      unmatchedCount: suggestions.length - matchedCount,
      suggestions,
    };
  }

  private async commit(
    actorId: string,
    connectionId: string,
    pairs: AutoMatchSelectedPairDto[],
  ): Promise<AutoMatchCommit> {
    const tenantId = TenantContext.require();
    const mappings: SkuMappingEntity[] = [];
    let skippedExistingCount = 0;
    const touched = new Set<string>();

    for (const pair of pairs) {
      const key = pairKey(
        pair.externalItemId.trim(),
        pair.externalSkuId.trim(),
      );
      if (touched.has(key)) continue;
      touched.add(key);
      try {
        mappings.push(
          await this.skuMappingService.createMapping(actorId, {
            connectionId,
            externalItemId: pair.externalItemId,
            externalSkuId: pair.externalSkuId,
            externalSkuCode: pair.externalSkuCode,
            externalProductName: pair.externalProductName,
            externalPrice: pair.externalPrice,
            internalVariantId: pair.internalVariantId,
            mappingMode: 'EXACT_SKU_AUTO',
          }),
        );
      } catch (err) {
        if (
          err instanceof IntegrationDomainError &&
          err.code === IntegrationDomainErrorCode.SKU_MAPPING_CONFLICT
        ) {
          skippedExistingCount += 1;
          continue;
        }
        throw err;
      }
    }

    const resolvedConflictCount = await this.releaseBlockedOrders(
      tenantId,
      actorId,
      connectionId,
      mappings,
    );

    return {
      dryRun: false,
      connectionId,
      createdCount: mappings.length,
      skippedExistingCount,
      resolvedConflictCount,
      mappings,
    };
  }

  /**
   * Re-imports the orders that were blocked on a SKU that is mapped now. A
   * conflict stays open when its order still cannot be imported.
   */
  private async releaseBlockedOrders(
    tenantId: string,
    actorId: string,
    connectionId: string,
    created: SkuMappingEntity[],
  ): Promise<number> {
    if (created.length === 0) return 0;
    const createdPairs = new Set(
      created.map((m) => pairKey(m.externalItemId, m.externalSkuId)),
    );
    const open = await this.dataSource.transaction(async (em) => {
      await em.query(`SELECT set_config('app.tenant_id', $1, true)`, [
        tenantId,
      ]);
      return em.getRepository(SyncConflictEntity).find({
        where: {
          tenantId,
          connectionId,
          conflictType: 'SKU_UNMAPPED',
          status: 'OPEN',
        },
      });
    });

    let resolved = 0;
    for (const c of open) {
      if (
        !c.externalItemId ||
        !c.externalSkuId ||
        !createdPairs.has(pairKey(c.externalItemId, c.externalSkuId))
      ) {
        continue;
      }
      try {
        if (c.externalOrderId) {
          const res = await this.conflictsService.retryConflict(c.id, actorId);
          if (res.conflict.status === 'RESOLVED') resolved += 1;
        } else {
          await this.conflictsService.resolveConflict(c.id, actorId, {
            resolutionStatus: 'RESOLVED',
            resolutionAction: 'AUTO_MATCH_SKU',
          });
          resolved += 1;
        }
      } catch {
        // the mapping is saved; the operator can retry this conflict by hand
      }
    }
    return resolved;
  }
}
