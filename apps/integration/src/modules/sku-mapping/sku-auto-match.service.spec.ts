import { TenantContext } from '@pbl/common';
import { DataSource } from 'typeorm';
import {
  IntegrationDomainError,
  IntegrationDomainErrorCode,
} from '../../domain/integration-domain';
import {
  IntegrationCatalogVariantEntity,
  SkuMappingEntity,
  SyncConflictEntity,
} from '../../infrastructure/persistence/integration.entities';
import { ProviderRegistryService } from '../../providers/provider-registry.service';
import { ConflictsService } from '../conflicts/conflicts.service';
import { ConnectionsService } from '../connections/connections.service';
import {
  buildVariantIndex,
  matchExternalCode,
  normalizeSkuCode,
  SkuAutoMatchService,
} from './sku-auto-match.service';
import { SkuMappingService } from './sku-mapping.service';

const TENANT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const CONN = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ACTOR = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

const variant = (
  id: string,
  skuCode: string,
  extra: Partial<IntegrationCatalogVariantEntity> = {},
) =>
  ({
    variantId: id,
    productId: `p-${id}`,
    skuCode,
    barcode: null,
    name: `Name ${skuCode}`,
    basePrice: 50000,
    status: 'ACTIVE',
    ...extra,
  }) as IntegrationCatalogVariantEntity;

describe('matching a marketplace code to the catalog', () => {
  it('normalises case, spaces and separators', () => {
    expect(normalizeSkuCode(' CF-a_1 ')).toBe('cfa1');
  });

  const index = buildVariantIndex([
    variant('v1', 'CF-A'),
    variant('v2', 'PHIN-B', { barcode: '8934000000011' }),
    variant('v3', 'TS-1'),
    variant('v4', 'TS 1'),
  ]);

  it('prefers an exact SKU', () => {
    expect(matchExternalCode('CF-A', index)).toMatchObject({
      confidence: 'EXACT_SKU',
      variant: { variantId: 'v1' },
    });
  });

  it('falls back to the barcode', () => {
    expect(matchExternalCode('8934000000011', index)).toMatchObject({
      confidence: 'BARCODE',
      variant: { variantId: 'v2' },
    });
  });

  it('falls back to a normalised SKU', () => {
    expect(matchExternalCode('cf a', index)).toMatchObject({
      confidence: 'NORMALIZED_SKU',
      variant: { variantId: 'v1' },
    });
  });

  it('never guesses when two variants fit', () => {
    expect(matchExternalCode('ts1', index)).toBeNull();
  });

  it.each([null, '', '   ', 'UNKNOWN'])('finds nothing for %p', (code) => {
    expect(matchExternalCode(code, index)).toBeNull();
  });
});

describe('SkuAutoMatchService', () => {
  const listing = (id: string, code: string | null, price = 50000) => ({
    externalItemId: id,
    externalSkuId: id,
    externalSkuCode: code,
    externalProductName: `Item ${id}`,
    price,
    stock: 3,
    status: 'ACTIVE' as const,
  });

  function make(opts: {
    listings: ReturnType<typeof listing>[];
    mappings?: Partial<SkuMappingEntity>[];
    variants?: IntegrationCatalogVariantEntity[];
    conflicts?: Partial<SyncConflictEntity>[];
  }) {
    const rows = new Map<unknown, unknown[]>([
      [SkuMappingEntity, opts.mappings ?? []],
      [IntegrationCatalogVariantEntity, opts.variants ?? []],
      [SyncConflictEntity, opts.conflicts ?? []],
    ]);
    const em = {
      query: jest.fn(),
      getRepository: (entity: unknown) => ({
        find: jest.fn(async () => rows.get(entity)),
      }),
    };
    const dataSource = {
      transaction: jest.fn(async (fn: (e: typeof em) => unknown) => fn(em)),
    } as unknown as DataSource;
    const fetchExternalListings = jest.fn(async () => opts.listings);
    const connections = {
      getDecryptedCredentialsForWorker: jest.fn(async () => ({
        connection: { provider: 'WOOCOMMERCE', externalShopId: 'shop' },
        accessToken: 'tok',
        webhookSecret: 'sec',
        partnerId: null,
      })),
    } as unknown as ConnectionsService;
    const registry = {
      getAdapter: jest.fn(() => ({ fetchExternalListings })),
    } as unknown as ProviderRegistryService;
    const skuMappings = {
      createMapping: jest.fn(async (_actor: string, dto: any) => ({
        id: `m-${dto.externalSkuId}`,
        externalItemId: dto.externalItemId,
        externalSkuId: dto.externalSkuId,
      })),
    };
    const conflictsService = {
      retryConflict: jest.fn(async () => ({
        conflict: { status: 'RESOLVED' },
      })),
      resolveConflict: jest.fn(async () => ({})),
    };
    const service = new SkuAutoMatchService(
      dataSource,
      connections,
      registry,
      skuMappings as unknown as SkuMappingService,
      conflictsService as unknown as ConflictsService,
    );
    return { service, skuMappings, conflictsService, connections };
  }

  const inTenant = <T>(fn: () => Promise<T>) =>
    TenantContext.run(TENANT, fn) as Promise<T>;

  it('suggests a catalog variant for each unmapped listing and counts the rest', async () => {
    const { service } = make({
      listings: [
        listing('1', 'CF-A', 55000),
        listing('2', 'nothing-like-it'),
        listing('3', 'PHIN-B'),
      ],
      mappings: [{ externalItemId: '3', externalSkuId: '3' }],
      variants: [variant('v1', 'CF-A'), variant('v2', 'PHIN-B')],
    });

    const res: any = await inTenant(() =>
      service.autoMatch(ACTOR, { connectionId: CONN }),
    );

    expect(res).toMatchObject({
      dryRun: true,
      connectionId: CONN,
      totalScanned: 3,
      alreadyMappedCount: 1,
      matchedCount: 1,
      unmatchedCount: 1,
    });
    expect(res.suggestions).toHaveLength(2);
    expect(res.suggestions[0]).toMatchObject({
      externalSkuId: '1',
      matched: true,
      confidence: 'EXACT_SKU',
      internalVariantId: 'v1',
      internalSkuCode: 'CF-A',
      internalBasePrice: 50000,
      priceDelta: 5000,
      source: 'MARKETPLACE_LISTING',
    });
    expect(res.suggestions[1]).toMatchObject({
      externalSkuId: '2',
      matched: false,
      confidence: 'UNMATCHED',
      internalVariantId: null,
      priceDelta: null,
    });
  });

  it('adds an unmapped order line the shop no longer lists, and links a listed one to its conflict', async () => {
    const { service } = make({
      listings: [listing('1', 'CF-A')],
      variants: [variant('v1', 'CF-A'), variant('v9', 'OLD-9')],
      conflicts: [
        { id: 'c1', externalItemId: '1', externalSkuId: '1', details: {} },
        {
          id: 'c2',
          externalItemId: '9',
          externalSkuId: '9',
          details: {
            unmappedLine: {
              externalSkuCode: 'OLD-9',
              itemName: 'Old item',
              unitPrice: 12000,
            },
          },
        },
      ],
    });

    const res: any = await inTenant(() =>
      service.autoMatch(ACTOR, { connectionId: CONN, dryRun: true }),
    );

    expect(res.suggestions).toHaveLength(2);
    expect(res.suggestions[0]).toMatchObject({
      externalSkuId: '1',
      conflictId: 'c1',
      source: 'MARKETPLACE_LISTING',
    });
    expect(res.suggestions[1]).toMatchObject({
      externalSkuId: '9',
      conflictId: 'c2',
      source: 'OPEN_CONFLICT',
      externalProductName: 'Old item',
      externalPrice: 12000,
      matched: true,
      internalVariantId: 'v9',
    });
  });

  it('creates the selected mappings, skips an existing one and releases the blocked order', async () => {
    const { service, skuMappings, conflictsService } = make({
      listings: [],
      conflicts: [
        {
          id: 'c1',
          externalItemId: '1',
          externalSkuId: '1',
          externalOrderId: 'o1',
        },
        { id: 'c2', externalItemId: '2', externalSkuId: '2' },
        { id: 'c3', externalItemId: '7', externalSkuId: '7' },
      ],
    });
    skuMappings.createMapping.mockImplementation(
      async (_a: string, dto: any) => {
        if (dto.externalSkuId === '3') {
          throw new IntegrationDomainError(
            IntegrationDomainErrorCode.SKU_MAPPING_CONFLICT,
            'dup',
            409,
          );
        }
        return {
          id: `m-${dto.externalSkuId}`,
          externalItemId: dto.externalItemId,
          externalSkuId: dto.externalSkuId,
        };
      },
    );
    const v = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const pair = (id: string) => ({
      externalItemId: id,
      externalSkuId: id,
      internalVariantId: v,
    });

    const res: any = await inTenant(() =>
      service.autoMatch(ACTOR, {
        connectionId: CONN,
        dryRun: false,
        selectedPairs: [pair('1'), pair('2'), pair('3'), pair('1')],
      }),
    );

    expect(skuMappings.createMapping).toHaveBeenCalledTimes(3);
    expect(skuMappings.createMapping.mock.calls[0][1]).toMatchObject({
      connectionId: CONN,
      mappingMode: 'EXACT_SKU_AUTO',
    });
    expect(res).toMatchObject({
      dryRun: false,
      createdCount: 2,
      skippedExistingCount: 1,
      resolvedConflictCount: 2,
    });
    expect(conflictsService.retryConflict).toHaveBeenCalledWith('c1', ACTOR);
    expect(conflictsService.resolveConflict).toHaveBeenCalledWith(
      'c2',
      ACTOR,
      expect.objectContaining({ resolutionAction: 'AUTO_MATCH_SKU' }),
    );
    // a conflict of a SKU that was not mapped is left alone
    expect(conflictsService.retryConflict).not.toHaveBeenCalledWith(
      'c3',
      expect.anything(),
    );
  });

  it('keeps a conflict open when its order still cannot be imported', async () => {
    const { service, conflictsService } = make({
      listings: [],
      conflicts: [
        {
          id: 'c1',
          externalItemId: '1',
          externalSkuId: '1',
          externalOrderId: 'o1',
        },
      ],
    });
    conflictsService.retryConflict.mockRejectedValueOnce(new Error('boom'));

    const res: any = await inTenant(() =>
      service.autoMatch(ACTOR, {
        connectionId: CONN,
        dryRun: false,
        selectedPairs: [
          {
            externalItemId: '1',
            externalSkuId: '1',
            internalVariantId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          },
        ],
      }),
    );

    expect(res).toMatchObject({ createdCount: 1, resolvedConflictCount: 0 });
  });

  it('does nothing for an empty selection', async () => {
    const { service, skuMappings, connections } = make({ listings: [] });
    const res: any = await inTenant(() =>
      service.autoMatch(ACTOR, { connectionId: CONN, dryRun: false }),
    );
    expect(res).toMatchObject({ createdCount: 0, resolvedConflictCount: 0 });
    expect(skuMappings.createMapping).not.toHaveBeenCalled();
    expect(connections.getDecryptedCredentialsForWorker).not.toHaveBeenCalled();
  });
});
