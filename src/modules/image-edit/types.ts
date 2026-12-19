export type EditedImage = { id: string; sourceId: string; status?: string }
export type ProcessMode = 'outline' | 'roundHole' | 'standee'
export type ExportKind = 'artwork' | 'cutline' | 'whiteInkBase' | 'whiteInkContracted'
export type EditTab = 'canvas' | 'holes' | 'background' | 'whiteInk'
export type Point = { x: number; y: number }
export type Contour = [number, number][][][]
export type Box = [x: number, y: number, width: number, height: number]
export type Background = {
  mode: 'none' | 'solid' | 'gradient' | 'image'
  color: string
  endColor: string
  angle: number
  x: number
  y: number
  scale: number
  rotation: number
  opacity: number
  image?: ImportedArtwork
}
export type ArtworkSvgRequest = {
  sourceRevision: number
  options: ImageEditOptions
  background: Omit<Background, 'image'> & { imageRevision?: number }
}
export type ArtworkBatch = {
  items: ArtworkSvgRequest[]
  onResult: (sourceRevision: number, error?: string) => void
  /** Sources accepted into the schematic workspace after processing. */
  onCommitted?: (sourceRevisions: readonly number[]) => void
}
export type RoundHoleItem = {
  id: string
  x: number
  y: number
  diameterMm: number
  outerDiameterMm: number | null
  edgeClearanceMm: number
}
export type ImageEditOptions = {
  mode: ProcessMode
  widthMm: number
  heightMm: number
  outlineShape: string
  targetWidthMm: number | null
  targetHeightMm: number | null
  imageOffsetXMm: number
  imageOffsetYMm: number
  outlineOffsetMm: number
  alphaThreshold: number
  toolDiameterMm: number
  bridgeWidthMm: number
  smoothingMm: number
  strokeWidthMm: number
  strokeColor: string
  tinplateCutOffsetMm: number
  tinplateBleedOffsetMm: number
  holeDiameterMm: number
  holeOuterDiameterMm: number | null
  holeEdgeClearanceMm: number
  standeeWidthMm: number
  standeeHeightMm: number
  standeeStepHeightMm: number
  position: Point | null
  holes: RoundHoleItem[]
  customOutline?: Contour
  customOutlineReferenceSize?: [number, number]
  whiteInk: boolean
  whiteInkContract: boolean
  whiteInkContractMm: number
  whiteInkOpacity: number
  maskRevision?: number
}
export type ImportedArtwork = {
  revision: number
  fileName: string
  widthPx: number
  heightPx: number
  thumbnailDataUrl: string
  compressed: boolean
}
export type ProcessedArtwork = {
  viewBox: Box
  placement: Box
  artworkClip: string
  baseOutline: string
  baseClip: string
  baseGeometry: Contour
  strokes: { path: string; color: string; width: number }[]
  holes: Point[]
  whiteInkDataUrl: string | null
}
export type ImageEditService = {
  available: () => boolean
  selectFiles: (kind: 'artwork' | 'background' | 'mask') => Promise<string[]>
  importArtwork: (path: string) => Promise<ImportedArtwork>
  loadPreview: (revision: number) => Promise<string>
  removeArtworks: (revisions: number[]) => Promise<void>
  processArtwork: (sourceRevision: number, options: ImageEditOptions) => Promise<ProcessedArtwork>
  exportArtwork: (sourceRevision: number, options: ImageEditOptions, kind: ExportKind, sourceName: string, background: Background) => Promise<boolean>
}
