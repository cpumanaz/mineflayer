// Client-side relighting after block changes, as the vanilla client does it.
//
// The server lights a chunk before it sends it, but it is not bound to follow a block change with an
// update_light packet: Paper sends none, and the vanilla client relights locally. Without this, a torch
// placed after its chunk loaded reads light 0, and a roof broken open stays dark.
//
// The rules are the game's documented ones (Minecraft Wiki, "Light"):
// - Block light: a light source has its emission level; light spreads to the six neighbours, losing 1 per
//   block (a Manhattan-distance flood) and more through a block that filters light: a neighbour gets
//   level - max(1, its opacity). Opaque blocks (opacity 15) stop it.
// - Sky light: 15 under the open sky; it goes straight down without dimming through blocks that filter
//   none, and otherwise spreads like block light (water, leaves, ice, cobweb and the like take 1 more).
// - Directional occlusion: slabs, stairs, snow layers, farmland, dirt paths and a few other partial blocks
//   let light through only where their shape leaves a face open; light crossing between two blocks is
//   stopped where their two touching faces together cover the whole face.
// - A waterlogged block filters light as water does.
// A change is relit the usual way for a flood fill: first take away the light that came through the
// changed blocks (the decrease pass), then spread again from every source left at its edge (the increase
// pass), touching only the area the change reaches - at most 15 blocks out.
// Works on 1.18+ chunk columns (prismarine-chunk's skyLightSections layout); other columns are left alone.

const DIRS = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]] // the opposite of d is d ^ 1
const DOWN = 5
const FULL = 0xffff

// light that depends on block state (Minecraft Wiki, "Light" > light sources); registry.emitLight is
// the default state's only
function stateEmission (name, props, base) {
  switch (name) {
    case 'furnace': case 'blast_furnace': case 'smoker': return props.lit ? 13 : 0
    case 'redstone_lamp': return props.lit ? 15 : 0
    case 'redstone_torch': case 'redstone_wall_torch': return props.lit ? 7 : 0
    case 'redstone_ore': case 'deepslate_redstone_ore': return props.lit ? 9 : 0
    case 'campfire': return props.lit ? 15 : 0
    case 'soul_campfire': return props.lit ? 10 : 0
    case 'sea_pickle': return props.waterlogged ? 3 + 3 * Number(props.pickles) : 0
    case 'light': return Number(props.level)
    case 'respawn_anchor': return Math.floor(Number(props.charges) / 4 * 15)
    case 'cave_vines': case 'cave_vines_plant': return props.berries ? 14 : 0
    case 'glow_lichen': return 7
  }
  if (name.endsWith('candle_cake')) return props.lit ? 3 : 0
  if (name.endsWith('candle')) return props.lit ? 3 * Number(props.candles) : 0
  if (name.endsWith('copper_bulb')) {
    if (!props.lit) return 0
    return name.includes('oxidized') ? 4 : name.includes('weathered') ? 8 : name.includes('exposed') ? 12 : 15
  }
  return base
}

// the partial blocks that occlude light by their shape (Minecraft Wiki, "Light" > blocks that are
// transparent but block light from some directions)
const SHAPE_OCCLUDERS = /(_slab|_stairs|^snow|^farmland|^dirt_path|daylight_detector|^lectern|^stonecutter|^enchanting_table|^end_portal_frame|sculk_sensor|^sculk_shrieker)$/

// for each of the six directions, which 1/16ths of that face the shape covers: 16 rows of 16 bits
function faceMasks (boxes) {
  const masks = DIRS.map(() => new Uint16Array(16))
  const cells = (lo, hi) => [Math.max(0, Math.floor(lo * 16 + 1e-6)), Math.min(16, Math.ceil(hi * 16 - 1e-6))]
  for (const [x0, y0, z0, x1, y1, z1] of boxes) {
    const lo = [x0, y0, z0]; const hi = [x1, y1, z1]
    for (let d = 0; d < 6; d++) {
      const axis = DIRS[d][0] ? 0 : DIRS[d][1] ? 1 : 2
      const positive = DIRS[d][axis] > 0
      if (positive ? hi[axis] < 1 - 1e-6 : lo[axis] > 1e-6) continue // doesn't reach this face
      const [u, v] = axis === 0 ? [1, 2] : axis === 1 ? [0, 2] : [0, 1]
      const [u0, u1] = cells(lo[u], hi[u]); const [v0, v1] = cells(lo[v], hi[v])
      const bits = ((1 << v1) - 1) & ~((1 << v0) - 1)
      for (let r = u0; r < u1; r++) masks[d][r] |= bits
    }
  }
  return masks
}

function createLightEngine (registry, Block, getColumn) {
  const info = new Map() // stateId -> { emission, opacity, faces }
  const stats = { relights: 0, changes: 0, nodes: 0, ms: 0, maxMs: 0, borderRelights: 0, borderMs: 0 }
  const pending = new Set() // unloaded chunks a relight reached: relit across their border when they load

  function stateInfo (stateId) {
    let i = info.get(stateId)
    if (i) return i
    const b = registry.blocksByStateId[stateId]
    if (!b) {
      i = { emission: 0, opacity: 15, faces: null }
    } else {
      const block = Block.fromStateId(stateId, 0)
      const props = block.getProperties()
      let opacity = b.filterLight ?? (b.transparent ? 0 : 15)
      // registry.filterLight is the default state's: a waterlogged state filters as water does, and a dry
      // state of a block that is waterlogged by default (sea pickles) does not
      if (props.waterlogged) opacity = Math.max(opacity, 1)
      else if ('waterlogged' in props && opacity === 1 && Block.fromStateId(b.defaultState, 0).getProperties().waterlogged) opacity = 0
      let faces = null
      if (SHAPE_OCCLUDERS.test(b.name)) {
        // snow's collision box is a layer lower than what it looks like (and occludes with)
        const boxes = b.name === 'snow' ? [[0, 0, 0, 1, Number(props.layers) / 8, 1]] : block.shapes
        faces = faceMasks(boxes)
      }
      i = { emission: stateEmission(b.name, props, b.emitLight ?? 0), opacity, faces }
    }
    info.set(stateId, i)
    return i
  }

  // is light stopped crossing from a block (state a) to its neighbour in direction d (state b)?
  function occluded (a, b, d) {
    const fa = a.faces?.[d]; const fb = b.faces?.[d ^ 1]
    if (!fa && !fb) return false
    for (let r = 0; r < 16; r++) if (((fa ? fa[r] : 0) | (fb ? fb[r] : 0)) !== FULL) return false
    return true
  }

  // one pass over one light layer; columns are looked up per position, null where not loaded
  function makeLayer (sky) {
    const columns = new Map()
    function column (x, z) {
      const key = (x >> 4) + ',' + (z >> 4)
      let c = columns.get(key)
      if (c === undefined) {
        c = getColumn(x >> 4, z >> 4) ?? null
        if (!c) pending.add(key)
        // not a 1.18+ column, or a sky pass in a column the server sent no sky light for (no sky there)
        if (c && (!c.skyLightSections || (sky && !c.skyLightSections.some(Boolean)))) c = null
        columns.set(key, c)
      }
      return c
    }
    function inWorld (c, y) { return y >= c.minY && y < c.minY + c.worldHeight }
    function get (x, y, z) {
      const c = column(x, z)
      if (!c || !inWorld(c, y)) return 0
      const p = { x: x & 15, y, z: z & 15 }
      return sky ? c.getSkyLight(p) : c.getBlockLight(p)
    }
    function set (x, y, z, level) {
      const c = column(x, z)
      if (!c || !inWorld(c, y)) return
      const p = { x: x & 15, y, z: z & 15 }
      if (!sky) return c.setBlockLight(p, level)
      const index = Math.floor((y - c.minY) / 16) + 1
      if (!c.skyLightSections[index]) materialize(c, index)
      c.setSkyLight(p, level)
    }
    // a sky section the server sent no data for reads as the bottom row of the one above it (or 15);
    // give it that data before changing any of it
    function materialize (c, index) {
      const baseY = c.minY + (index - 1) * 16
      const row = []
      for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) row.push(c.getSkyLight({ x, y: baseY, z }))
      for (let y = 0; y < 16; y++) {
        for (let i = 0; i < 256; i++) if (row[i]) c.setSkyLight({ x: i & 15, y: baseY + y, z: i >> 4 }, row[i])
      }
    }
    function state (x, y, z) {
      const c = column(x, z)
      return c && inWorld(c, y) ? stateInfo(c.getBlockStateId({ x: x & 15, y, z: z & 15 })) : null
    }
    return { get, set, state }
  }

  // the increase pass: spread from every queued position (x, y, z triples) to its neighbours
  function increase (L, sky, addQ) {
    for (let i = 0; i < addQ.length; i += 3) {
      const x = addQ[i]; const y = addQ[i + 1]; const z = addQ[i + 2]
      const level = L.get(x, y, z)
      if (level <= 1) continue
      const from = L.state(x, y, z)
      if (!from) continue
      for (let d = 0; d < 6; d++) {
        const nx = x + DIRS[d][0]; const ny = y + DIRS[d][1]; const nz = z + DIRS[d][2]
        const to = L.state(nx, ny, nz)
        if (!to || occluded(from, to, d)) continue
        const nLevel = sky && d === DOWN && level === 15 && to.opacity === 0 ? 15 : level - Math.max(1, to.opacity)
        if (nLevel > L.get(nx, ny, nz)) { L.set(nx, ny, nz, nLevel); addQ.push(nx, ny, nz) }
      }
    }
    return addQ.length / 3
  }

  // relight around changed blocks: the decrease pass, then the increase pass
  function relight (points) {
    const t0 = performance.now()
    let nodes = 0
    for (const sky of [false, true]) {
      const L = makeLayer(sky)
      const removeQ = []
      const addQ = []
      for (const { x, y, z } of points) {
        const here = L.state(x, y, z)
        if (!here) continue
        const old = L.get(x, y, z)
        if (old > 0) { L.set(x, y, z, 0); removeQ.push(x, y, z, old) }
        if (!sky && here.emission > 0) { L.set(x, y, z, here.emission); addQ.push(x, y, z) }
        for (const [dx, dy, dz] of DIRS) if (L.get(x + dx, y + dy, z + dz) > 0) addQ.push(x + dx, y + dy, z + dz)
      }
      for (let i = 0; i < removeQ.length; i += 4) {
        const x = removeQ[i]; const y = removeQ[i + 1]; const z = removeQ[i + 2]; const level = removeQ[i + 3]
        for (let d = 0; d < 6; d++) {
          const nx = x + DIRS[d][0]; const ny = y + DIRS[d][1]; const nz = z + DIRS[d][2]
          const nLevel = L.get(nx, ny, nz)
          if (nLevel === 0) continue
          // lit through here (less than this, or sky light falling straight down): take it away too
          if (nLevel < level || (sky && d === DOWN && level === 15 && nLevel === 15)) {
            L.set(nx, ny, nz, 0)
            removeQ.push(nx, ny, nz, nLevel)
            const there = !sky && L.state(nx, ny, nz)
            if (there && there.emission > 0) { L.set(nx, ny, nz, there.emission); addQ.push(nx, ny, nz) }
          } else {
            addQ.push(nx, ny, nz) // lit from elsewhere: spread it back in
          }
        }
      }
      nodes += removeQ.length / 4 + increase(L, sky, addQ)
    }
    const ms = performance.now() - t0
    stats.relights++; stats.changes += points.length; stats.nodes += nodes; stats.ms += ms
    if (ms > stats.maxMs) stats.maxMs = ms
  }

  // a chunk a relight could not reach has loaded: its light is the server's, but light from our side
  // may not have crossed into it yet (or theirs into ours) - spread across the borders once
  function chunkLoaded (chunkX, chunkZ) {
    const key = chunkX + ',' + chunkZ
    if (!pending.delete(key)) return
    const t0 = performance.now()
    const c = getColumn(chunkX, chunkZ)
    if (!c?.skyLightSections) return
    for (const sky of [false, true]) {
      const L = makeLayer(sky)
      const addQ = []
      const x0 = chunkX * 16; const z0 = chunkZ * 16
      for (let y = c.minY; y < c.minY + c.worldHeight; y++) {
        for (let i = 0; i < 16; i++) {
          addQ.push(x0 + i, y, z0, x0 + i, y, z0 - 1, x0 + i, y, z0 + 15, x0 + i, y, z0 + 16,
            x0, y, z0 + i, x0 - 1, y, z0 + i, x0 + 15, y, z0 + i, x0 + 16, y, z0 + i)
        }
      }
      increase(L, sky, addQ)
    }
    stats.borderRelights++; stats.borderMs += performance.now() - t0
  }

  // does going from one state to another change how light is made or passes?
  function affectsLight (oldStateId, newStateId) {
    if (oldStateId === newStateId) return false
    const a = stateInfo(oldStateId); const b = stateInfo(newStateId)
    return a.emission !== b.emission || a.opacity !== b.opacity || !!(a.faces || b.faces)
  }

  return { relight, chunkLoaded, affectsLight, stats }
}

module.exports = { createLightEngine }
