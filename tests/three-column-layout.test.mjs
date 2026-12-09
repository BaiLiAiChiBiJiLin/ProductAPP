import test from 'node:test'
import assert from 'node:assert/strict'

test('a small combined sticker and keychain batch fits on one page without mixing their rows', () => {
  const assets = ['Stickers', 'Keychains', 'Keychains'].map((productName, i) => ({ id: `mixed-${i}`, name: `mixed-${i}`, productId: productName,
    productName, width: 70, height: 90, attributes: {}, svg: '<svg/>', previewUrl: '', thumbnailUrl: '' }))
  const pages = paginateAssets(assets)
  assert.equal(pages.length, 1)
  assert.equal(pages[0].imageGroups.length, 3)
  assert.notEqual(pages[0].imageGroups[0].y, pages[0].imageGroups[1].y)
})
import { paginateAssets, autoArrangePages } from '../src/modules/schematic/services/paginationService.ts'
import { dimensionGroups, imageDimensionMarkerLayout, dimensionForItem, rulerDimensionLabel, physicalSourceSize, formatDimensionNumber } from '../src/modules/schematic/services/imageDimensionService.ts'

import { artworkBounds, defaultLayoutBounds, GROUP_GAP, HEADER_BLOCK_HEIGHT, PAPER_HEIGHT, PAPER_WIDTH, pageSvg } from '../src/model.ts'
import { imageDetailsLayout } from '../src/modules/schematic/services/imageDetailsLayoutService.ts'
const asset = (id, productName = 'Keychains', attributes = {}, productGroupId = '') => ({ id, name: id, productId: productName, productName, width: 100, height: 120, svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 120"><rect width="100" height="120" fill="red"/></svg>', previewUrl: '', thumbnailUrl: '', attributes, productGroupId })

test('mixed custom product group retains ordinary members with its photo holder', () => {
 const sources = ['pen cli', 'pen cli', 'pen cli', 'pen cli', '照片夹'].map((name, i) => ({
  ...asset(`mixed-${i}`, name, {}, 'saved-mixed-group'), productGroupPosition: i + 1,
 }))
 const pages = paginateAssets(sources)
 const groups = pages.flatMap(page => page.imageGroups)
 assert.equal(groups.length, 1)
 assert.equal(groups[0].itemIds.length, 5)
 assert.deepEqual(pages.flatMap(page => page.items).map(item => item.assetId), sources.map(asset => asset.id))
 assert.deepEqual(pages.flatMap(page => page.items).slice(0, 4).map(item => item.caption), ['Example', 'Front', 'Inside', 'Back'])
 const rearranged = autoArrangePages(pages, 1, sources, defaultLayoutBounds)
 assert.equal(rearranged.flatMap(page => page.imageGroups).length, 1)
 assert.equal(rearranged.flatMap(page => page.items).length, 5)
})

test('Stickers pages keep their blank slots and do not backfill other products', () => {
 const sources = [asset('sticker', 'Stickers'), ...Array.from({ length: 12 }, (_, index) => asset(`keychain-${index}`, 'Keychains'))]
 const pages = paginateAssets(sources)
 const stickerPage = pages.find(page => page.imageGroups.some(group => group.protectPageFill))
 assert.ok(stickerPage)
 const stickerGroup = stickerPage.imageGroups.find(group => group.protectPageFill)
 assert.ok(stickerGroup)
 assert.equal(stickerPage.imageGroups.filter(group => Math.abs(group.y - stickerGroup.y) < 1e-7).length, 1)
 assert.equal(stickerPage.imageGroups[0].productKey, 'stickers')
})

test('keychain rows use remaining sticker page space and paper has its own page', () => {
 const sources = [
  ...Array.from({ length: 8 }, (_, index) => asset(`sticker-${index}`, 'Clear Stickers')),
  ...Array.from({ length: 12 }, (_, index) => asset(`keychain-${index}`, 'Keychains')),
  asset('banner', 'Glossy Paper Banner', { 'Print Option': 'Double Sided Different Design' }),
 ]
 const pages = paginateAssets(sources)
 const stickerPage = pages.find(page => page.imageGroups.some(group => group.productKey === 'clear stickers'))
 assert.ok(stickerPage.imageGroups.some(group => group.productKey === 'keychains'))
 const paper = pages.find(page => page.items.some(item => item.assetId === 'banner'))
 assert.equal(paper.items.length, 2)
 assert.equal(paper.items.find(item => item.derivedFrom).mirrorX, false)
})

test('photo holder roles retain compressed size differences and their original aspect ratios', () => {
 for (const name of ['Photocard Holders','照片夹']) {
  const sources=['Example','Front','Inside','Back','extra'].map((id,i)=>({...asset(id,name,{},'holder'),width:300-i*30,height:60,sourceGroupWidthMm:75-i*7.5,sourceGroupHeightMm:15}))
  const [page]=paginateAssets(sources)
  const roles=page.items.slice(0,4)
  const group=page.imageGroups[0]
  for(const [index,item] of roles.slice(1).entries()) {
   const cell=group.imageCells.find(c=>c.itemId===item.id)
   assert.equal(cell.width,group.width/3)
   assert.ok(Math.abs(item.x-(group.x+(index+0.5)*group.width/3))<1e-7)
   assert.ok(group.y+group.detailsHeight<=cell.y+1e-7)
  }
  for(const item of roles) assert.ok(Math.abs(item.w / roles[0].w - Math.sqrt(sources.find(source=>source.id===item.assetId).sourceGroupWidthMm / sources[0].sourceGroupWidthMm))<1e-7)
  for(const item of page.items) {
   const source=sources.find(s=>s.id===item.assetId)
   const cell=group.imageCells.find(cell=>cell.itemId===item.id)
   assert.ok(item.w<=cell.width && item.h<=cell.height)
   assert.ok(Math.abs(item.w/item.h-source.width/source.height)<1e-7)
  }
 }
})

test('portrait holder roles use four equal columns and keep each note under its image', () => {
 const assets = ['Example','Front','Inside','Back'].map((id, index) => ({
  ...asset(id, 'Shaker', {}, 'portrait-holder'), width: 60 + index, height: 120,
  note: index === 1 ? 'front note' : undefined, productGroupPosition: index + 1,
 }))
 const [page] = paginateAssets(assets)
 const group = page.imageGroups[0]
 const roles = page.items.slice(0, 4)
 assert.deepEqual(roles.map(item => item.caption), ['Example','Front','Inside','Back'])
 const imageWidth = group.detailsX - group.x
 assert.ok(roles.every((item, index) => Math.abs(item.x - (group.x + imageWidth * (index + .5) / 4)) < 1e-7))
 assert.equal(roles[1].note, 'front note')
 assert.ok(roles.every(item => {
  const cell = group.imageCells.find(cell => cell.itemId === item.id)
  return item.y - item.h / 2 >= cell.y && item.y + item.h / 2 <= cell.y + cell.height
 }))
 assert.match(pageSvg(page, new Map(assets.map(item => [item.id, item]))), />front note</)
})

test('an empty Example slot merges Front/Inside/Back into the Example area', () => {
 const assets = ['front', 'inside', 'back'].map((id, index) => ({
  ...asset(id, 'Shaker', {}, 'empty-example'), width: 60 + index, height: 120,
  productGroupPosition: index + 2,
 }))
 const [page] = paginateAssets(assets)
 const group = page.imageGroups[0]
 assert.equal(group.emptyExample, true)
 assert.equal(group.emptyExampleMerged, true)
 assert.deepEqual(page.items.map(item => item.caption), ['Front', 'Inside', 'Back'])
 assert.equal(group.imageCells.some(cell => cell.label === 'Example'), false)
 const imageWidth = group.detailsX - group.x
 assert.ok(page.items.every((item, index) => Math.abs(item.x - (group.x + imageWidth * (index + .5) / 3)) < 1e-7))
 assert.equal(page.items[0].suppressRuler, false)
 assert.equal(page.items[1].suppressRuler, true)
 assert.equal(page.items[2].suppressRuler, true)
 assert.doesNotMatch(pageSvg(page, new Map(assets.map(item => [item.id, item]))), />Example</)
 const rearranged = autoArrangePages([page], 1, assets, defaultLayoutBounds)[0]
 assert.equal(rearranged.imageGroups[0].emptyExample, true)
 assert.equal(rearranged.imageGroups[0].emptyExampleMerged, true)
 assert.equal(rearranged.imageGroups[0].imageCells.some(cell => cell.label === 'Example'), false)
})

test('Front Side Epoxy does not consume the Front slot of a saved holder group', () => {
 const sources = Array.from({ length: 5 }, (_, i) => ({
  ...asset(`epoxy-${i}`, '照片夹', { 'Epoxy Style': 'Front Side Epoxy' }, 'epoxy-group'),
  productGroupPosition: i + 1,
 }))
 const items = paginateAssets(sources).flatMap(page => page.items)
 assert.deepEqual(items.slice(0, 4).map(item => item.caption), ['Example', 'Front', 'Inside', 'Back'])
 assert.deepEqual(items.map(item => item.assetId), sources.map(source => source.id))
})
test('vertical different-design pair with Finish uses identical front and back dimensions', () => {
 const source={...asset('pair','Keychains',{'Print Option':'Double Sided Different Design',Finish:'Epoxy'}),width:80,height:140}
 const [page]=paginateAssets([source])
 const [front,back]=page.items
 assert.equal(front.w,back.w);assert.equal(front.h,back.h)
 const group=page.imageGroups[0]
 assert.ok(back.y+back.h/2<=group.y+group.height-16+1e-7)
})

test('standee finish excludes numeric flags while preserving the real process from its members', () => {
 const assets = [asset('front','Acrylic Standees',{'工艺':'1',Finish:'Front Side Epoxy'},'g'), asset('base','Acrylic Standees',{Finish:'1'},'g')]
 const [page] = paginateAssets(assets)
 assert.equal(page.imageGroups[0].details.finish, 'Front Side Epoxy')
 const svg = pageSvg(page,new Map(assets.map(a=>[a.id,a])))
 assert.ok(svg.includes('>Front Side Epoxy</text>'))
 assert.ok(!svg.includes('>1 / Front Side Epoxy</text>'))
})

test('group finish summary hides numeric quantities and the no-additional-technique default', () => {
 const assets = [asset('finish-a', 'Acrylic Standees', { '工艺': '1' }, 'g'), asset('finish-b', 'Acrylic Standees', { '工艺': 'No Additional Technique' }, 'g')]
 const [page] = paginateAssets(assets)
 assert.equal(page.imageGroups[0].details.finish, '')
})

test('Finish overlays a single line without changing group height or pagination', () => {
 const assets = [asset('finish', 'Keychains', { Finish: 'Epoxy' })]
 const [page] = paginateAssets(assets, 1000)
 const group = page.imageGroups[0]
 const item = page.items[0]
 const [plain] = paginateAssets([asset('finish', 'Keychains')], 1000)
 assert.equal(group.height, plain.imageGroups[0].height)
 assert.ok(item.y < plain.items[0].y)
 assert.ok(item.y + item.h / 2 <= group.y + group.height - 16 + 1e-7)
 const svg = pageSvg(page, new Map(assets.map(asset => [asset.id, asset])))
 assert.match(svg, /text-anchor="end"[^>]*font-size="11"[^>]*fill="#ff4d4f">Epoxy/)
})
test('a group with one image centers the artwork vertically inside its image cell', () => {
 const source = { ...asset('single-center'), width: 100, height: 45 }
 const [page] = paginateAssets([source])
 const group = page.imageGroups[0], item = page.items[0], cell = group.imageCells[0]
 const top = 14, bottom = 14
 assert.ok(Math.abs(item.y - (cell.y + (cell.height + top - bottom) / 2)) < 1e-7)
 assert.ok(item.y - item.h / 2 >= cell.y + top - 1e-7)
 assert.ok(item.y + item.h / 2 <= cell.y + cell.height - bottom + 1e-7)
})
test('image properties clamp to the group right edge when an old layout has stale detail geometry', () => {
 const group={...asset('details'),x:100,y:20,width:180,height:120,detailsX:70,detailWidth:240,details:{size:'50 mm',qt:'1',finish:'',fields:[]}}
 const layout=imageDetailsLayout(group)
 assert.ok(layout.x >= group.x)
 assert.ok(layout.x + layout.width <= group.x + group.width + 1e-7)
 assert.equal(layout.width,Math.max(1,group.width-1-8))
})
test('v2 ordinary arrangement uses three columns and fits proportionally within each image cell', () => {
 const assets = Array.from({length: 20}, (_,i) => asset(String(i)))
 const pages = paginateAssets(assets, 1000)
 assert.equal(new Set(pages[0].imageGroups.slice(0,3).map(g=>g.x)).size,3)
 for(const page of pages) for(const item of page.items) { const original = physicalSourceSize(assets.find(a=>a.id===item.assetId)); const cell = page.imageGroups.flatMap(g=>g.imageCells).find(c=>c.itemId===item.id); assert.ok(Math.abs(item.w/item.h-original.width/original.height)<1e-8); assert.ok(item.x-item.w/2>=cell.x); assert.ok(item.x+item.w/2<=cell.x+cell.width); assert.ok(item.y+item.h/2<=cell.y+cell.height) }
 assert.equal(pages.flatMap(p=>p.items).length,20)
})

test('small wide artwork fills its cell while ruler and physical label stay inside the group', () => {
 const source = { ...asset('wide'), width: 20, height: 10, sourceGroupWidthMm: 5, sourceGroupHeightMm: 2.5 }
 const [page] = paginateAssets([source])
 const item = page.items[0], cell = page.imageGroups[0].imageCells[0]
 assert.ok(item.w <= cell.width - 4)
 assert.ok(item.x + item.w / 2 <= page.imageGroups[0].detailsX)
 assert.equal(item.w / item.h, 2)
 assert.ok(Math.abs(item.w - (cell.width - 4)) < 1e-7)
 const marker = imageDimensionMarkerLayout(dimensionGroups(page)[0], page, new Map([[source.id, source]]))
 assert.equal(marker.label, '5.0 mm')
 assert.ok(marker.x1 >= cell.x && marker.x2 <= cell.x + cell.width)
 assert.equal(marker.x1,item.x-item.w/2)
 assert.equal(marker.x2,item.x+item.w/2)
 assert.equal(marker.extension[1][0],item.x+item.w/2)
 assert.ok(marker.textY - 7 >= cell.y)
 assert.equal(source.sourceGroupWidthMm, 5)
})
test('v2 holder reserves half area, explicit roles and third-row rulers', () => {
 const assets = ['Example','Front','Inside','Back','bead1','bead2'].map(id=>asset(id,'Photocard Holders',{},'group'))
 const [page] = paginateAssets(assets,1000)
 assert.equal(page.imageGroups[0].height,(PAPER_HEIGHT-defaultLayoutBounds.top-defaultLayoutBounds.bottom)/2-HEADER_BLOCK_HEIGHT-2*GROUP_GAP)
 assert.deepEqual(page.items.slice(0,4).map(i=>i.caption),['Example','Front','Inside','Back'])
 assert.deepEqual(page.items.slice(0,4).map(i=>!!i.suppressRuler),[false,true,true,true])
 assert.equal(dimensionGroups(page).length,3)
})
test('v2 double sided ordinary products have a vertical mirrored back without ruler', () => {
 const [page] = paginateAssets([asset('a','Keychains',{'Print Option':'Double Sided Different Design'})])
 assert.equal(page.items.length,2); const [front,back]=page.items
 assert.equal(front.caption,'Front'); assert.equal(back.caption,'Back'); assert.ok(back.y>front.y); assert.equal(back.mirrorX,true); assert.equal(back.derivedFrom,front.id); assert.equal(dimensionGroups(page).length,1)
 assert.match(pageSvg(page,new Map([['a',asset('a')]])),/scale\(-1 1\)/)
})
test('v2 standees put last base beside the main artwork and mirror only different-design members horizontally', () => {
 const assets = [asset('a','Acrylic Standees',{'Print Option':'Double Sided Different Design'},'g'),asset('b','Acrylic Standees',{},'g'),asset('base','Acrylic Standees',{},'g')]
 const [page]=paginateAssets(assets); const [front,back,other,base]=page.items
 assert.equal(back.y,front.y); assert.ok(back.x>front.x); assert.equal(back.caption,undefined); assert.ok(base.x<page.imageGroups[0].detailsX); assert.equal(other.derivedFrom,undefined)
 assert.equal(base.caption,'base'); assert.equal(base.captionAlign,'left'); assert.equal(base.captionFontSize,7)
 assert.ok(base.x + base.w / 2 <= page.imageGroups[0].detailsX + 1e-7)
 assert.ok(base.y - base.h / 2 >= page.imageGroups[0].y - 1e-7)
})
test('different-design standees span two of three base columns with a matching Front/Back header through reordering', () => {
 const assets=Array.from({length:12},(_,i)=>asset(`stand-${i}`,'Broken Glass Acrylic Standees',{'Print Option':'Double Sided Different Design'}))
 const columnWidth=(PAPER_WIDTH-artworkBounds(defaultLayoutBounds).left-artworkBounds(defaultLayoutBounds).right-2*GROUP_GAP)/3
 let pages=paginateAssets(assets)
 for(const order of [assets,[...assets].reverse(),assets]) {
  pages=autoArrangePages(pages,1,order,defaultLayoutBounds)
  assert.equal(pages.flatMap(p=>p.items).filter(i=>!i.derivedFrom).length,12)
  for(const page of pages) for(const group of page.imageGroups) {
   assert.ok(Math.abs(group.width-(2*columnWidth+GROUP_GAP))<1e-7)
   const header=page.headerBlocks.filter(h=>h.y<group.y).at(-1)
   assert.ok(header.columns.every(c=>c.imageMode==='front-back'))
   assert.equal(header.width,group.width)
   const [front,back]=page.items.filter(i=>group.itemIds.includes(i.id))
   assert.equal(front.y,back.y);assert.equal(front.w,back.w);assert.equal(front.h,back.h)
   assert.ok(back.x>front.x);assert.ok(back.suppressRuler)
   assert.ok(group.x+group.width<=PAPER_WIDTH-defaultLayoutBounds.right+1e-7)
   for(const other of page.imageGroups.filter(g=>g!==group)) assert.ok(group.x+group.width<=other.x || other.x+other.width<=group.x || group.y+group.height<=other.y || other.y+other.height<=group.y)
  }
 }
})
test('same-design standees keep three columns and Front/Back headers; a different-design base alone does not widen the group', () => {
 const assets=Array.from({length:3},(_,i)=>asset(`same-${i}`,'Acrylic Standees',{'Print Option':'Double Sided Same Design'}))
 const [page]=paginateAssets(assets)
 assert.equal(page.headerBlocks[0].columns.length,3)
 assert.ok(page.headerBlocks[0].columns.every(c=>c.imageMode==='front-back'))
 const [basePage]=paginateAssets([asset('front','Acrylic Standees',{},'g'),asset('base','Acrylic Standees',{'Print Option':'Double Sided Different Design'},'g')])
 assert.equal(basePage.imageGroups[0].width,page.imageGroups[0].width)
})
test('single-column products do not fill an unfinished standee row from another product', () => {
 const standees=Array.from({length:3},(_,i)=>asset(`wide-${i}`,'Acrylic Standees',{'Print Option':'Double Sided Different Design'}))
 const singles=Array.from({length:3},(_,i)=>asset(`single-${i}`))
 const [page]=paginateAssets([...standees,...singles])
 const wide=page.imageGroups.find(g=>g.id==='group-wide-0')
 assert.ok(wide)
 assert.equal(page.imageGroups.filter(g=>Math.abs(g.y-wide.y)<1e-7).length,1)
 assert.ok(page.imageGroups.some(g=>g.itemIds.includes('item-single-0')))
})

test('product changes leave unfinished rows open only for the same product', () => {
 const assets = [
  asset('a-1', 'Product A'), asset('a-2', 'Product A'),
  asset('b-1', 'Product B'), asset('b-2', 'Product B'), asset('b-3', 'Product B'),
 ]
 const [page] = paginateAssets(assets)
 const rows = new Map()
 for (const group of page.imageGroups) {
  const row = rows.get(group.y) ?? []
  row.push(group)
  rows.set(group.y, row)
 }
 const orderedRows = [...rows.values()].sort((a, b) => a[0].y - b[0].y)
 assert.equal(orderedRows.length, 2)
 assert.deepEqual(orderedRows[0].map(group => group.productKey), ['product a', 'product a'])
 assert.deepEqual(orderedRows[1].map(group => group.productKey), ['product b', 'product b', 'product b'])
 assert.ok(orderedRows[0].every(group => group.preventRowFill === true))
 assert.ok(orderedRows[1].every(group => !group.preventRowFill))
})
test('v2 chains keep details right and arrange horizontal front/back pairs',()=>{
 const assets=Array.from({length:6},(_,i)=>asset(String(i),'串串',{'Print Option':i%2?'Double Sided Same Design':'Double Sided Different Design'},'g'))
 const [page]=paginateAssets(assets); const g=page.imageGroups[0]
 assert.equal(g.width,(PAPER_WIDTH-artworkBounds(defaultLayoutBounds).left-artworkBounds(defaultLayoutBounds).right-GROUP_GAP)/2)
 for(const item of page.items) assert.ok(item.x+item.w/2<=g.detailsX)
 assert.equal(page.items.filter(i=>i.derivedFrom).length,3)
})
test('chains keep each front/back pair equal while preserving large source-size differences',()=>{
 const makeChain=(id,width,height,option)=>({...asset(id,'串串',{'Print Option':option},'g'),width,height})
 const assets=[makeChain('small',80,80,'Double Sided Different Design'),makeChain('large',300,300,'Double Sided Different Design'),makeChain('medium',150,110,'Double Sided Same Design')]
 const [page]=paginateAssets(assets); const pairs=page.items.filter(item=>item.derivedFrom)
 for(const back of pairs){const front=page.items.find(item=>item.id===back.derivedFrom);assert.ok(front);assert.equal(back.w,front.w);assert.equal(back.h,front.h)}
 const originals=page.items.filter(item=>!item.derivedFrom)
 assert.ok(Math.abs(originals[0].w / originals[1].w - 0.7) < 1e-7, 'real differences remain visible without making the small member unreadable')
 assert.ok(originals.every(item=>item.w>0 && item.h>0))
})
test('near-equal chain members retain gentle differences in their visual longest edges', () => {
 const makeChain = (id, size) => ({...asset(id, '串串', {}, 'g'), width: size, height: size})
 const [page] = paginateAssets([makeChain('small', 100), makeChain('middle', 106), makeChain('large', 112)])
 const originals = page.items.filter(item => !item.derivedFrom)
 const longest = originals.map(item => Math.max(item.w, item.h))
 assert.ok(Math.abs(longest[1]/longest[0]-Math.sqrt(106/100)) < 1e-7)
 assert.ok(Math.abs(longest[2]/longest[0]-Math.sqrt(112/100)) < 1e-7)
})
test('chain scale uses measured source size when the SVG viewport has extra space', () => {
 const sized = (id, width, height) => ({...asset(id, '串串', {}, 'g'), width, height, sourceGroupWidthMm: 42, sourceGroupHeightMm: 42})
 const [page] = paginateAssets([sized('square', 100, 100), sized('portrait', 80, 120)])
 const originals = page.items.filter(item => !item.derivedFrom)
 const longest = originals.map(item => Math.max(item.w, item.h))
 assert.ok(Math.max(...longest) - Math.min(...longest) < 1e-7, 'transparent viewport space must not change the visual longest edge')
 assert.ok(originals[1].w < originals[0].w, 'the source aspect ratio is preserved while the longest edge is normalized')
})
test('v2 unit toggles use source dimensions, one decimal and independent width/height',()=>{
 const a=asset('a','Keychains',{Size:'1.5 in'}); const [page]=paginateAssets([a]); const item=page.items[0]
 assert.equal(dimensionForItem(a,{rulerUnit:'mm'}).label,'38.1 mm')
 assert.equal(dimensionForItem(a,{rulerUnit:'cm'}).label,'3.8 cm')
 assert.equal(dimensionForItem(a,{rulerUnit:'in'}).label,'1.5 in')
 item.rulerWidth=true; item.rulerHeight=true
 const groups=dimensionGroups(page); assert.equal(groups.length,2)
 const markers=groups.map(g=>imageDimensionMarkerLayout(g,page,new Map([['a',a]])))
 assert.deepEqual(markers.map(m=>m.horizontal),[true,false])
 item.rulerWidth=false;item.rulerHeight=false;assert.equal(dimensionGroups(page).length,0)
})

test('dimension display precision uses the requested decimal places for every rounding mode', () => {
  assert.equal(formatDimensionNumber(12.345), '12.3')
  assert.equal(formatDimensionNumber(12.345, 'default', 2), '12.34')
  assert.equal(formatDimensionNumber(12.3, 'default', 2), '12.30')
  assert.equal(formatDimensionNumber(12.345, 'round', 2), '12.35')
 assert.equal(formatDimensionNumber(12.345, 'truncate', 2), '12.34')
 assert.equal(formatDimensionNumber(12.345, 'round', 0), '12')
})

test('v2 repeated rearrangement preserves combination membership and ruler settings', async()=>{
 const {autoArrangePages}=await import('../src/modules/schematic/services/paginationService.ts')
 const {combineImageGroupsAcrossPages}=await import('../src/modules/schematic/services/groupCombinationService.ts')
 const assets=[asset('a'),asset('b'),asset('c')]
 let pages=paginateAssets(assets)
 pages[0].items[0].rulerUnit='in';pages[0].items[0].rulerWidth=true;pages[0].items[0].rulerHeight=false
 pages=combineImageGroupsAcrossPages(pages,pages[0].imageGroups.slice(0,2).map(g=>({pageId:1,groupId:g.id})),assets)
 for(let i=0;i<3;i++){
  pages=autoArrangePages(pages,1,assets,defaultLayoutBounds)
  const group=pages.flatMap(p=>p.imageGroups).find(g=>g.itemIds.length===2)
  assert.ok(group);const item=pages.flatMap(p=>p.items).find(i=>i.assetId==='a')
  assert.equal(item.rulerUnit,'in');assert.equal(item.rulerWidth,true);assert.equal(group.details.size,rulerDimensionLabel(assets[0],item))
 }
})
test('v2 mixed pagination preserves every original exactly once, keeps groups inside page and separated',()=>{
 const assets=[...Array.from({length:7},(_,i)=>asset('o'+i,'Keychains',{'Print Option':'Double Sided Different Design'})),...Array.from({length:5},(_,i)=>asset('s'+i,'Shaker',{},'sh')), ...Array.from({length:16},(_,i)=>asset('x'+i))]
 const pages=paginateAssets(assets)
 assert.deepEqual(pages.flatMap(p=>p.items.filter(i=>!i.derivedFrom).map(i=>i.assetId)).sort(),assets.map(a=>a.id).sort())
 for(const page of pages)for(const g of page.imageGroups){
  assert.ok(g.y+g.height<=PAPER_HEIGHT-defaultLayoutBounds.bottom+1e-7)
  for(const other of page.imageGroups){if(g===other)continue;assert.ok(g.x+g.width<=other.x+1e-7 || other.x+other.width<=g.x+1e-7 || g.y+g.height<=other.y+1e-7 || other.y+other.height<=g.y+1e-7)}
  assert.ok(page.headerBlocks.some(h=>h.y<g.y))
 }
})


// Chain members form a vertical sequence; only derived backs sit beside fronts.
test('chain members stack vertically and retain every size through rearrangement', async () => {
 const { autoArrangePages } = await import('../src/modules/schematic/services/paginationService.ts')
 const assets = [asset('a','串串',{Size:'29.5 mm','Print Option':'Double Sided Different Design'},'g'),asset('b','串串',{Size:'25 mm'},'g'),asset('c','串串',{Size:'25 mm'},'g')]
 let pages = paginateAssets(assets)
 const front = pages[0].items.filter(item=>!item.derivedFrom)
 assert.equal(new Set(front.map(item=>item.y)).size,3)
 assert.ok(front.every((item,i)=>i===0 || item.y>front[i-1].y))
 assert.deepEqual(pages[0].imageGroups[0].details.sizes.map(value=>value.label),['29.5 mm','25.0 mm','25.0 mm'])
 pages[0].items.find(item=>item.assetId==='b').rulerUnit='cm'
 pages=autoArrangePages(pages,1,assets,defaultLayoutBounds)
 assert.deepEqual(pages[0].imageGroups[0].details.sizes.map(value=>value.label),['29.5 mm','2.5 cm','25.0 mm'])
})
test('size values keep units on one line and accessory title is omitted', async () => {
 const { imageDetailsLayout, sizeLabelWidth } = await import('../src/modules/schematic/services/imageDetailsLayoutService.ts')
 const [page]=paginateAssets([asset('a','Keychains',{Size:'50.7 mm'})])
 const layout=imageDetailsLayout(page.imageGroups[0])
 assert.deepEqual(layout.fields.filter(field=>field.key.startsWith('size')).map(field=>field.text),['Size: 50.7 mm'])
 assert.ok(!layout.fields.some(field=>field.text.includes('Accessory:')))
 assert.equal(layout.fields.find(field=>field.key==='size').fontSize,layout.fontSize,'Size uses the shared detail font size')
 assert.ok(sizeLabelWidth('50.7 mm',layout.fontSize) <= layout.width + 1e-8)
 const svg=pageSvg(page,new Map([['a',asset('a')]]))
 assert.ok(svg.includes('Size: 50.7 mm'))
 assert.ok(!svg.includes('Accessory:'))
})

test('chain with mixed print options keeps fixed front/back columns and one member per row', () => {
 const assets = ['Double Sided Different Design', 'Double Sided Same Design', 'Double Sided Different Design'].map((option, i) => ({...asset(`chain-${i}`, '串串', {'Print Option':option}, 'chain'), productGroupPosition:i}))
 const [page] = paginateAssets(assets)
 const group = page.imageGroups[0]
 const fronts = page.items.filter(item => !item.derivedFrom)
 assert.equal(new Set(fronts.map(item => item.x)).size, 1, 'all fronts must stay in the first column, including same-design members')
 const backs = page.items.filter(item => item.derivedFrom)
 assert.equal(new Set(backs.map(item => item.x)).size, 1)
 assert.equal(backs.length, 2)
 for (const [index, front] of fronts.entries()) {
  const cell = group.imageCells.find(cell => cell.itemId === front.id)
  assert.equal(cell.width, (group.detailsX - group.x) / 2)
  if (index) {
   const previous = group.imageCells.find(cell => cell.itemId === fronts[index-1].id)
   assert.ok(cell.y >= previous.y + previous.height - 1e-7)
  }
  const back = backs.find(item => item.derivedFrom === front.id)
  if (back) {
   assert.ok(back.x > front.x)
   assert.equal(back.y, front.y)
   assert.equal(back.w, front.w)
   assert.equal(back.h, front.h)
   assert.equal(back.mirrorX, true)
   assert.equal(back.suppressRuler, true)
  }
 }
 assert.equal(group.details.sizes.length, 3)
})

test('small chains reserve actual artwork height instead of 120 units per member', () => {
 const assets = [asset('c1','串串',{},'g'),asset('c2','串串',{},'g')].map(a=>({...a,width:90,height:100,sourceGroupWidthMm:22.5,sourceGroupHeightMm:25}))
 const [page]=paginateAssets(assets)
 assert.ok(page.imageGroups[0].height < 180)
 const [a,b]=page.items
 assert.ok(b.y-b.h/2 >= a.y+a.h/2)
 assert.ok(Math.abs(a.h-25*PAPER_WIDTH/210)<1e-7)
})

test('backfill reuses an empty ordinary column before adding page-tail sections', () => {
 const ordinary=Array.from({length:5},(_,i)=>asset('o'+i,'Keychains',{'Print Option':'Double Sided Different Design'}))
 const holder=['Example','Front','Inside','Back'].map(id=>({...asset(id,'Shaker',{},'h'),width:160,height:100}))
 const pages=paginateAssets([...ordinary,...holder,asset('tail')])
 const first=pages[0]
 const moved=first.imageGroups.find(group=>group.itemIds.includes('item-tail'))
 assert.ok(moved)
 assert.equal(moved.y,first.imageGroups[3].y)
 assert.ok(moved.x>first.imageGroups[4].x)
 assert.equal(first.headerBlocks.length,1)
 for(const page of pages) for(const group of page.imageGroups) {
  assert.ok(group.y+group.height<=PAPER_HEIGHT-defaultLayoutBounds.bottom+1e-7)
  for(const other of page.imageGroups) if(group!==other) assert.ok(group.x+group.width<=other.x+1e-7 || other.x+other.width<=group.x+1e-7 || group.y+group.height<=other.y+1e-7 || other.y+other.height<=group.y+1e-7)
 }
})
test('later fitting groups backfill earlier pages while retaining headers and fitting their own image cells', () => {
 const ordinary=Array.from({length:5},(_,i)=>asset('o'+i,'Keychains',{'Print Option':'Double Sided Different Design'}))
 const holder=['Example','Front','Inside','Back'].map(id=>({...asset(id,'Shaker',{},'h'),width:160,height:100}))
 const chain=[{...asset('small','串串',{},'c'),width:80,height:80,sourceGroupWidthMm:20,sourceGroupHeightMm:20}]
 const pages=paginateAssets([...ordinary,...holder,...chain])
 assert.ok(pages[0].items.some(i=>i.assetId==='small'),'small chain should use the earlier page tail, skipping the oversized holder')
 const g=pages[0].imageGroups.find(g=>g.itemIds.includes('item-small'))
 assert.ok(pages[0].headerBlocks.some(h=>h.y<g.y && h.columns.length===3))
 assert.equal(pages.flatMap(p=>p.items).filter(i=>i.assetId==='small').length,1)
 const item = pages[0].items.find(i=>i.assetId==='small'), cell=g.imageCells.find(cell=>cell.itemId===item.id)
 assert.ok(Math.abs(item.h-Math.min(cell.width-9,cell.height-28))<1e-7)
})

test('same-design chains use three group columns; different-design chains use two', () => {
 for(const [option,columns] of [['Double Sided Same Design',3],['Double Sided Different Design',2]]) {
  const assets=Array.from({length:columns+1},(_,g)=>Array.from({length:2},(_,i)=>({...asset(`${g}-${i}`,'串串',{'Print Option':option},`chain-${g}`),width:80,height:100,sourceGroupWidthMm:20,sourceGroupHeightMm:25,productGroupPosition:i}))).flat()
  const [page]=paginateAssets(assets)
  const groups=page.imageGroups
  assert.equal(page.headerBlocks[0].columns.length,columns)
  assert.equal(new Set(groups.slice(0,columns).map(g=>g.x)).size,columns)
  assert.equal(new Set(groups.slice(0,columns).map(g=>g.y)).size,1)
  assert.ok(groups[columns].y>groups[0].y)
  for(const group of groups) {
   const originals=page.items.filter(item=>group.itemIds.includes(item.id)&&!item.derivedFrom)
   assert.equal(originals[0].x,originals[1].x)
   assert.ok(originals[1].y-originals[1].h/2>=originals[0].y+originals[0].h/2)
   assert.equal(group.details.sizes.length,2)
   for(const front of originals) {
    const back=page.items.find(item=>item.derivedFrom===front.id)
    if(columns===2) { assert.ok(back.x>front.x);assert.equal(back.y,front.y);assert.equal(back.w,front.w);assert.equal(back.h,front.h) }
    else assert.equal(back,undefined)
   }
  }
 }
})

test('Size and QT export at the same font size with unbroken values in every unit', async () => {
 const { imageDetailsLayout, sizeLabelWidth }=await import('../src/modules/schematic/services/imageDetailsLayoutService.ts')
 const a=asset('long','Keychains',{Size:'123.4 mm'})
 const [page]=paginateAssets([a])
 const group=page.imageGroups[0]
 for(const rulerUnit of ['mm','cm','in']) {
  group.details.size=dimensionForItem(a,{rulerUnit}).label
  const layout=imageDetailsLayout(group)
  assert.equal(layout.fields.filter(field=>field.key.startsWith('size')).length,1)
  assert.ok(sizeLabelWidth(group.details.size,layout.fontSize)<=layout.width + 1e-8)
  const svg=pageSvg(page,new Map([[a.id,a]]))
  const sizeFont=svg.match(/font-size="([^"]+)"[^>]*>Size: [^<]+<\/text>/)?.[1]
  const qtFont=svg.match(/font-size="([^"]+)"[^>]*>QT:\s*[^<]*<\/text>/)?.[1]
  assert.ok(sizeFont); assert.equal(sizeFont,qtFont)
 }
})

test('Shaker enlarges small artwork to fit while retaining its default role layout', () => {
 for (const name of ['Shaker','摇摇乐']) {
  const assets=['Example','Front','Inside','Back','extra'].map(id=>({...asset(id,name,{},'shaker'),width:40,height:20,sourceGroupWidthMm:10,sourceGroupHeightMm:5}))
  const [page]=paginateAssets(assets)
  assert.equal(page.imageGroups[0].height,(PAPER_HEIGHT-defaultLayoutBounds.top-defaultLayoutBounds.bottom)/2-HEADER_BLOCK_HEIGHT-2*GROUP_GAP)
  assert.deepEqual(page.items.slice(0,4).map(i=>i.caption),['Example','Front','Inside','Back'])
  const group=page.imageGroups[0]
  for(const [index,item] of page.items.slice(1,4).entries()) {
   const cell=group.imageCells.find(cell=>cell.itemId===item.id)
   assert.equal(cell.width,group.width/3)
   assert.ok(Math.abs(item.x-(group.x+(index+0.5)*group.width/3))<1e-7)
   assert.ok(group.y+group.detailsHeight<=cell.y+1e-7)
  }
  for(const item of page.items) {
   const cell=group.imageCells.find(cell=>cell.itemId===item.id)
   assert.ok(item.w>10*PAPER_WIDTH/210)
   assert.ok(item.w<=cell.width && item.h<=cell.height)
   assert.ok(Math.abs(item.w/item.h-2)<1e-7)
  }
 }
})

test('holder and shaker extras stay below the first four visual baseline unless their real artwork is larger', () => {
 for (const name of ['Photocard Holders', 'Shaker']) {
  const make = (id, width, height) => ({ ...asset(id, name, {}, 'visual-cap'), width, height })
  const assets = [make('Example', 100, 100), make('Front', 100, 100), make('Inside', 100, 100), make('Back', 100, 100), make('small-extra', 50, 50), make('large-extra', 200, 200)]
  const [page] = paginateAssets(assets)
  const byAsset = new Map(page.items.map(item => [item.assetId, item]))
  const primaryLongest = Math.max(...assets.slice(0, 4).map(asset => Math.max(byAsset.get(asset.id).w, byAsset.get(asset.id).h)))
  assert.ok(Math.max(byAsset.get('small-extra').w, byAsset.get('small-extra').h) <= primaryLongest + 1e-7)
  assert.ok(Math.max(byAsset.get('large-extra').w, byAsset.get('large-extra').h) > primaryLongest + 1e-7)
 }
})


test('two holder groups fit one page with headers and gaps included in each half-area budget', () => {
 for (const name of ['Shaker', 'Photocard Holders', '照片夹']) {
  const sources = ['one','two'].flatMap(group => ['Example','Front','Inside','Back'].map(role => ({...asset(`${group}-${role}`,name,{},group), name:role,width:160,height:100})))
  const pages=paginateAssets(sources)
  assert.equal(pages.length,1)
  assert.equal(pages[0].imageGroups.length,2)
  for(const group of pages[0].imageGroups) {
   assert.ok(Math.abs(group.height+HEADER_BLOCK_HEIGHT+2*GROUP_GAP-(PAPER_HEIGHT-defaultLayoutBounds.top-defaultLayoutBounds.bottom)/2)<1e-7)
   assert.ok(group.y+group.height<=PAPER_HEIGHT-defaultLayoutBounds.bottom)
  }
 }
})
