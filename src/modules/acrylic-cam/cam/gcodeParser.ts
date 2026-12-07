import type { BoundingBox, Point2D } from './types'
import { discretizeArc, EPSILON } from './geometry'

export type BackplotMoveKind = 'rapid' | 'linear' | 'arc-cw' | 'arc-ccw'

export interface BackplotSegment {
  /** 1-based line number in original NC file */
  lineNumber: number
  toolNumber: number
  kind: BackplotMoveKind
  x0: number
  y0: number
  z0: number
  x1: number
  y1: number
  z1: number
  feed: number
  spindle: number
  /** Cumulative animation distance start & end */
  distStart: number
  distEnd: number
  /** True when segment is a feed cut (not G0 rapid or G28 home) */
  isCut: boolean
  /** Grouping id for fast Konva polyline batching */
  strokeId: number
}

export interface BackplotToolSummary {
  toolNumber: number
  label: string
  segmentCount: number
  cutLengthMm: number
  minZ: number
  maxZ: number
  firstLine: number
}

export interface ParsedNcBackplot {
  fileName: string
  rawLines: string[]
  segments: BackplotSegment[]
  tools: BackplotToolSummary[]
  bbox: BoundingBox
  totalSimDist: number
  totalCutLengthMm: number
  /** Map from 1-based lineNumber -> last segment index belonging to that line */
  lineToSegIndex: Record<number, number>
}

/**
 * Parse a Fanuc / Mastercam / NcStudio / Mach3 G-code (.nc/.NC) file into
 * exact 3D backplot segments for CIMCO-style visualization & line-synced simulation.
 */
export function parseGcodeForBackplot(ncText: string, fileName = 'program.nc'): ParsedNcBackplot {
  const rawLines = ncText.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')

  const segments: BackplotSegment[] = []
  const lineToSegIndex: Record<number, number> = {}
  const toolComments: Record<number, string> = {}

  // Modal machine state
  let modalG: 0 | 1 | 2 | 3 = 0
  let isIncremental = false // G90 = false, G91 = true
  let curX = 0
  let curY = 0
  let curZ = 0
  let hasXY = false
  let curTool = 1
  let curFeed = 1000
  let curSpindle = 0

  let distAcc = 0
  let totalCutLengthMm = 0
  let strokeId = -1

  let minX = Infinity
  let minY = Infinity
  let maxX = -Infinity
  let maxY = -Infinity

  const toolMap = new Map<
    number,
    { segmentCount: number; cutLengthMm: number; minZ: number; maxZ: number; firstLine: number }
  >()

  const recordTool = (t: number, lineNum: number, cutLen: number, z0: number, z1: number) => {
    let info = toolMap.get(t)
    if (!info) {
      info = {
        segmentCount: 0,
        cutLengthMm: 0,
        minZ: Math.min(z0, z1),
        maxZ: Math.max(z0, z1),
        firstLine: lineNum,
      }
      toolMap.set(t, info)
    }
    info.segmentCount++
    info.cutLengthMm += cutLen
    if (z0 < info.minZ) info.minZ = z0
    if (z1 < info.minZ) info.minZ = z1
    if (z0 > info.maxZ) info.maxZ = z0
    if (z1 > info.maxZ) info.maxZ = z1
  }

  const updateBBox = (x: number, y: number) => {
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
  }

  for (let i = 0; i < rawLines.length; i++) {
    const lineNumber = i + 1
    const raw = rawLines[i].trim()
    if (!raw || raw === '%') continue

    // Extract tool comment labels like "( T2 | 3 开粗 | H2 ... )"
    const commentMatch = raw.match(/\(\s*T(\d+)\s*\|([^)]+)\)/i)
    if (commentMatch) {
      const tNum = parseInt(commentMatch[1], 10)
      toolComments[tNum] = commentMatch[2].split('|')[0].trim()
    }

    // Strip parenthesized comments & semicolon comments
    const codeOnly = raw
      .replace(/\([^)]*\)/g, ' ')
      .replace(/;.*$/, '')
      .trim()
    if (!codeOnly) continue
    if (/^O\d+/i.test(codeOnly)) continue

    // Parse word tokens like G0, G90, X238.081, I-.421, T2, M6, F4000., S50000
    const tokenRegex = /([A-Za-z])\s*([-+]?(?:\d+\.?\d*|\.\d+))/g
    let match: RegExpExecArray | null

    let hasG28 = false
    let hasX = false
    let hasY = false
    let hasZ = false
    let hasI = false
    let hasJ = false
    let hasR = false

    let xVal = 0
    let yVal = 0
    let zVal = 0
    let iVal = 0
    let jVal = 0
    let rVal = 0

    while ((match = tokenRegex.exec(codeOnly)) !== null) {
      const letter = match[1].toUpperCase()
      const num = parseFloat(match[2])
      if (Number.isNaN(num)) continue

      switch (letter) {
        case 'G': {
          const gCode = Math.round(num)
          if (gCode === 0) modalG = 0
          else if (gCode === 1) modalG = 1
          else if (gCode === 2) modalG = 2
          else if (gCode === 3) modalG = 3
          else if (gCode === 90) isIncremental = false
          else if (gCode === 91) isIncremental = true
          else if (gCode === 28) hasG28 = true
          break
        }
        case 'X':
          hasX = true
          xVal = num
          break
        case 'Y':
          hasY = true
          yVal = num
          break
        case 'Z':
          hasZ = true
          zVal = num
          break
        case 'I':
          hasI = true
          iVal = num
          break
        case 'J':
          hasJ = true
          jVal = num
          break
        case 'R':
          hasR = true
          rVal = num
          break
        case 'T':
          curTool = Math.round(num)
          break
        case 'F':
          curFeed = num
          break
        case 'S':
          curSpindle = num
          break
      }
    }

    // Ignore G28 machine-home return moves so they don't pollute part bounding box or draw stray home lines
    if (hasG28) {
      continue
    }

    if (!hasX && !hasY && !hasZ) {
      continue
    }

    const nextX = hasX ? (isIncremental ? curX + xVal : xVal) : curX
    const nextY = hasY ? (isIncremental ? curY + yVal : yVal) : curY
    const nextZ = hasZ ? (isIncremental ? curZ + zVal : zVal) : curZ

    // First positioning move before we have a valid XY coordinate: teleport without drawing line from (0,0)
    if (!hasXY) {
      if (hasX || hasY) {
        curX = nextX
        curY = nextY
        curZ = nextZ
        hasXY = true
        updateBBox(curX, curY)
      } else {
        curZ = nextZ
      }
      continue
    }

    const dx = nextX - curX
    const dy = nextY - curY
    const dz = nextZ - curZ
    const xyLen = Math.hypot(dx, dy)
    const d3Len = Math.hypot(dx, dy, dz)

    if (d3Len < 1e-5 && !(modalG === 2 || modalG === 3)) {
      continue
    }

    const isArc = (modalG === 2 || modalG === 3) && (hasI || hasJ || hasR)
    const isCut = modalG !== 0 && xyLen > 1e-5

    if (isCut) {
      const prevSeg = segments[segments.length - 1]
      if (!prevSeg || !prevSeg.isCut || prevSeg.toolNumber !== curTool) {
        strokeId++
      }
    }

    if (isArc) {
      const cw = modalG === 2
      let cx = curX + iVal
      let cy = curY + jVal

      if (!hasI && !hasJ && hasR && xyLen > EPSILON) {
        const center = computeArcCenterFromRadius(
          { x: curX, y: curY },
          { x: nextX, y: nextY },
          rVal,
          cw
        )
        if (center) {
          cx = center.x
          cy = center.y
        }
      }

      const radius = Math.hypot(curX - cx, curY - cy)
      if (radius > 1e-4) {
        const startAng = Math.atan2(curY - cy, curX - cx)
        let endAng = Math.atan2(nextY - cy, nextX - cx)
        // Full circle case (start == end)
        if (xyLen < 1e-4) {
          endAng = cw ? startAng - Math.PI * 2 : startAng + Math.PI * 2
        }

        const arcPts = discretizeArc(cx, cy, radius, startAng, endAng, !cw, 0.03, true)
        if (arcPts.length > 0) {
          arcPts[0] = { x: curX, y: curY }
          arcPts[arcPts.length - 1] = { x: nextX, y: nextY }
        }

        const stepCount = Math.max(1, arcPts.length - 1)
        for (let k = 1; k < arcPts.length; k++) {
          const p0 = arcPts[k - 1]
          const p1 = arcPts[k]
          const za = curZ + (dz * (k - 1)) / stepCount
          const zb = curZ + (dz * k) / stepCount
          const segLen = Math.max(0.005, Math.hypot(p1.x - p0.x, p1.y - p0.y, zb - za))

          segments.push({
            lineNumber,
            toolNumber: curTool,
            kind: cw ? 'arc-cw' : 'arc-ccw',
            x0: p0.x,
            y0: p0.y,
            z0: za,
            x1: p1.x,
            y1: p1.y,
            z1: zb,
            feed: curFeed,
            spindle: curSpindle,
            distStart: distAcc,
            distEnd: distAcc + segLen,
            isCut: true,
            strokeId,
          })
          distAcc += segLen
          totalCutLengthMm += segLen
          updateBBox(p1.x, p1.y)
          recordTool(curTool, lineNumber, segLen, za, zb)
        }
        lineToSegIndex[lineNumber] = segments.length - 1
      }
    } else {
      const kind: BackplotMoveKind = modalG === 0 ? 'rapid' : 'linear'
      const simLen = kind === 'rapid' ? Math.min(d3Len * 0.25, 16) : Math.max(0.005, d3Len)
      segments.push({
        lineNumber,
        toolNumber: curTool,
        kind,
        x0: curX,
        y0: curY,
        z0: curZ,
        x1: nextX,
        y1: nextY,
        z1: nextZ,
        feed: curFeed,
        spindle: curSpindle,
        distStart: distAcc,
        distEnd: distAcc + simLen,
        isCut,
        strokeId,
      })
      distAcc += simLen
      if (isCut) {
        totalCutLengthMm += d3Len
      }
      if (hasX || hasY) {
        updateBBox(nextX, nextY)
      }
      recordTool(curTool, lineNumber, isCut ? d3Len : 0, curZ, nextZ)
      lineToSegIndex[lineNumber] = segments.length - 1
    }

    curX = nextX
    curY = nextY
    curZ = nextZ
  }

  const bbox: BoundingBox =
    minX <= maxX
      ? {
          minX,
          minY,
          maxX,
          maxY,
          width: maxX - minX,
          height: maxY - minY,
        }
      : { minX: 0, minY: 0, maxX: 0, maxY: 0, width: 0, height: 0 }

  const tools: BackplotToolSummary[] = Array.from(toolMap.entries())
    .sort((a, b) => a[0] - b[0])
    .map(([toolNumber, info]) => ({
      toolNumber,
      label: toolComments[toolNumber] || `刀具 T${toolNumber}`,
      segmentCount: info.segmentCount,
      cutLengthMm: Math.round(info.cutLengthMm * 10) / 10,
      minZ: Math.round(info.minZ * 1000) / 1000,
      maxZ: Math.round(info.maxZ * 1000) / 1000,
      firstLine: info.firstLine,
    }))

  return {
    fileName,
    rawLines,
    segments,
    tools,
    bbox,
    totalSimDist: distAcc,
    totalCutLengthMm: Math.round(totalCutLengthMm * 10) / 10,
    lineToSegIndex,
  }
}

function computeArcCenterFromRadius(
  p1: Point2D,
  p2: Point2D,
  rSigned: number,
  cw: boolean
): Point2D | null {
  const dx = p2.x - p1.x
  const dy = p2.y - p1.y
  const d = Math.hypot(dx, dy)
  const r = Math.abs(rSigned)
  if (d < EPSILON || r < d * 0.5 - 1e-4) return null

  const h = Math.sqrt(Math.max(0, r * r - (d * d) / 4))
  const mx = (p1.x + p2.x) * 0.5
  const my = (p1.y + p2.y) * 0.5
  const nx = -dy / d
  const ny = dx / d

  // Sign picks minor vs major arc according to CW/CCW and sign of R
  const side = (cw ? -1 : 1) * (rSigned >= 0 ? 1 : -1)
  return { x: mx + nx * h * side, y: my + ny * h * side }
}
