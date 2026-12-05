const nbt = require('prismarine-nbt')
const { performance } = require('perf_hooks')
module.exports = inject

const difficultyNames = ['peaceful', 'easy', 'normal', 'hard']
const gameModes = ['survival', 'creative', 'adventure', 'spectator']

const dimensionNames = {
  '-1': 'the_nether',
  0: 'overworld',
  1: 'the_end'
}

const parseGameMode = gameModeBits => {
  if (gameModeBits < 0 || gameModeBits > 0b11) {
    return 'survival'
  }
  return gameModes[(gameModeBits & 0b11)] // lower two bits
}

function inject (bot, options) {
  function getBrandCustomChannelName () {
    if (bot.supportFeature('customChannelMCPrefixed')) {
      return 'MC|Brand'
    } else if (bot.supportFeature('customChannelIdentifier')) {
      return 'minecraft:brand'
    }
    throw new Error('Unsupported brand channel name')
  }

  function handleRespawnPacketData (packet) {
    bot.game.levelType = packet.levelType ?? (packet.isFlat ? 'flat' : 'default')
    bot.game.hardcore = packet.isHardcore ?? Boolean(packet.gameMode & 0b100)
    // Either a respawn packet or a login packet. Depending on the packet it can be "gamemode" or "gameMode"
    if (bot.supportFeature('spawnRespawnWorldDataField')) { // 1.20.5
      bot.game.gameMode = packet.gamemode
    } else {
      bot.game.gameMode = parseGameMode(packet.gamemode ?? packet.gameMode)
    }
    if (bot.supportFeature('segmentedRegistryCodecData')) { // 1.20.5
      if (typeof packet.dimension === 'number') {
        bot.game.dimension = bot.registry.dimensionsArray[packet.dimension]?.name?.replace('minecraft:', '')
      } else if (typeof packet.dimension === 'string') { // iirc, in 1.21 it's back to a string
        bot.game.dimension = packet.dimension.replace('minecraft:', '')
      }
    } else if (bot.supportFeature('dimensionIsAnInt')) {
      bot.game.dimension = dimensionNames[packet.dimension]
    } else if (bot.supportFeature('dimensionIsAString')) {
      bot.game.dimension = packet.dimension.replace('minecraft:', '')
    } else if (bot.supportFeature('dimensionIsAWorld')) {
      if (bot.supportFeature('dimensionDataInCodec')) {
        // For 1.19+, we need the dimension TYPE name (not the world/level name) so
        // the codec lookup succeeds. In login packets the type is "worldType"; in
        // respawn packets it is "dimension". worldName is the level name which may
        // differ from the type on proxy/modded servers.
        const dimType = packet.worldType ?? packet.dimension
        bot.game.dimension = typeof dimType === 'string'
          ? dimType.replace('minecraft:', '')
          : packet.worldName.replace('minecraft:', '')
      } else {
        bot.game.dimension = packet.worldName.replace('minecraft:', '')
      }
    } else {
      throw new Error('Unsupported dimension type in login packet')
    }

    if (packet.dimensionCodec) {
      bot.registry.loadDimensionCodec(packet.dimensionCodec)
    }

    bot.game.minY = 0
    bot.game.height = 256

    if (bot.supportFeature('dimensionDataInCodec')) { // 1.19+
      const dimData = bot.registry.dimensionsByName[bot.game.dimension]
      if (dimData) {
        bot.game.minY = dimData.minY
        bot.game.height = dimData.height
      }
    } else if (bot.supportFeature('dimensionDataIsAvailable')) { // 1.16.2+
      const dimensionData = nbt.simplify(packet.dimension)
      bot.game.minY = dimensionData.min_y
      bot.game.height = dimensionData.height
    }

    if (packet.difficulty) {
      bot.game.difficulty = difficultyNames[packet.difficulty]
    }
  }

  bot.game = {}

  // 1.20.3+: the server announces its tick rate (/tick rate, /tick freeze).
  // Older servers never send it and run at the vanilla 20 ticks per second.
  bot.tickRate = 20
  bot.tickFrozen = false
  // Above 20 a server can fall short of the rate it announces; the world age it sends
  // in update_time says how fast it really runs, and the bot never runs ahead of that.
  bot.serverTickRate = null
  bot.msPerTick = () => {
    if (bot.tickRate <= 20 || bot.serverTickRate === null) return 1000 / bot.tickRate
    return 1000 / Math.min(bot.tickRate, Math.max(20, bot.serverTickRate))
  }

  const SERVER_RATE_SPAN_MS = 250 // measure the world age's progress over at least this long
  let ageAnchor = null
  function resetServerRate () {
    bot.serverTickRate = null
    ageAnchor = null
  }
  bot.on('time', () => {
    if (bot.tickRate <= 20 || bot.tickFrozen || !Number.isFinite(bot.time.age)) return resetServerRate()
    const now = performance.now()
    if (ageAnchor === null || bot.time.age < ageAnchor.age) {
      ageAnchor = { age: bot.time.age, at: now }
      return
    }
    if (now - ageAnchor.at < SERVER_RATE_SPAN_MS) return
    const rate = (bot.time.age - ageAnchor.age) * 1000 / (now - ageAnchor.at)
    // follow a slowdown at once, a speedup smoothed: when in doubt, behind the server, not ahead
    bot.serverTickRate = bot.serverTickRate === null || rate < bot.serverTickRate ? rate : (bot.serverTickRate + rate) / 2
    ageAnchor = { age: bot.time.age, at: now }
  })
  bot.on('respawn', resetServerRate)

  const brandChannel = getBrandCustomChannelName()
  bot._client.registerChannel(brandChannel, ['string', []])

  // 1.20.2
  bot._client.on('registry_data', (packet) => {
    bot.registry.loadDimensionCodec(packet.codec || packet)
  })

  bot._client.on('login', (packet) => {
    handleRespawnPacketData(packet.worldState || packet)

    bot.game.maxPlayers = packet.maxPlayers
    if (packet.enableRespawnScreen) {
      bot.game.enableRespawnScreen = packet.enableRespawnScreen
    }
    if (packet.viewDistance) {
      bot.game.serverViewDistance = packet.viewDistance
    }

    bot.emit('login')
    bot.emit('game')

    // varint length-prefixed string as data
    bot._client.writeChannel(brandChannel, options.brand)
  })

  bot._client.on('respawn', (packet) => {
    // in 1.20.5+ protocol we move the shared spawn data into one SpawnInfo type under .worldState
    handleRespawnPacketData(packet.worldState || packet)
    bot.emit('game')
  })

  bot._client.on('game_state_change', (packet) => {
    if ((packet.reason === 4 || packet.reason === 'win_game') && packet.gameMode === 1) {
      bot._client.write('client_command', { action: 0 })
    }
    if ((packet.reason === 3) || (packet.reason === 'change_game_mode')) {
      bot.game.gameMode = parseGameMode(packet.gameMode)
      bot.emit('game')
    }
  })

  bot._client.on('set_ticking_state', (packet) => {
    const changed = packet.tick_rate !== bot.tickRate || packet.is_frozen !== bot.tickFrozen
    bot.tickRate = packet.tick_rate
    bot.tickFrozen = packet.is_frozen
    if (changed) {
      resetServerRate()
      bot.emit('tickRate')
    }
  })

  bot._client.on('difficulty', (packet) => {
    bot.game.difficulty = difficultyNames[packet.difficulty]
  })

  bot._client.on(brandChannel, (serverBrand) => {
    bot.game.serverBrand = serverBrand
  })

  // mimic the vanilla 1.17 client to prevent anticheat kicks
  bot._client.on('ping', (data) => {
    bot._client.write('pong', {
      id: data.id
    })
  })
}
