import { invoke, isTauri } from '@tauri-apps/api/core'
import { open, save } from '@tauri-apps/plugin-dialog'

export interface CamDialogFilter {
  name: string
  extensions: string[]
}

export interface SavedCamFile {
  path: string
  fileName: string
  byteLength: number
}

export interface OpenedCamFile {
  path: string
  fileName: string
  text: string
}

function fileNameFromPath(filePath: string): string {
  const parts = filePath.split(/[\\/]/)
  return parts[parts.length - 1] || filePath
}

function ensureExtension(filePath: string, defaultExt?: string): string {
  if (!defaultExt) return filePath
  const lower = filePath.toLowerCase()
  const ext = defaultExt.startsWith('.') ? defaultExt.toLowerCase() : `.${defaultExt.toLowerCase()}`
  return lower.endsWith(ext) ? filePath : `${filePath}${ext}`
}

function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length))
    binary += String.fromCharCode(...slice)
  }
  return btoa(binary)
}

function triggerBrowserDownload(blob: Blob, downloadName: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = downloadName
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}

/**
 * Save a text or binary CAM export file.
 * In Tauri desktop mode, prompts the user with a native Save As dialog and writes via Rust.
 * In browser mode, falls back to Blob download.
 */
export async function saveCamFile(options: {
  title: string
  defaultFileName: string
  filters: CamDialogFilter[]
  content: string | Uint8Array
  mimeType?: string
}): Promise<SavedCamFile | null> {
  const bytes =
    typeof options.content === 'string'
      ? new TextEncoder().encode(options.content)
      : options.content

  if (isTauri()) {
    const chosen = await save({
      title: options.title,
      defaultPath: options.defaultFileName,
      filters: options.filters,
    })
    if (!chosen) return null
    const targetPath = ensureExtension(chosen, options.filters[0]?.extensions[0])
    const savedPath = await invoke<string>('save_acrylic_cam_file', {
      path: targetPath,
      bytesBase64: uint8ArrayToBase64(bytes),
    })
    return {
      path: savedPath,
      fileName: fileNameFromPath(savedPath),
      byteLength: bytes.byteLength,
    }
  }

  const blob =
    typeof options.content === 'string'
      ? new Blob([options.content], { type: options.mimeType ?? 'text/plain;charset=utf-8' })
      : new Blob([new Uint8Array(options.content)], {
          type: options.mimeType ?? 'application/octet-stream',
        })
  triggerBrowserDownload(blob, options.defaultFileName)
  return {
    path: options.defaultFileName,
    fileName: options.defaultFileName,
    byteLength: bytes.byteLength,
  }
}

/**
 * Open a native file picker in Tauri and return the loaded text file.
 * Returns null if cancelled. Throws if reading fails.
 */
export async function openCamTextFileInTauri(options: {
  title: string
  filters: CamDialogFilter[]
}): Promise<OpenedCamFile | null> {
  const selected = await open({
    title: options.title,
    multiple: false,
    directory: false,
    filters: options.filters,
  })
  if (!selected || Array.isArray(selected)) return null
  return readCamTextFileFromPath(selected)
}

/**
 * Read a text file from an OS path (used for Tauri native open & drag-drop).
 */
export async function readCamTextFileFromPath(filePath: string): Promise<OpenedCamFile> {
  const text = await invoke<string>('read_acrylic_cam_file', { path: filePath })
  return {
    path: filePath,
    fileName: fileNameFromPath(filePath),
    text,
  }
}

export function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`
}
