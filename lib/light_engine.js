// Client-side relighting after block changes, as the vanilla client does it.
//
// The server lights a chunk before it sends it, but a server is not bound to follow a block change with an
// update_light packet: Paper (Starlight) sends none, and the vanilla client relights locally. Without this,
// a torch placed after its chunk loaded reads light 0, and a roof broken open stays dark.
//
// Same rules as vanilla's light engine: a block's light is the highest of its own emission and every
// neighbour's light minus max(1, the block's opacity); sky light of 15 goes straight down through blocks
// that filter no light without dimming. Not modelled: directional occlusion by partial blocks (slabs,
// stairs and other shapes vanilla lights by face), so light next to those can differ from the server's
// until the server sends that chunk's light again.
// Works on 1.18+ chunk columns (prismarine-chunk's skyLightSections layout); other columns are left alone.

const DIRS = [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0], [0, -1, 0]]
const DOWN = 5

// light that depends on block state; registry.emitLight is the default state's only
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

function createLightEngine (registry, Block, getColumn) {
  const emissionCache = new Map()
  const opacityCache = new Map()

  function emission (stateId) {
    let e = emissionCache.get(stateId)
    if (e === undefined) {
      const b = registry.blocksByStateId[stateId]
      e = b ? stateEmission(b.name, Block.fromStateId(stateId, 0).getProperties(), b.emitLight ?? 0) : 0
      emissionCache.set(stateId, e)
    }
    return e
  }

  function opacity (stateId) {
    let o = opacityCache.get(stateId)
    if (o === undefined) {
      const b = registry.blocksByStateId[stateId]
      o = !b ? 15 : b.filterLight ?? (b.transparent ? 0 : 15)
      opacityCache.set(stateId, o)
    }
    return o
  }

  // one pass over one light layer; columns are looked up per position, null where not loaded
  function makeLayer (sky) {
    const columns = new Map()
    function column (x, z) {
      const key = (x >> 4) + ',' + (z >> 4)
      let c = columns.get(key)
      if (c === undefined) {
        c = getColumn(x >> 4, z >> 4) ?? null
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
    // give it that data before changing any of it, as the vanilla client does
    function materialize (c, index) {
      const baseY = c.minY + (index - 1) * 16
      const row = []
      for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) row.push(c.getSkyLight({ x, y: baseY, z }))
      for (let y = 0; y < 16; y++) {
        for (let i = 0; i < 256; i++) if (row[i]) c.setSkyLight({ x: i & 15, y: baseY + y, z: i >> 4 }, row[i])
      }
    }
    function stateAt (x, y, z) {
      const c = column(x, z)
      return c && inWorld(c, y) ? c.getBlockStateId({ x: x & 15, y, z: z & 15 }) : null
    }
    return { get, set, stateAt, loaded: (x, y, z) => { const c = column(x, z); return !!c && inWorld(c, y) } }
  }

  // relight around changed blocks: take away the light that came through them, then spread again from
  // every source that is left (vanilla's decrease-then-increase)
  function relight (points) {
    for (const sky of [false, true]) {
      const L = makeLayer(sky)
      const removeQ = []
      const addQ = []
      for (const { x, y, z } of points) {
        if (!L.loaded(x, y, z)) continue
        const old = L.get(x, y, z)
        if (old > 0) { L.set(x, y, z, 0); removeQ.push(x, y, z, old) }
        if (!sky) {
          const e = emission(L.stateAt(x, y, z))
          if (e > 0) { L.set(x, y, z, e); addQ.push(x, y, z) }
        }
        for (const [dx, dy, dz] of DIRS) if (L.get(x + dx, y + dy, z + dz) > 0) addQ.push(x + dx, y + dy, z + dz)
      }
      for (let i = 0; i < removeQ.length; i += 4) {
        const x = removeQ[i]; const y = removeQ[i + 1]; const z = removeQ[i + 2]; const level = removeQ[i + 3]
        for (let d = 0; d < 6; d++) {
          const nx = x + DIRS[d][0]; const ny = y + DIRS[d][1]; const nz = z + DIRS[d][2]
          const nLevel = L.get(nx, ny, nz)
          if (nLevel === 0) continue
          if (nLevel < level || (sky && d === DOWN && level === 15 && nLevel === 15)) {
            L.set(nx, ny, nz, 0)
            removeQ.push(nx, ny, nz, nLevel)
            if (!sky) {
              const e = emission(L.stateAt(nx, ny, nz))
              if (e > 0) { L.set(nx, ny, nz, e); addQ.push(nx, ny, nz) }
            }
          } else {
            addQ.push(nx, ny, nz)
          }
        }
      }
      for (let i = 0; i < addQ.length; i += 3) {
        const x = addQ[i]; const y = addQ[i + 1]; const z = addQ[i + 2]
        const level = L.get(x, y, z)
        if (level <= 1) continue
        for (let d = 0; d < 6; d++) {
          const nx = x + DIRS[d][0]; const ny = y + DIRS[d][1]; const nz = z + DIRS[d][2]
          const state = L.stateAt(nx, ny, nz)
          if (state === null) continue
          const o = opacity(state)
          const nLevel = sky && d === DOWN && level === 15 && o === 0 ? 15 : level - Math.max(1, o)
          if (nLevel > L.get(nx, ny, nz)) { L.set(nx, ny, nz, nLevel); addQ.push(nx, ny, nz) }
        }
      }
    }
  }

  // does going from one state to another change how light passes or is made?
  function affectsLight (oldStateId, newStateId) {
    return oldStateId !== newStateId &&
      (emission(oldStateId) !== emission(newStateId) || opacity(oldStateId) !== opacity(newStateId))
  }

  return { relight, affectsLight }
}

module.exports = { createLightEngine }
