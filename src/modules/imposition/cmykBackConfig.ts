import type { ProductConfig } from '../schematic/services/productConfigService'

export const CMYK_BACK_CONFIG_KEY = 'printflow.imposition.cmyk-back-config.v1'
export const CMYK_BACK_CONFIG_UPDATED_EVENT = 'printflow-cmyk-back-config-updated'

export type CmykBackConfig = {
  version: 1
  /** Normalized product IDs that should omit back 4-color channels (C2/M2/Y2/K2). */
  omittedProductIds: string[]
}

export function normalizeCmykProductId(productId: string | undefined): string {
  return (productId ?? '').trim().toLowerCase()
}

function normalizeIds(ids: Iterable<string>): string[] {
  const unique = new Set<string>()
  for (const raw of ids) {
    const id = normalizeCmykProductId(raw)
    if (id) unique.add(id)
  }
  return [...unique].sort()
}

export function readCmykBackConfig(): CmykBackConfig {
  try {
    const raw = localStorage.getItem(CMYK_BACK_CONFIG_KEY)
    if (!raw) return { version: 1, omittedProductIds: [] }
    const parsed = JSON.parse(raw) as { omittedProductIds?: unknown } | null
    const ids = Array.isArray(parsed?.omittedProductIds)
      ? parsed.omittedProductIds.filter((item): item is string => typeof item === 'string')
      : []
    return { version: 1, omittedProductIds: normalizeIds(ids) }
  } catch {
    return { version: 1, omittedProductIds: [] }
  }
}

export function writeCmykBackConfig(omittedProductIds: Iterable<string>): CmykBackConfig {
  const next: CmykBackConfig = { version: 1, omittedProductIds: normalizeIds(omittedProductIds) }
  try {
    localStorage.setItem(CMYK_BACK_CONFIG_KEY, JSON.stringify(next))
  } catch {
    /* Unavailable storage must not crash settings toggles. */
  }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(CMYK_BACK_CONFIG_UPDATED_EVENT))
  }
  return next
}

export function isProductBackCmykEnabled(productId: string, config: CmykBackConfig = readCmykBackConfig()): boolean {
  const normalized = normalizeCmykProductId(productId)
  if (!normalized) return true
  return !config.omittedProductIds.includes(normalized)
}

export function setProductBackCmykEnabled(productIds: readonly string[], enabled: boolean): CmykBackConfig {
  const current = new Set(readCmykBackConfig().omittedProductIds)
  for (const productId of productIds) {
    const normalized = normalizeCmykProductId(productId)
    if (!normalized) continue
    if (enabled) current.delete(normalized)
    else current.add(normalized)
  }
  return writeCmykBackConfig(current)
}

export function resetCmykBackConfig(): CmykBackConfig {
  return writeCmykBackConfig([])
}

export function subscribeCmykBackConfig(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {}
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === CMYK_BACK_CONFIG_KEY) listener()
  }
  window.addEventListener(CMYK_BACK_CONFIG_UPDATED_EVENT, listener)
  window.addEventListener('storage', onStorage)
  return () => {
    window.removeEventListener(CMYK_BACK_CONFIG_UPDATED_EVENT, listener)
    window.removeEventListener('storage', onStorage)
  }
}

export function isImageOmittedByCmykBackConfig(
  image: { productId?: string; productName?: string } | undefined,
  omittedProductIds: ReadonlySet<string>,
  publicProducts?: readonly ProductConfig[],
): boolean {
  if (!image || omittedProductIds.size === 0) return false
  const normalizedId = normalizeCmykProductId(image.productId)
  if (normalizedId) {
    if (omittedProductIds.has(normalizedId)) return true
    if (!normalizedId.includes(':') && omittedProductIds.has(`public:${normalizedId}`)) return true
    return false
  }
  const normalizedName = (image.productName ?? '').trim().replace(/\s+/gu, ' ').toLowerCase()
  if (!normalizedName || !publicProducts?.length) return false
  return publicProducts.some(product =>
    product.title.trim().replace(/\s+/gu, ' ').toLowerCase() === normalizedName
    && omittedProductIds.has(normalizeCmykProductId(product.id)),
  )
}
