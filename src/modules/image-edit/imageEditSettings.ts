import type { Background, ImageEditOptions, ImportedArtwork, ProcessMode } from './types'

export const processingModes: { value: ProcessMode; label: string }[] = [
  { value: 'outline', label: '巡边' },
  { value: 'roundHole', label: '巡边+孔' },
  { value: 'standee', label: '巡边+插口' },
]

export const initialBackground: Background = {
  mode: 'none', color: '#E3F2FD', endColor: '#F8DDEA', angle: 180,
  x: 0, y: 0, scale: 1, rotation: 0, opacity: 1,
}

export function initialOptions(artwork: Pick<ImportedArtwork, 'widthPx' | 'heightPx'>, mode: ProcessMode = 'outline'): ImageEditOptions {
  const mmPerPixel = 60 / Math.max(artwork.widthPx, artwork.heightPx)
  return {
    mode, outlineShape: 'customize',
    widthMm: Number((artwork.widthPx * mmPerPixel).toFixed(4)),
    heightMm: Number((artwork.heightPx * mmPerPixel).toFixed(4)),
    targetWidthMm: null, targetHeightMm: null, imageOffsetXMm: 0, imageOffsetYMm: 0,
    outlineOffsetMm: 2, alphaThreshold: 20, toolDiameterMm: 2, bridgeWidthMm: 5, smoothingMm: 0.02,
    strokeWidthMm: 0.076, strokeColor: '#FF0000', tinplateCutOffsetMm: 6, tinplateBleedOffsetMm: 1.5,
    holeDiameterMm: 3, holeOuterDiameterMm: 7, holeEdgeClearanceMm: 2,
    standeeWidthMm: 15.6, standeeHeightMm: 5.5, standeeStepHeightMm: 4, position: null, holes: [],
    whiteInk: true, whiteInkContract: true, whiteInkContractMm: 0.1, whiteInkOpacity: 0.38,
  }
}

export function linkArtworkDimensions(
  { widthPx, heightPx }: Pick<ImportedArtwork, 'widthPx' | 'heightPx'>,
  change: Partial<ImageEditOptions>,
): Partial<ImageEditOptions> {
  const { widthMm, heightMm } = change
  const round = (value: number) => Number(value.toFixed(4)) || value
  if (widthMm !== undefined && heightMm === undefined) {
    return { ...change, heightMm: round(widthMm * heightPx / widthPx) }
  }
  if (heightMm !== undefined && widthMm === undefined) {
    return { ...change, widthMm: round(heightMm * widthPx / heightPx) }
  }
  return change
}

export function settingsError(options: ImageEditOptions) {
  if (!Number.isFinite(options.bridgeWidthMm) || options.bridgeWidthMm < 0) return '连接桥宽须为有限的非负数'
  if (options.widthMm <= 0 || options.heightMm <= 0) return '图稿宽高须大于 0'
  if ((options.targetWidthMm === null) !== (options.targetHeightMm === null)
    || (options.targetWidthMm !== null && options.targetWidthMm <= 0)
    || (options.targetHeightMm !== null && options.targetHeightMm <= 0)) return '成品宽高须同时留空或填写正数'
  if (options.strokeWidthMm <= 0 || options.strokeWidthMm > 10) return '切割线宽须大于 0 且不超过 10 mm'
  if (options.mode === 'roundHole') {
    if (options.holeOuterDiameterMm !== null && options.holeOuterDiameterMm < options.holeDiameterMm) {
      return '孔外径须大于或等于内径'
    }
    for (const hole of options.holes) {
      if (hole.diameterMm < 0 || hole.edgeClearanceMm < 0) return '孔内径和边距须大于等于 0'
      if (hole.outerDiameterMm !== null && hole.outerDiameterMm < hole.diameterMm) {
        return '孔外径须大于或等于内径'
      }
    }
  }
  if (options.mode === 'standee' && (options.standeeWidthMm <= 0 || options.standeeHeightMm <= 0
    || options.standeeStepHeightMm > options.standeeHeightMm)) return '插口宽高须大于 0，台阶高度不能超过总高'
  return ''
}
