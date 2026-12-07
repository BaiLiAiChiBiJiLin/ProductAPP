import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react'
import { Button, Modal, message } from 'antd'
import { isTauri } from '@tauri-apps/api/core'
import { getCurrentWebview } from '@tauri-apps/api/webview'
import JSZip from 'jszip'
import {
  AlertTriangle,
  Box,
  CheckCircle2,
  Copy,
  FileUp,
  Info,
  Play,
  Wrench,
} from 'lucide-react'
import {
  cloneCamParams,
  generateCamToolpaths,
  generateNcFiles,
  getBuiltInProfiles,
  loadCustomProfiles,
  loadDefaultProfileId,
  loadToolLibrary,
  parseBackupBundle,
  parseDxfContent,
  saveCustomProfiles,
  saveDefaultProfileId,
  saveToolLibrary,
  serializeBackupBundle,
  type CamParams,
  type CamProcessProfile,
  type GeneratedNcFile,
  type OriginMode,
  type ToolDefinition,
} from './cam'
import {
  formatFileSize,
  openCamTextFileInTauri,
  readCamTextFileFromPath,
  saveCamFile,
} from './camFileService'
import ToolpathCanvas, { type LayerVisibility } from './components/ToolpathCanvas'
import ProcessParamsPanel from './components/ProcessParamsPanel'
import GcodePreviewModal from './components/GcodePreviewModal'
import NcBackplotModal from './components/NcBackplotModal'
import ToolLibraryModal from './components/ToolLibraryModal'
import './acrylic-cam.css'

type Props = {
  active?: boolean
}

type ResultDialogState = {
  kind: 'success' | 'error'
  title: string
  summary: string
  filePath?: string
}

export default function AcrylicCamPage({ active = true }: Props) {
  const [notice, noticeContext] = message.useMessage()
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const backupInputRef = useRef<HTMLInputElement | null>(null)

  const [dxfRawText, setDxfRawText] = useState('')
  const [fileName, setFileName] = useState('')
  const [gcodeModalOpen, setGcodeModalOpen] = useState(false)
  const [backplotModalOpen, setBackplotModalOpen] = useState(false)
  const [toolLibraryOpen, setToolLibraryOpen] = useState(false)
  const [resultDialog, setResultDialog] = useState<ResultDialogState | null>(null)

  const builtInProfiles = useMemo(() => getBuiltInProfiles(), [])
  const [toolLibrary, setToolLibrary] = useState<ToolDefinition[]>(() => loadToolLibrary())
  const [customProfiles, setCustomProfiles] = useState<CamProcessProfile[]>(() =>
    loadCustomProfiles()
  )
  const [defaultProfileId, setDefaultProfileId] = useState<string>(() => loadDefaultProfileId())

  const allProfiles = useMemo<CamProcessProfile[]>(
    () => [...builtInProfiles, ...customProfiles],
    [builtInProfiles, customProfiles]
  )

  const [activeProfileId, setActiveProfileId] = useState<string>(() => {
    const initial =
      [...builtInProfiles, ...customProfiles].find((p) => p.id === defaultProfileId) ??
      builtInProfiles[0]
    return initial.id
  })

  const [params, setParams] = useState<CamParams>(() => {
    const initial =
      [...builtInProfiles, ...customProfiles].find((p) => p.id === defaultProfileId) ??
      builtInProfiles[0]
    return cloneCamParams(initial.params)
  })

  const [layers, setLayers] = useState<LayerVisibility>({
    rawDxf: true,
    hole: true,
    rough: true,
    finish: true,
    tabs: true,
  })

  const { parsedDxf, parseError } = useMemo(() => {
    if (!dxfRawText) return { parsedDxf: null, parseError: null as string | null }
    try {
      const parsed = parseDxfContent(
        dxfRawText,
        params.originMode,
        undefined,
        params.frameMode,
        params.minOuterPartSize
      )
      return { parsedDxf: parsed, parseError: null as string | null }
    } catch (err) {
      return {
        parsedDxf: null,
        parseError: err instanceof Error ? err.message : String(err),
      }
    }
  }, [dxfRawText, params.originMode, params.frameMode, params.minOuterPartSize])

  const camResult = useMemo(() => {
    if (!parsedDxf || (parsedDxf.loops.length === 0 && parsedDxf.openPaths.length === 0)) {
      return null
    }
    return generateCamToolpaths(parsedDxf, params)
  }, [parsedDxf, params])

  const generatedFiles = useMemo<GeneratedNcFile[]>(() => {
    if (!parsedDxf || !camResult) return []
    return generateNcFiles(camResult, fileName, parsedDxf, params)
  }, [parsedDxf, camResult, fileName, params])

  const activeOpsSummary = useMemo(() => {
    const ops = params.operations.filter((o) => o.enabled)
    if (ops.length === 0) return '未启用任何步骤'
    return ops.map((o, i) => `第${i + 1}步 ${o.name}(T${o.toolNumber})`).join(' → ')
  }, [params.operations])

  const holeShapeStats = useMemo(() => {
    const holes = parsedDxf?.holeLoops ?? []
    let circle = 0
    let slot = 0
    let other = 0
    for (const h of holes) {
      if (h.shape === 'circle') circle++
      else if (h.shape === 'slot') slot++
      else other++
    }
    return { total: holes.length, circle, slot, other }
  }, [parsedDxf])

  const setOriginMode = (mode: OriginMode) => {
    setParams((prev) => ({ ...prev, originMode: mode }))
  }

  const selectProfile = useCallback(
    (profileId: string) => {
      const target = allProfiles.find((p) => p.id === profileId)
      if (!target) return
      setActiveProfileId(target.id)
      setParams(cloneCamParams(target.params))
      notice.success(`已切换工艺方案：${target.name}`)
    },
    [allProfiles, notice]
  )

  const saveProfileOverwrite = () => {
    const idx = customProfiles.findIndex((p) => p.id === activeProfileId)
    if (idx < 0) return
    const updated: CamProcessProfile = {
      ...customProfiles[idx],
      updatedAt: Date.now(),
      params: cloneCamParams(params),
    }
    const nextList = [...customProfiles]
    nextList[idx] = updated
    setCustomProfiles(nextList)
    saveCustomProfiles(nextList)
    notice.success(`已保存更新方案：${updated.name}`)
  }

  const saveProfileAs = (name: string) => {
    const created: CamProcessProfile = {
      id: `profile-${Date.now().toString(36)}`,
      name,
      description: `${params.operations.length} 道工序 · ${
        params.postDialect === 'fanuc-mcam' ? 'Fanuc' : '维宏'
      }`,
      builtIn: false,
      updatedAt: Date.now(),
      params: cloneCamParams(params),
    }
    const nextList = [...customProfiles, created]
    setCustomProfiles(nextList)
    saveCustomProfiles(nextList)
    setActiveProfileId(created.id)
    notice.success(`已另存新方案：${name}`)
  }

  const deleteProfile = (profileId: string) => {
    const nextList = customProfiles.filter((p) => p.id !== profileId)
    setCustomProfiles(nextList)
    saveCustomProfiles(nextList)
    let nextDefault = defaultProfileId
    if (defaultProfileId === profileId) {
      nextDefault = builtInProfiles[0].id
      setDefaultProfileId(nextDefault)
      saveDefaultProfileId(nextDefault)
    }
    if (activeProfileId === profileId) {
      const fallback =
        [...builtInProfiles, ...nextList].find((p) => p.id === nextDefault) ?? builtInProfiles[0]
      setActiveProfileId(fallback.id)
      setParams(cloneCamParams(fallback.params))
    }
    notice.success('已删除自定义工艺方案')
  }

  const setDefaultProfile = (profileId: string) => {
    setDefaultProfileId(profileId)
    saveDefaultProfileId(profileId)
    const target = allProfiles.find((p) => p.id === profileId)
    notice.success(`已设为默认方案：${target?.name ?? profileId}（下次打开自动加载）`)
  }

  const updateTools = (nextTools: ToolDefinition[]) => {
    setToolLibrary(nextTools)
    saveToolLibrary(nextTools)
  }

  const applyImportedBackupText = useCallback(
    (text: string, sourceLabel?: string) => {
      try {
        const bundle = parseBackupBundle(text)
        setToolLibrary(bundle.tools)
        setCustomProfiles(bundle.customProfiles)
        setDefaultProfileId(bundle.defaultProfileId)
        saveToolLibrary(bundle.tools)
        saveCustomProfiles(bundle.customProfiles)
        saveDefaultProfileId(bundle.defaultProfileId)

        const mergedProfiles = [...builtInProfiles, ...bundle.customProfiles]
        const targetProfileId = bundle.activeProfileId ?? bundle.defaultProfileId
        const matchedProfile = mergedProfiles.find((p) => p.id === targetProfileId)
        setActiveProfileId(matchedProfile ? matchedProfile.id : builtInProfiles[0].id)

        if (bundle.currentParams) {
          setParams(cloneCamParams(bundle.currentParams))
        } else if (matchedProfile) {
          setParams(cloneCamParams(matchedProfile.params))
        } else {
          const defProfile =
            mergedProfiles.find((p) => p.id === bundle.defaultProfileId) ?? builtInProfiles[0]
          setParams(cloneCamParams(defProfile.params))
        }

        const summary = `已同步导入 ${bundle.tools.length} 把刀具、${bundle.customProfiles.length} 个自定义方案及当前刀序参数。`
        notice.success(summary)
        setResultDialog({
          kind: 'success',
          title: '配置同步包导入成功',
          summary,
          filePath: sourceLabel,
        })
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        notice.error(`导入配置失败：${msg}`)
        setResultDialog({
          kind: 'error',
          title: '导入配置失败',
          summary: msg,
          filePath: sourceLabel,
        })
      }
    },
    [builtInProfiles, notice]
  )

  const exportBackupBundle = async () => {
    try {
      const json = serializeBackupBundle(
        toolLibrary,
        customProfiles,
        defaultProfileId,
        undefined,
        undefined,
        activeProfileId,
        params
      )
      const saved = await saveCamFile({
        title: '导出全量配置同步包',
        defaultFileName: 'AcrylicCAM_全量配置同步包.json',
        filters: [{ name: 'JSON 配置文件', extensions: ['json'] }],
        content: json,
        mimeType: 'application/json;charset=utf-8',
      })
      if (!saved) return
      const summary = `已导出 ${toolLibrary.length} 把刀具、${customProfiles.length} 个自定义方案及当前刀序（${formatFileSize(saved.byteLength)}）。`
      notice.success('配置同步包导出成功')
      setResultDialog({
        kind: 'success',
        title: '配置同步包导出成功',
        summary,
        filePath: saved.path,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      notice.error(`导出配置失败：${msg}`)
      setResultDialog({ kind: 'error', title: '导出配置失败', summary: msg })
    }
  }

  const triggerImportBackup = async () => {
    if (isTauri()) {
      try {
        const opened = await openCamTextFileInTauri({
          title: '选择配置同步包 (.json)',
          filters: [{ name: 'JSON 配置文件', extensions: ['json'] }],
        })
        if (!opened) return
        applyImportedBackupText(opened.text, opened.path)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        notice.error(`读取配置文件失败：${msg}`)
        setResultDialog({ kind: 'error', title: '读取配置文件失败', summary: msg })
      }
      return
    }
    backupInputRef.current?.click()
  }

  const onBackupFileInputChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    e.target.value = ''
    if (!file) return
    try {
      const text = await file.text()
      applyImportedBackupText(text, file.name)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      notice.error(`读取配置文件失败：${msg}`)
    }
  }

  const loadDxfContent = useCallback(
    (name: string, text: string) => {
      setFileName(name)
      setDxfRawText(text)
      notice.success(`已导入 DXF 图纸：${name}`)
    },
    [notice]
  )

  const triggerFileDialog = async () => {
    if (isTauri()) {
      try {
        const opened = await openCamTextFileInTauri({
          title: '选择 DXF 二维图纸',
          filters: [{ name: 'DXF 图纸', extensions: ['dxf'] }],
        })
        if (!opened) return
        loadDxfContent(opened.fileName, opened.text)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        notice.error(`读取 DXF 失败：${msg}`)
      }
      return
    }
    fileInputRef.current?.click()
  }

  const handleDxfFile = async (file: File) => {
    if (!file.name.toLowerCase().endsWith('.dxf')) {
      notice.warning('请上传 .dxf 格式的二维图纸文件')
      return
    }
    try {
      const text = await file.text()
      loadDxfContent(file.name, text)
    } catch (err) {
      notice.error(`读取文件失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const onFileInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    if (file) void handleDxfFile(file)
    e.target.value = ''
  }

  // Native Tauri OS drag-and-drop for .dxf files when this module is active
  useEffect(() => {
    if (!active || backplotModalOpen || toolLibraryOpen || gcodeModalOpen || !isTauri()) return
    let disposed = false
    let unlisten = () => {}
    void getCurrentWebview()
      .onDragDropEvent(({ payload }) => {
        if (disposed || payload.type !== 'drop') return
        const dxfPath = payload.paths.find((p) => /\.dxf$/i.test(p))
        if (!dxfPath) return
        void readCamTextFileFromPath(dxfPath)
          .then((opened) => {
            if (!disposed) loadDxfContent(opened.fileName, opened.text)
          })
          .catch((err) => {
            if (!disposed) {
              notice.error(`读取拖入 DXF 失败：${err instanceof Error ? err.message : String(err)}`)
            }
          })
      })
      .then((stop) => {
        if (disposed) stop()
        else unlisten = stop
      })
      .catch(() => {})
    return () => {
      disposed = true
      unlisten()
    }
  }, [active, backplotModalOpen, toolLibraryOpen, gcodeModalOpen, loadDxfContent, notice])

  const downloadSingleNc = async (file: GeneratedNcFile) => {
    try {
      const saved = await saveCamFile({
        title: '保存 NC 加工程序',
        defaultFileName: file.filename,
        filters: [
          { name: 'CNC 程序 (.nc)', extensions: ['nc'] },
          { name: '全部文本程序', extensions: ['nc', 'tap', 'gcode', 'txt'] },
        ],
        content: file.content,
        mimeType: 'text/plain;charset=utf-8',
      })
      if (!saved) return
      const summary = `共 ${file.lineCount} 行 G 代码（${formatFileSize(saved.byteLength)}），已保存至指定位置。`
      notice.success(`已导出 ${saved.fileName}`)
      setResultDialog({
        kind: 'success',
        title: 'NC 程序导出成功',
        summary,
        filePath: saved.path,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      notice.error(`导出 NC 失败：${msg}`)
      setResultDialog({ kind: 'error', title: '导出 NC 失败', summary: msg })
    }
  }

  const exportNcPackage = async () => {
    if (generatedFiles.length === 0) return

    if (params.exportMode === 'atc-single') {
      await downloadSingleNc(generatedFiles[0])
      return
    }

    try {
      const zip = new JSZip()
      for (const f of generatedFiles) {
        zip.file(f.filename, f.content)
      }
      const baseName = fileName.replace(/\.dxf$/i, '') || 'AcrylicCAM'
      const zipBytes = await zip.generateAsync({ type: 'uint8array' })
      const saved = await saveCamFile({
        title: '保存多工序 NC 压缩包',
        defaultFileName: `${baseName}_AcrylicCAM_NC.zip`,
        filters: [{ name: 'ZIP 压缩包', extensions: ['zip'] }],
        content: zipBytes,
        mimeType: 'application/zip',
      })
      if (!saved) return
      const summary = `已打包 ${generatedFiles.length} 个工序 NC 文件（${formatFileSize(saved.byteLength)}）。`
      notice.success(`已打包导出 ${generatedFiles.length} 个工序 NC 文件`)
      setResultDialog({
        kind: 'success',
        title: '工序 NC 压缩包导出成功',
        summary,
        filePath: saved.path,
      })
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      notice.error(`打包导出失败：${msg}`)
      setResultDialog({ kind: 'error', title: '打包导出失败', summary: msg })
    }
  }

  const copyResultPath = async () => {
    if (!resultDialog?.filePath) return
    try {
      await navigator.clipboard.writeText(resultDialog.filePath)
      notice.success('已复制文件路径')
    } catch {
      notice.warning('无法自动复制路径，请手动选中复制')
    }
  }

  return (
    <div className="acam-page">
      {noticeContext}

      {/* Hidden browser fallbacks for file pickers */}
      <input
        ref={fileInputRef}
        type="file"
        accept=".dxf"
        className="acam-hidden"
        onChange={onFileInputChange}
      />
      <input
        ref={backupInputRef}
        type="file"
        accept=".json"
        className="acam-hidden"
        onChange={(e) => void onBackupFileInputChange(e)}
      />

      {/* PrintFlow-Consistent Light Workbench Header */}
      <header className="acam-topbar">
        <div className="acam-topbar-left">
          <button
            type="button"
            className="acam-tool-btn primary-outline"
            onClick={() => void triggerFileDialog()}
          >
            <FileUp size={14} />
            <span>导入 DXF</span>
          </button>

          <button
            type="button"
            className="acam-tool-btn cimco-btn"
            title="打开 NC 刀路反绘仿真器，可导入任意外部 .NC 文件播放并叠图对比"
            onClick={() => setBackplotModalOpen(true)}
          >
            <Play size={13} />
            <span>刀路模拟</span>
          </button>

          <button
            type="button"
            className="acam-tool-btn primary-outline"
            title="统一管理刀库及每把刀的固定加工参数（2D/倒角、左右补正、主轴方向、转速进给、M8/M9/M00）"
            onClick={() => setToolLibraryOpen(true)}
          >
            <Wrench size={14} />
            <span>刀库管理 ({toolLibrary.length})</span>
          </button>
        </div>

        <div className="acam-topbar-right">
          <div className="acam-origin-group" title="坐标系自动归零方式">
            <span className="acam-origin-label">坐标系</span>
            <div className="acam-segmented">
              <button
                type="button"
                className={params.originMode === 'bottom-left' ? 'active' : ''}
                title="图形左下角对齐到 (0,0)"
                onClick={() => setOriginMode('bottom-left')}
              >
                左下角
              </button>
              <button
                type="button"
                className={params.originMode === 'mark-dot' ? 'active' : ''}
                title="自动以左下角 Ø3mm 定位圆点圆心作为 (0,0)"
                onClick={() => setOriginMode('mark-dot')}
              >
                定位点
              </button>
              <button
                type="button"
                className={params.originMode === 'center' ? 'active' : ''}
                title="图形几何中心对齐到 (0,0)"
                onClick={() => setOriginMode('center')}
              >
                中心
              </button>
              <button
                type="button"
                className={params.originMode === 'original' ? 'active' : ''}
                title="保留 DXF 原始坐标"
                onClick={() => setOriginMode('original')}
              >
                原坐标
              </button>
            </div>
          </div>
        </div>
      </header>

      {/* Main Split Workspace */}
      <div className="acam-workspace">
        <div className="acam-viewport-column">
          {parseError && (
            <div className="acam-error-ribbon" role="alert">
              <AlertTriangle size={14} className="acam-error-icon" />
              <span>{parseError}</span>
            </div>
          )}

          <ToolpathCanvas
            active={active}
            parsedDxf={parsedDxf}
            camResult={camResult}
            layers={layers}
            onChangeLayers={setLayers}
            onFileDrop={(file) => void handleDxfFile(file)}
            onRequestUpload={() => void triggerFileDialog()}
          />

          <footer className="acam-statusbar acam-mono">
            <div className="acam-status-group">
              <span className="acam-status-pill">
                <Box size={13} />
                {fileName || '未导入 DXF 图纸'}
              </span>
              {parsedDxf && (
                <>
                  <span>
                    尺寸:{' '}
                    <strong>
                      {parsedDxf.normalizedBBox.width.toFixed(2)} ×{' '}
                      {parsedDxf.normalizedBBox.height.toFixed(2)} mm
                    </strong>
                  </span>
                  <span className="acam-sep">|</span>
                  <span>
                    外形: <strong>{parsedDxf.outerLoops.length}</strong>
                  </span>
                  <span>
                    内孔: <strong>{holeShapeStats.total}</strong>
                    {holeShapeStats.total > 0 && (
                      <>
                        {' '}
                        (圆{holeShapeStats.circle} · 槽{holeShapeStats.slot}
                        {holeShapeStats.other > 0 ? ` · 异${holeShapeStats.other}` : ''})
                      </>
                    )}
                  </span>
                  {parsedDxf.openPaths.length > 0 && (
                    <span>
                      刻线: <strong>{parsedDxf.openPaths.length}</strong>
                    </span>
                  )}
                </>
              )}
            </div>

            <div className="acam-status-group" title={activeOpsSummary}>
              <Info size={13} />
              <span>刀序: {activeOpsSummary}</span>
            </div>
          </footer>
        </div>

        <ProcessParamsPanel
          params={params}
          camResult={camResult}
          hasContours={Boolean(camResult)}
          tools={toolLibrary}
          profiles={allProfiles}
          activeProfileId={activeProfileId}
          defaultProfileId={defaultProfileId}
          detectedLayers={parsedDxf?.layers ?? []}
          onUpdateParams={setParams}
          onSelectProfile={selectProfile}
          onSaveProfileOverwrite={saveProfileOverwrite}
          onSaveProfileAs={saveProfileAs}
          onDeleteProfile={deleteProfile}
          onSetDefaultProfile={setDefaultProfile}
          onOpenToolLibrary={() => setToolLibraryOpen(true)}
          onExportBackup={() => void exportBackupBundle()}
          onRequestImportBackup={() => void triggerImportBackup()}
          onExportNc={() => void exportNcPackage()}
          onPreviewGcode={() => setGcodeModalOpen(true)}
        />
      </div>

      {/* Modals */}
      <GcodePreviewModal
        open={gcodeModalOpen}
        files={generatedFiles}
        onClose={() => setGcodeModalOpen(false)}
        onDownloadSingle={(file) => void downloadSingleNc(file)}
      />

      <NcBackplotModal
        open={backplotModalOpen}
        currentGeneratedFiles={generatedFiles}
        onClose={() => setBackplotModalOpen(false)}
      />

      <ToolLibraryModal
        open={toolLibraryOpen}
        tools={toolLibrary}
        onClose={() => setToolLibraryOpen(false)}
        onChangeTools={updateTools}
      />

      {/* Declarative Export / Import Result Modal (React 19 + Ant Design v5 compliant) */}
      <Modal
        open={Boolean(resultDialog)}
        title={
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
            {resultDialog?.kind === 'error' ? (
              <AlertTriangle size={18} color="#ff4d4f" />
            ) : (
              <CheckCircle2 size={18} color="#16a34a" />
            )}
            <span>{resultDialog?.title}</span>
          </span>
        }
        onCancel={() => setResultDialog(null)}
        footer={
          <>
            {resultDialog?.filePath && (
              <Button icon={<Copy size={14} />} onClick={() => void copyResultPath()}>
                复制路径
              </Button>
            )}
            <Button type="primary" onClick={() => setResultDialog(null)}>
              知道了
            </Button>
          </>
        }
      >
        <p style={{ margin: '6px 0 0', color: '#334155', fontSize: 13 }}>
          {resultDialog?.summary}
        </p>
        {resultDialog?.filePath && (
          <div className="acam-result-path acam-mono">{resultDialog.filePath}</div>
        )}
      </Modal>
    </div>
  )
}
