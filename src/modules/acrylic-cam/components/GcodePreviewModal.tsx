import { useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { Check, Copy, Download, FileCode2, X } from 'lucide-react'
import type { GeneratedNcFile } from '../cam'

type Props = {
  open: boolean
  files: GeneratedNcFile[]
  onClose: () => void
  onDownloadSingle: (file: GeneratedNcFile) => void
}

function classifyGcodeLine(line: string): string {
  if (line.startsWith('(') || line === '%') return 'comment'
  if (/(^|\s)(G00|G0|G43|G28)\b/.test(line)) return 'rapid'
  if (/(^|\s)(G02|G03|G2|G3)\b/.test(line)) return 'arc'
  if (/(^|\s)(M06|M6|M03|M3|M05|M5|M00|M01|T\d+)\b/.test(line)) return 'tool'
  if (/(^|\s)(G90|G21|M30)\b/.test(line) || line.startsWith('O0')) return 'header'
  return ''
}

export default function GcodePreviewModal({ open, files, onClose, onDownloadSingle }: Props) {
  const [activeIndex, setActiveIndex] = useState(0)
  const [copied, setCopied] = useState(false)

  const safeIndex = activeIndex < files.length ? activeIndex : 0
  const activeFile = files[safeIndex] ?? null

  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [open, onClose])

  const numberedLines = useMemo(() => {
    if (!activeFile) return []
    return activeFile.content.replace(/\r\n/g, '\n').trimEnd().split('\n')
  }, [activeFile])

  const copyCode = async () => {
    if (!activeFile) return
    try {
      await navigator.clipboard.writeText(activeFile.content)
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1800)
    } catch {
      // Clipboard API unavailable in restricted contexts
    }
  }

  if (!open) return null

  return createPortal(
    <div
      className="acam-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="G 代码预览"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div className="acam-gcode-dialog">
        <header className="acam-gcode-header">
          <div className="acam-gcode-title">
            <FileCode2 size={18} />
            <h3>NC代码预览</h3>
          </div>
          <button type="button" className="acam-modal-close" aria-label="关闭" onClick={onClose}>
            <X size={18} />
          </button>
        </header>

        <div className="acam-gcode-tabs-bar">
          <div className="acam-gcode-tabs-list">
            {files.map((file, idx) => (
              <button
                key={file.filename}
                type="button"
                className={`acam-gcode-tab-btn acam-mono${idx === safeIndex ? ' active' : ''}`}
                onClick={() => setActiveIndex(idx)}
              >
                <span>{file.filename}</span>
                <span className="acam-line-badge">{file.lineCount} 行</span>
              </button>
            ))}
          </div>

          {activeFile && (
            <div className="acam-tab-actions">
              <button type="button" className="acam-mini-btn" onClick={() => void copyCode()}>
                {copied ? <Check size={14} /> : <Copy size={14} />}
                <span>{copied ? '已复制' : '复制'}</span>
              </button>
              <button
                type="button"
                className="acam-mini-btn primary"
                onClick={() => onDownloadSingle(activeFile)}
              >
                <Download size={14} />
                <span>下载此文件</span>
              </button>
            </div>
          )}
        </div>

        <div className="acam-code-container acam-mono">
          {numberedLines.map((line, i) => (
            <div key={i} className="acam-code-row">
              <span className="acam-line-no">{i + 1}</span>
              <span className={`acam-line-text ${classifyGcodeLine(line)}`}>{line}</span>
            </div>
          ))}
        </div>
      </div>
    </div>,
    document.body
  )
}
