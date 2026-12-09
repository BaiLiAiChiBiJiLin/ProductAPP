import type { Asset } from '../../../model'
import { isKeychainProduct, isPaperProduct, stickerFinishName } from './assetDetailsService.ts'

const PRINT_OPTION_KEYS = ['Print Option', 'Print', '印刷选项', '印刷']
const TECHNIQUE_KEYS = ['工艺', 'Finish', '表面', 'Technique', 'Process', '滴胶工艺']
const FILM_KEYS = ['膜', 'Film', 'Holo Film', 'Holographic Type', '全息膜']

function printOption(asset: Asset) {
  const attributes = asset.attributes ?? {}
  return PRINT_OPTION_KEYS.map(key => attributes[key]).find(value => value !== undefined) ?? ''
}

const normalizeAttribute = (value: unknown) => String(value ?? '').trim().replace(/\s+/g, ' ').toLocaleLowerCase()

function productIdentity(asset: Asset) {
  return asset.productId?.startsWith('custom:') && asset.productName?.trim()
    ? `custom-name:${normalizeAttribute(asset.productName)}` : asset.productId || ''
}

function sizeIdentity(asset: Asset) {
  const attributes = asset.attributes ?? {}
  const raw = Object.entries(attributes).find(([key]) => /^(?:size|尺寸|尺)$/i.test(key.trim()))?.[1] ?? ''
  if (!raw.trim()) {
    const size = Math.max(asset.sourceGroupWidthMm ?? 0, asset.sourceGroupHeightMm ?? 0)
    return size > 0 ? size.toFixed(4) : ''
  }
  const values = [...raw.matchAll(/\d+(?:\.\d+)?/g)].map(match => Number(match[0]))
  if (!values.length) return normalizeAttribute(raw)
  const multiplier = /cm|厘米/i.test(raw) ? 10 : /inch|\bin\b|英寸|["″]/i.test(raw) ? 25.4 : 1
  return values.map(value => (value * multiplier).toFixed(4)).sort().join('x')
}

/**
 * Keep assets with the same process/film combination adjacent inside one
 * product. The canonical saved process is 工艺, while older and public
 * catalogs may use Finish/Technique and Holo Film/膜 aliases.
 */
function techniqueFilm(asset: Asset) {
  const attributes = asset.attributes ?? {}
  const read = (keys: string[]) => keys
    .map(key => attributes[key])
    .find(value => value !== undefined && String(value).trim() !== '')
  const sticker = /stickers?|贴纸/i.test(`${asset.productName ?? ''} ${asset.productId ?? ''}`)
  return [read(TECHNIQUE_KEYS), read(FILM_KEYS)]
    .map(value => normalizeAttribute(sticker ? stickerFinishName(value ?? '') : value))
    .join('\u0001')
}

type ClassificationUnit = {
  assets: Asset[]
  firstIndex: number
  productId: string
  print: string
  techniqueFilm: string
  size: string
}

function hasAssignedProduct(productId: string) {
  const normalized = productId.trim()
  return Boolean(normalized && normalized !== 'a')
}

function isStickerUnit(unit: ClassificationUnit) {
  return unit.assets.some(asset => /stickers?|贴纸/i.test(`${asset.productName ?? ''} ${asset.productId ?? ''}`))
}

/**
 * Collapse saved product groups before sorting.
 *
 * A product group is an indivisible layout unit. Sorting its members as
 * independent assets (especially by print option) can put another image
 * between two members; the arrangement page would then have to move them
 * back together and could disturb the order of other groups. Keeping the
 * unit here makes the review pool and the generated pages use the same
 * stable order.
 */
function classificationUnits(assets: Asset[]): ClassificationUnit[] {
  const grouped = new Map<string, { assets: Asset[]; firstIndex: number }>()
  const units: ClassificationUnit[] = []
  assets.forEach((asset, index) => {
    if (!asset.productGroupId) {
      units.push({ assets: [asset], firstIndex: index, productId: productIdentity(asset), print: printOption(asset), techniqueFilm: techniqueFilm(asset), size: sizeIdentity(asset) })
      return
    }
    const existing = grouped.get(asset.productGroupId)
    if (existing) {
      existing.assets.push(asset)
      return
    }
    const entry = { assets: [asset], firstIndex: index }
    grouped.set(asset.productGroupId, entry)
    // Keep the placeholder in document order. It is replaced below after all
    // members have been collected, so an interleaved input remains stable.
    units.push({ assets: entry.assets, firstIndex: index, productId: productIdentity(asset), print: printOption(asset), techniqueFilm: techniqueFilm(asset), size: sizeIdentity(asset) })
  })
  const byGroup = new Map([...grouped].map(([id, entry]) => [id, entry]))
  return units.map(unit => {
    if (!unit.assets[0]?.productGroupId) return unit
    const complete = byGroup.get(unit.assets[0].productGroupId)
    if (!complete) return unit
    const representative = complete.assets[0]
    return { assets: complete.assets, firstIndex: complete.firstIndex, productId: productIdentity(representative), print: printOption(representative), techniqueFilm: complete.assets.map(techniqueFilm).sort().join('\u0002'), size: sizeIdentity(representative) }
  })
}

/** Sort by product count, then keep matching process/film combinations together.
 * Print-option count remains the tie-breaker inside each process/film group. */
export function classifyAssetsByProductAndPrint(assets: Asset[]): Asset[] {
  const products = new Map<string, { firstIndex: number; units: ClassificationUnit[]; count: number }>()
  for (const unit of classificationUnits(assets)) {
    const key = JSON.stringify([unit.productId, isPaperProduct(unit.assets[0])])
    const product = products.get(key) ?? { firstIndex: unit.firstIndex, units: [], count: 0 }
    product.units.push(unit)
    product.count += unit.assets.length
    products.set(key, product)
  }
  const hasStickers = [...products.values()].some(product => product.units.some(isStickerUnit))
  return [...products.values()]
    .sort((left, right) => {
      const leftSticker = left.units.some(isStickerUnit)
      const rightSticker = right.units.some(isStickerUnit)
      if (leftSticker !== rightSticker) return leftSticker ? -1 : 1
      const leftPaper = isPaperProduct(left.units[0].assets[0])
      const rightPaper = isPaperProduct(right.units[0].assets[0])
      if (leftPaper !== rightPaper) return leftPaper ? 1 : -1
      if (hasStickers) {
        const leftKeychain = isKeychainProduct(left.units[0].assets[0])
        const rightKeychain = isKeychainProduct(right.units[0].assets[0])
        if (leftKeychain !== rightKeychain) return leftKeychain ? -1 : 1
      }
      const leftAssigned = hasAssignedProduct(left.units[0]?.productId ?? '')
      const rightAssigned = hasAssignedProduct(right.units[0]?.productId ?? '')
      if (leftAssigned !== rightAssigned) return leftAssigned ? -1 : 1
      return right.count - left.count || left.firstIndex - right.firstIndex
    })
    .flatMap(product => {
      const finishGroups = new Map<string, { firstIndex: number; units: ClassificationUnit[]; count: number }>()
      for (const unit of product.units) {
        const group = finishGroups.get(unit.techniqueFilm) ?? { firstIndex: unit.firstIndex, units: [], count: 0 }
        group.units.push(unit)
        group.count += unit.assets.length
        finishGroups.set(unit.techniqueFilm, group)
      }
      return [...finishGroups.values()]
        .sort((left, right) => right.count - left.count || left.firstIndex - right.firstIndex)
        .flatMap(finishGroup => {
          const sizes = new Map<string, ClassificationUnit[]>()
          for (const unit of finishGroup.units) {
            const group = sizes.get(unit.size) ?? []
            group.push(unit)
            sizes.set(unit.size, group)
          }
          return [...sizes.values()].flatMap(units => {
            const prints = new Map<string, { assets: Asset[]; firstIndex: number }>()
            for (const unit of units) {
              const group = prints.get(unit.print) ?? { assets: [], firstIndex: unit.firstIndex }
              group.assets.push(...unit.assets)
              prints.set(unit.print, group)
            }
            return [...prints.values()]
              .sort((left, right) => right.assets.length - left.assets.length || left.firstIndex - right.firstIndex)
              .flatMap(group => group.assets)
          })
        })
    })
}

export const classifyAssetsByProduct = classifyAssetsByProductAndPrint
