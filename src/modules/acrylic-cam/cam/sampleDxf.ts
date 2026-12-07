/**
 * Built-in sample DXF files for instant testing and demonstration of AcrylicCAM.
 * Includes CIRCLE, LWPOLYLINE (with bulge arcs), LINE, ARC entities,
 * inner holes, and intentionally unclosed auxiliary construction lines to verify auto-filtering.
 */

export interface SampleDxfPreset {
  id: string
  name: string
  description: string
  dxfContent: string
}

/**
 * Classic rounded-rectangle keychain with a circular top ear, a 4mm keyring hole,
 * an inner diamond decorative cutout, and stray unclosed construction/dimension lines.
 * Placed at non-zero coordinates (e.g. X: 35..85, Y: 25..100) to demonstrate auto-zeroing!
 */
function buildClassicKeychainDxf(): string {
  // Outer contour built from connected LINE + ARC entities (testing endpoint stitching & arc discretization!)
  // Width = 44 mm (x from 40 to 84), Body height = 56 mm (y from 20 to 76), corner radius R = 8 mm
  // Plus a top keyring tab centered at x=62, radius 7mm protruding above y=76
  // Let's keep outer contour a clean, mathematically exact closed loop of LINE + ARC segments:
  // Rounded rectangle: x in [40, 84], y in [20, 80], corner radius = 10mm
  // Bottom edge: (50, 20) -> (74, 20)
  // Bottom-right arc: center (74, 30), r=10, 270 deg -> 360 deg
  // Right edge: (84, 30) -> (84, 70)
  // Top-right arc: center (74, 70), r=10, 0 deg -> 90 deg
  // Top edge: (74, 80) -> (50, 80)
  // Top-left arc: center (50, 70), r=10, 90 deg -> 180 deg
  // Left edge: (40, 70) -> (40, 30)
  // Bottom-left arc: center (50, 30), r=10, 180 deg -> 270 deg

  const lines: string[] = [
    '0', 'SECTION',
    '2', 'HEADER',
    '9', '$INSUNITS',
    '70', '4',
    '0', 'ENDSEC',
    '0', 'SECTION',
    '2', 'ENTITIES',

    // --- Outer contour composed of 4 LINE + 4 ARC entities (offset from origin at X=40..84, Y=20..80) ---
    // Bottom line
    '0', 'LINE', '8', 'OUTER',
    '10', '50.0', '20', '20.0', '30', '0.0',
    '11', '74.0', '21', '20.0', '31', '0.0',
    // Bottom-right arc (270 -> 360 deg)
    '0', 'ARC', '8', 'OUTER',
    '10', '74.0', '20', '30.0', '30', '0.0',
    '40', '10.0', '50', '270.0', '51', '360.0',
    // Right line
    '0', 'LINE', '8', 'OUTER',
    '10', '84.0', '20', '30.0', '30', '0.0',
    '11', '84.0', '21', '70.0', '31', '0.0',
    // Top-right arc (0 -> 90 deg)
    '0', 'ARC', '8', 'OUTER',
    '10', '74.0', '20', '70.0', '30', '0.0',
    '40', '10.0', '50', '0.0', '51', '90.0',
    // Top line
    '0', 'LINE', '8', 'OUTER',
    '10', '74.0', '20', '80.0', '30', '0.0',
    '11', '50.0', '21', '80.0', '31', '0.0',
    // Top-left arc (90 -> 180 deg)
    '0', 'ARC', '8', 'OUTER',
    '10', '50.0', '20', '70.0', '30', '0.0',
    '40', '10.0', '50', '90.0', '51', '180.0',
    // Left line
    '0', 'LINE', '8', 'OUTER',
    '10', '40.0', '20', '70.0', '30', '0.0',
    '11', '40.0', '21', '30.0', '31', '0.0',
    // Bottom-left arc (180 -> 270 deg)
    '0', 'ARC', '8', 'OUTER',
    '10', '50.0', '20', '30.0', '30', '0.0',
    '40', '10.0', '50', '180.0', '51', '270.0',

    // --- Inner Hole 1: 4.0 mm keyring CIRCLE at top center (62, 72) ---
    '0', 'CIRCLE', '8', 'HOLES',
    '10', '62.0', '20', '72.0', '30', '0.0',
    '40', '2.0',

    // --- Inner Hole 2: Rounded decorative window LWPOLYLINE (closed with bulge) ---
    '0', 'LWPOLYLINE', '8', 'HOLES',
    '90', '4',
    '70', '1',
    '10', '54.0', '20', '34.0', '42', '0.25',
    '10', '70.0', '20', '34.0', '42', '0.25',
    '10', '70.0', '20', '54.0', '42', '0.25',
    '10', '54.0', '20', '54.0', '42', '0.25',

    // --- Unclosed auxiliary / dimension guide lines (should be auto-filtered!) ---
    '0', 'LINE', '8', 'AUX_DIM',
    '10', '35.0', '20', '12.0', '30', '0.0',
    '11', '89.0', '21', '12.0', '31', '0.0',
    '0', 'LINE', '8', 'AUX_DIM',
    '10', '62.0', '20', '15.0', '30', '0.0',
    '11', '62.0', '21', '85.0', '31', '0.0',

    '0', 'ENDSEC',
    '0', 'EOF',
  ]

  return lines.join('\n')
}

/**
 * Shield / badge style acrylic keychain with circular keyring hole + two side holes,
 * defined via LWPOLYLINE + CIRCLE.
 */
function buildBadgeKeychainDxf(): string {
  // Badge with rounded bottom and ear on top
  const lines: string[] = [
    '0', 'SECTION',
    '2', 'HEADER',
    '9', '$INSUNITS',
    '70', '4',
    '0', 'ENDSEC',
    '0', 'SECTION',
    '2', 'ENTITIES',

    // Outer contour: closed LWPOLYLINE with bulges (capsule / shield shape, ~50x62mm)
    '0', 'LWPOLYLINE', '8', 'OUTER',
    '90', '6',
    '70', '1',
    '10', '15.0', '20', '10.0', '42', '0.41421356', // bottom semicircle-ish curve
    '10', '65.0', '20', '10.0', '42', '0.0',
    '10', '65.0', '20', '52.0', '42', '0.35',
    '10', '48.0', '20', '64.0', '42', '0.6', // top ear arc
    '10', '32.0', '20', '64.0', '42', '0.35',
    '10', '15.0', '20', '52.0', '42', '0.0',

    // Keyring hole (radius 2.2mm -> diameter 4.4mm)
    '0', 'CIRCLE', '8', 'HOLES',
    '10', '40.0', '20', '62.0', '30', '0.0',
    '40', '2.2',

    // Central circular decorative cutout (diameter 14mm)
    '0', 'CIRCLE', '8', 'HOLES',
    '10', '40.0', '20', '34.0', '30', '0.0',
    '40', '7.0',

    // Open border tick mark (should be filtered out)
    '0', 'LWPOLYLINE', '8', 'FRAME',
    '90', '3',
    '70', '0',
    '10', '5.0', '20', '5.0',
    '10', '75.0', '20', '5.0',
    '10', '75.0', '20', '75.0',

    '0', 'ENDSEC',
    '0', 'EOF',
  ]

  return lines.join('\n')
}

export const SAMPLE_DXF_PRESETS: SampleDxfPreset[] = [
  {
    id: 'classic-keychain',
    name: '圆角亚克力钥匙扣 (44×60mm)',
    description: '含 LINE+ARC 外轮廓、Ø4mm 挂孔、圆角镂空窗及 2 条未闭合标注辅助线',
    dxfContent: buildClassicKeychainDxf(),
  },
  {
    id: 'badge-keychain',
    name: '徽章造型挂牌 (50×69mm)',
    description: '含带凸度 LWPOLYLINE 轮廓、顶部挂孔、中心圆孔及开放辅助边框',
    dxfContent: buildBadgeKeychainDxf(),
  },
]
