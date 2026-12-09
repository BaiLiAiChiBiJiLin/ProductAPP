import { dimensionForItem } from './imageDimensionService.ts'
import type { Asset } from '../../../model.ts'
import type { ImageDetails } from '../layoutTypes.ts'
import type { ProductConfig } from './productConfigService.ts'
import type { FinishLookup } from './finishService.ts'
import { finishNameFromLookup } from './finishService.ts'
import { DEFAULT_NOTE_COLOR, DEFAULT_NOTE_FONT_SIZE, getNoteImages } from './assetNotesService.ts'
import { isHiddenAttributeValue } from './attributeDisplayService.ts'

const normalize = (value: unknown) => String(value ?? '').trim().toLowerCase().replace(/[\s_-]+/g, '')
export const cleanFinishLabel = (value: string) => {
  const label = value.replace(/^\s*\d+\s*\/\s*/, '').trim()
  return isHiddenAttributeValue(label) ? '' : label
}
const attr = (asset: Asset, keys: string[]) => {
  const values = asset.attributes ?? {}
  const wanted = keys.map(normalize)
  const key = Object.keys(values).find(candidate => wanted.includes(normalize(candidate)))
  return key ? String(values[key] ?? '').trim() : ''
}

export function isPaperProduct(asset: Asset) {
  const names = [asset.productName, asset.productId, attr(asset, ['Material', '材质']), attr(asset, ['Finish', '工艺', '表面'])]
  return names.some(value => /\bpaper\b|\bcup[\s_-]*sleeves?\b|纸质|纸制|纸卡|贺卡|纸杯套/i.test(value ?? ''))
}

export function isKeychainProduct(asset: Asset) {
  return /key[\s_-]*chains?|钥匙扣/i.test(`${asset.productName ?? ''} ${asset.productId ?? ''}`)
}

export function stickerFinishName(value: string) {
  return /^(?:matte fine glitter film|star illusion film|细闪贴纸)$/i.test(value.trim()) ? 'Star Illusion Film' : value
}

let finishLookup: FinishLookup = new Map()

/** Install the compact local-cache index before a batch is paginated. */
export function setFinishLookup(next: FinishLookup) {
  finishLookup = next
}

function finishName(asset: Asset, configs: ProductConfig[]) {
  // Existing products may have a legacy duplicate Finish field. The canonical
  // persisted process is 工艺; prefer it whenever present.
  // Legacy numeric flags/counts are not process names. Skip them before
  // choosing a field so they cannot hide a real Finish on the same asset.
  const value = ['工艺', 'Finish', '表面'].map(key => attr(asset, [key]))
    .find(candidate => candidate && !/^[+-]?\d+(?:\.\d+)?$/.test(candidate))
  if (!value || !cleanFinishLabel(value)) return ''
  const cached = finishNameFromLookup(value, finishLookup)
  if (cached) return cleanFinishLabel(cached)
  // Product configuration is a useful fallback while an older desktop build
  // has no local finish cache yet. It still returns the canonical option name.
  const product = configs.find(config => config.id === asset.productId)
  const option = product?.options.find(candidate => ['finish', '表面', '工艺'].includes(normalize(candidate.name)) || ['finish', '表面', '工艺'].includes(normalize(candidate.label)))
  const match = option?.values.find(candidate => normalize(candidate.name) === normalize(value) || normalize(candidate.label) === normalize(value))
  // Older batches can be opened before the local finish cache finishes loading.
  // Keep the saved process visible in that case; the cache still takes
  // precedence whenever it contains a canonical name.
  return cleanFinishLabel(match?.name ?? value)
}

function accessoryImage(asset: Asset) {
  // The canvas accessory is defined only by the image selected for the
  // persisted attribute. Product configuration images describe options and
  // must not be used as a fallback for an uploaded image.
  const value = asset.attributeImages?.['Accessories Color']
  const image = typeof value === 'string' ? value.trim() : ''
  return image || undefined
}

function accessoryCode(asset: Asset) {
  const value = attr(asset, ['Accessories Color'])
  return value.match(/(\d+)\s*$/)?.[1] || ''
}

/** Public products use separate names for the values rendered by the existing
 * red lower-right process label. Normalize those names into the same value
 * stream as the legacy Finish/工艺 fields. */
function productionAttributeValues(asset: Asset, productName: string | undefined) {
  const sticker = /stickers?|贴纸/i.test(productName ?? '')
  const values: string[] = []
  for (const [key, raw] of Object.entries(asset.attributes ?? {})) {
    const value = String(raw ?? '').trim()
    const normalizedKey = normalize(key)
    if (!value || ['size', 'qt', 'quantity', '数量'].includes(normalizedKey)) continue
    // Finish/工艺/表面 is normalized to the red footer below. A sticker's
    // material is already included in that footer as “材质 工艺”.
    if (['finish', '工艺', '表面'].includes(normalizedKey)) continue
    if (sticker && ['material', '材质'].includes(normalizedKey)) continue
    if (!/(technique|epoxy|holo|film|material|surface|工艺|滴胶|膜|材质)/i.test(key)) continue
    if (isHiddenAttributeValue(value)) continue
    const displayValue = value.replace(/\b[a-z][a-z']*/gi, word => /^[A-Z0-9]+$/.test(word) ? word : word.length === 1 ? word.toUpperCase() : `${word[0].toUpperCase()}${word.slice(1).toLowerCase()}`)
    values.push(displayValue)
  }
  return values
}

export function detailsForAsset(asset: Asset, configs: ProductConfig[] = []): ImageDetails {
  const finish = finishName(asset, configs)
  const material = /stickers?|贴纸/i.test(asset.productName ?? '')
    ? attr(asset, ['Material', '材质']) : ''
  const productionValues = productionAttributeValues(asset, asset.productName)
  const finishValues = [material, ...productionValues, finish]
    .flatMap(value => value.split('/').map(part => part.trim()).filter(Boolean))
    .filter(value => !isHiddenAttributeValue(value))
  const displayValues = /stickers?|贴纸/i.test(`${asset.productName ?? ''} ${asset.productId}`)
    ? finishValues.map(stickerFinishName) : finishValues
  const uniqueFinishValues = [...new Map(displayValues.map(value => [normalize(value), value])).values()]
  // Keep the long-standing sticker footer (material + process on one line)
  // when it has only those two legacy values. New public product values are
  // kept on separate lines so the red footer stays readable and bottom-aligned.
  const finishText = material && productionValues.length === 0
    ? uniqueFinishValues.join(' ')
    : uniqueFinishValues.join('\n')
  const details: ImageDetails = {
    size: dimensionForItem(asset, {}).label,
    qt: attr(asset, ['QT', '数量', 'Quantity']),
    finish: finishText,
    accessoryImage: accessoryImage(asset),
  }
  const code = accessoryCode(asset)
  const note = asset.note?.trim() || ''
  const noteImages = getNoteImages(asset)
  if (code) details.accessoryCode = code
  if (note) {
    details.note = note
    details.textOverrides = { note: {
      fontSize: Number.isFinite(asset.noteFontSize) ? Math.max(6, Math.min(72, asset.noteFontSize!)) : DEFAULT_NOTE_FONT_SIZE,
      color: asset.noteColor || DEFAULT_NOTE_COLOR,
    } }
  }
  if (noteImages.length) { details.noteImages = noteImages; details.noteImage = noteImages[0].src }
  return details
}



