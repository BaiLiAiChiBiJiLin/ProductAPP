import { invoke, isTauri } from '@tauri-apps/api/core'
import { open, save } from '@tauri-apps/plugin-dialog'
import type { ArtworkSvgRequest, Background, ExportKind, ImageEditOptions, ImageEditService, ImportedArtwork, ProcessedArtwork } from './types'

export function artworkSvgRequest(sourceRevision: number, options: ImageEditOptions, { image, ...settings }: Background): ArtworkSvgRequest {
  return { sourceRevision, options, background: { ...settings, imageRevision: image?.revision } }
}

const exportFiles: Record<ExportKind, { label: string; suffix: string; extension: 'png' | 'svg' }> = {
  artwork: { label: '图稿 PNG', suffix: '图稿', extension: 'png' },
  cutline: { label: '切割 SVG', suffix: '切割', extension: 'svg' },
  whiteInkBase: { label: '原始白墨 PNG', suffix: '白墨-原始', extension: 'png' },
  whiteInkContracted: { label: '内缩白墨 PNG', suffix: '白墨-内缩', extension: 'png' },
}

export const desktopImageEditService: ImageEditService = {
  available: isTauri,
  async selectFiles(kind) {
    if (kind === 'artwork') {
      return await open({
        title: '导入图稿', multiple: true,
        filters: [{ name: '图稿文件', extensions: ['png', 'jpg', 'jpeg', 'webp', 'psd', 'pdf', 'ai'] }],
      }) ?? []
    }
    const path = await open({
      title: kind === 'mask' ? '导入白墨蒙版' : '导入背景图片',
      filters: [{ name: '图片文件', extensions: kind === 'mask' ? ['png'] : ['png', 'jpg', 'jpeg', 'webp'] }],
    })
    return path ? [path] : []
  },
  importArtwork(path) {
    return invoke<ImportedArtwork>('import_order_artwork', { path })
  },
  loadPreview(revision) {
    return invoke<string>('load_order_artwork_preview', { revision })
  },
  removeArtworks(revisions) {
    return invoke<void>('remove_order_artworks', { revisions })
  },
  processArtwork(sourceRevision, options) {
    return invoke<ProcessedArtwork>('process_order_artwork', { sourceRevision, options })
  },
  async exportArtwork(sourceRevision, options, kind, sourceName, background) {
    const { label, suffix, extension } = exportFiles[kind]
    const name = sourceName.replace(/\.[^.]+$/, '')
    const path = await save({
      title: `导出${label}`,
      defaultPath: `${name}-${suffix}.${extension}`,
      filters: [{ name: label, extensions: [extension] }],
    })
    if (!path) return false
    await invoke('export_order_artwork', {
      options,
      sourceRevision,
      kind,
      background: kind === 'cutline' ? artworkSvgRequest(sourceRevision, options, background).background : null,
      path: /\.[^./\\]+$/.test(path) ? path : `${path}.${extension}`,
    })
    return true
  },
}

export function exportLabel(kind: ExportKind) {
  return exportFiles[kind].label
}
