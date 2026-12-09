import { parseNodes, revealTag, type SvgNode } from './svgLayerService.ts'

/** Select back artwork while retaining definitions, cutlines and source transforms. */
export function backLayerSvg(svg: string, fitFirstImage = false, sourceImages?: readonly { layerRole?: string }[]): string {
  const nodes = parseNodes(svg)
  const images = nodes.filter(node => node.tag === 'image' && !node.resource)
  if (!images.length) return svg

  const roles = sourceImages?.length === images.length ? sourceImages.map(image => image.layerRole) : []
  const explicitBack = roles.indexOf('back')
  const backIndex = explicitBack >= 0 ? explicitBack : 0
  const first = images[backIndex]
  const kept = images.filter((_image, index) => index === backIndex || roles[index] === 'window'
    || (!roles[index] && roles.length === 3 && index === 1 && explicitBack < 0))
  const patches = images.filter(image => !kept.includes(image)).map(image => ({ start: image.start, end: image.end, text: '' }))
  const visible = new Set<SvgNode>()
  for (const image of kept) {
    for (let node: SvgNode | undefined = image; node; node = node.parent) {
      const style = node.attributes.get('style') ?? ''
      if (node.attributes.get('display') === 'none' || /^(?:hidden|collapse)$/.test(node.attributes.get('visibility') ?? '')
        || /(?:display\s*:\s*none|visibility\s*:\s*(?:hidden|collapse))/i.test(style)) visible.add(node)
    }
  }
  const root = nodes[0]
  const crop = fitFirstImage && kept.length === 1 ? standeeBackViewport(first, root) : undefined
  const rootHidden = crop ? visible.delete(root) : false
  for (const node of visible) {
    patches.push({ start: node.start, end: node.openEnd, text: revealTag(svg.slice(node.start, node.openEnd)) })
  }
  if (crop) {
    const [x, y, width, height] = crop
    let opening = svg.slice(root.start, root.openEnd)
    if (root.attributes.get('viewbox')) opening = opening.replace(/\sviewBox\s*=\s*(?:"[^"]*"|'[^']*')/i, '')
    opening = opening.replace(/\s(?:width|height)\s*=\s*(?:"[^"]*"|'[^']*')/gi, '')
    opening = opening.replace(/>$/, ` width="${width}" height="${height}" viewBox="${x} ${y} ${width} ${height}">`)
    patches.push({ start: root.start, end: root.openEnd, text: rootHidden ? revealTag(opening) : opening })
  }
  let output = svg
  for (const { start, end, text } of patches.sort((a, b) => b.start - a.start)) output = output.slice(0, start) + text + output.slice(end)
  return output
}

function standeeBackViewport(image: SvgNode, root: SvgNode) {
  // These coordinates share root user space only when there is no intervening
  // viewport or transform. Preserve the authored viewport on layered designs.
  for (let node: SvgNode | undefined = image; node; node = node.parent) {
    if (node.attributes.has('transform') || (node.tag === 'svg' && node !== root)) return
  }
  const x = Number(image.attributes.get('x') ?? 0)
  const y = Number(image.attributes.get('y') ?? 0)
  const width = Number(image.attributes.get('width'))
  const height = Number(image.attributes.get('height'))
  if ([x, y, width, height].every(Number.isFinite) && width > 0 && height > 0) return [x, y, width, height]
}
