# ADR-0026: WooCommerce as a third marketplace provider

- **Status:** Proposed
- **Date:** 2026-12-03
- **Scope:** `apps/integration`, `krakend/krakend.json`, `libs/contracts`

## Context

Integration supports Shopee and Lazada through `MarketplaceProviderAdapter`. A WooCommerce store has no OAuth app
and no shared partner account: each store issues its own REST consumer key/secret and posts webhooks signed with a
secret we choose.

## Decision

- `WOOCOMMERCE` is a `MarketplaceProvider`; the DB check constraint allows it (migration `1793400000000`).
- `POST /integrations/connections/woocommerce` takes `siteUrl`, `consumerKey`, `consumerSecret`, `branchId`. The service
  verifies the key (REST namespace `wc/v3`, store currency must be VND), saves the connection (key and secret packed in the
  encrypted access token, no expiry), then registers `order.created|updated|deleted` webhooks on the store pointing at
  `WOOCOMMERCE_WEBHOOK_BASE_URL/webhooks/v1/woocommerce/<connectionKey>` with a per-connection random secret.
  If registration fails the connection is removed. Disconnect removes the webhooks (best effort).
- Webhooks are verified with base64 HMAC-SHA256 of the raw body (`X-WC-Webhook-Signature`) inside `providers/woocommerce`.
  Polling (`modified_after`) is the fallback.
- The tenant-supplied `siteUrl` is an SSRF surface: https only, no credentials in the URL, redirects not followed,
  private/loopback/link-local hosts refused (DNS result and IP literals). `WOOCOMMERCE_ALLOW_PRIVATE_HOSTS` and
  `WOOCOMMERCE_ALLOW_INSECURE_HTTP` exist for local tests only.
- Scope today: orders in. Stock publication and listing discovery are off. Orders stay `MAPPING_REQUIRED` until SKU
  mappings exist.

## Consequences

- Production needs `WOOCOMMERCE_WEBHOOK_BASE_URL` (pbl-infra `services.tf`, default `https://api.<domain>/integration`).
- Gateway forwards the `X-WC-Webhook-*` headers on the webhook route.
- Only VND stores are accepted; other currencies need a conversion decision first.

## Alternatives considered

- Customer registers the webhooks by hand: error-prone and the secret would have to be shared. Rejected.
- Polling only: slower and heavier on the store. Kept as fallback only.
