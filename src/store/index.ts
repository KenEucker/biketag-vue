import BikeTagClient from 'biketag'
import { decodeJwt } from 'jose'
import { Achievement, Game, Player, Tag } from 'biketag/dist/common/schema'
import { defineStore } from 'pinia'
import { queueTagWithUploadRecovery } from '../common/upload-recovery'
import {
  observeSubmissionStage,
  type SubmissionStageRecorder,
} from '../common/submission-diagnostics'
import {
  BikeTagDefaults,
  BikeTagEnv,
  BikeTagStoreState,
  BiketagQueueFormSteps,
  clearUploadRateLimitKey,
  PlayerRejectedUpload,
  debug,
  encodeBikeTagString,
  getApiUrl,
  getBikeTagClientOpts,
  getBikeTagJwtAuthHeaders,
  getDomainInfo,
  getImageSized,
  getMostRecentlyViewedBikeTagTagnumber,
  getProfileFromCookie,
  getQueryParam,
  getQueuedTagState,
  getRegionPolygonFromCookie,
  getSanityImageUrl,
  getSupportedGames,
  getTokenFromCookie,
  isGlobalAdminEmail,
  isScreeningEnabled,
  resolveBikeTagJwtToken,
  setProfileCookie,
  setRegionPolygonInCookie,
  summarizeTagGps,
  setTokenInCookie,
} from '../common'

let client: BikeTagClient
let gameName: string
let biketagClientOpts: any
let bikeTagInitialized = false
const pendingGameRequests = new Map<string, Promise<Game | false>>()
const pendingTagsRequests = new Map<string, Promise<Tag[]>>()
let tagRequestGeneration = 0

export const initBikeTagStore = () => {
  if (localStorage.getItem('banned') === 'true') {
    return
  }

  if (!bikeTagInitialized) {
    bikeTagInitialized = true

    const domain = getDomainInfo(window)
    gameName = domain.subdomain ?? BikeTagEnv.GAME_NAME ?? BikeTagDefaults.gameName
    biketagClientOpts = {
      cached: true,
      verbose: getQueryParam(window, 'debug_a') === 'true' || BikeTagEnv.DEBUG_FE === 'true',
      host: new URL(getApiUrl(), window.location.origin).href,
      clientToken: getTokenFromCookie(),
      // game: gameName,
      ...getBikeTagClientOpts(window),
    }

    debug(`${BikeTagDefaults.store}::init`, {
      gameName,
      host: domain.host,
      subdomain: domain.subdomain,
    })

    /// TODO: create a helper for the instantiation of the biketag client (use singleton?)
    client = new BikeTagClient(biketagClientOpts)
  }
}

export const useBikeTagStore = defineStore(BikeTagDefaults.store, {
  state: (): BikeTagStoreState => ({
    fetchingData: false,
    dataFetched: false,
    getPlayerAccessToken: undefined,
    lastCacheResetTime: 0,
    cacheResetInterval: parseInt(BikeTagEnv.CACHE_RESET_INTERVAL),
    gameName,
    gameNameProper: gameName?.length ? gameName[0].toUpperCase() + gameName.slice(1) : '',
    game: {} as Game,
    allGames: [] as Game[],
    achievements: [] as Achievement[],
    currentBikeTag: {} as Tag,
    tags: [] as Tag[],
    tagsInRound: [] as Tag[],
    players: [] as Player[],
    leaderboard: [] as Player[],
    formStep: BiketagQueueFormSteps.addFoundImage,
    mostRecentlyViewedTagnumber: getMostRecentlyViewedBikeTagTagnumber(0),
    regionPolygon: getRegionPolygonFromCookie(`${gameName}::regionPolygon`),
    // queuedTag: getQueuedTagFromCookie() ?? ({} as Tag),
    playerTag: {} as Tag,
    auth0Token: '',
    profile: getProfileFromCookie(),
    token: getTokenFromCookie(),
    playerRejectedUpload: null,
    screenedUploadKeys: [] as string[],
    rejectedImages: [] as any[],
  }),

  actions: {
    async isReady() {
      if (this.dataFetched) {
        return Promise.resolve() // Data is already loaded, resolve immediately
      }

      return new Promise((resolve) => {
        const checkIsDataLoaded = () => {
          if (this.dataFetched) {
            clearInterval(intervalId) // Stop checking when isDataLoaded becomes true
            resolve(true)
          }
        }
        const intervalId = setInterval(checkIsDataLoaded, 100) // Check every 100 milliseconds (adjust as needed)
        checkIsDataLoaded() // Check immediately
      })
    },
    // eslint-disable-next-line no-empty-pattern
    async getRegionPolygon(region: any) {
      try {
        if (this.regionPolygon) return this.regionPolygon
        else if (!region?.description?.length) {
          return
        }

        const regionSplit = region.description.split(',')
        if (regionSplit.length) {
          const firstOfRegion = regionSplit[0].toLowerCase()
          // const secondOfRegion = regionSplit.length > 1 ? regionSplit[1].toLowerCase() : null
          const results = (
            await client.plainRequest({
              method: 'GET',
              url: 'https://nominatim.openstreetmap.org/search',
              params: {
                q: region.description,
                // postalcode: region.zipcode,
                polygon_geojson: 1,
                format: 'json',
              },
            })
          ).data
          const filteredResults = results.filter(
            (v: any) =>
              v?.type == 'administrative' ||
              v?.type == 'postcode' ||
              (v?.type == 'city' &&
                v?.geojson?.coordinates?.length &&
                v?.geojson.coordinates[0].length > 1),
          )
          const sortedResults = filteredResults.sort((v1: any, v2: any) => {
            if (v2?.display_name.toLowerCase().indexOf(firstOfRegion) === 0) {
              return 1
            } else if (v1?.geojson?.type === 'Polygon' || v1?.geojson?.type === 'MultiPolygon') {
              return -1
            }
            return 0
          })
          this.SET_REGION_POLYGON(sortedResults[0])
          return sortedResults[0]
        } else {
          console.log('map cannot continue, region not set properly')
        }
      } catch (e: any) {
        console.log('map cannot continue')
        console.error(e)
      }
    },
    async setProfile(profile: any, token?: string) {
      /// Call to backend api GET on /profile with authorization header
      if (profile) {
        if (profile.token || token) {
          this.auth0Token = token || this.auth0Token || profile.token || ''
        }

        const requestedToken = this.auth0Token
        const response = await client
          .plainRequest({
            method: 'GET',
            url: getApiUrl('profile'),
            headers: {
              authorization: `Bearer ${this.auth0Token}`,
            },
          })
          .catch((e) => {
            console.error('error fetching profile', e)
            return e
          })
        if (requestedToken !== this.auth0Token) return this.profile
        if (response.status == 200) {
          const data = typeof response.data === 'string' ? JSON.parse(response.data) : response.data
          const active = this.SET_PROFILE(data)
          await this.fetchCredentials()
          return active
        } else if (response.status === 400) {
          return { error: response.data.error }
        }
      } else if (token?.length) {
        this.auth0Token = token
        await this.fetchCredentials()
        return this.profile
      }

      if (!profile) this.auth0Token = ''
      return this.SET_PROFILE(profile)
    },
    async setGame(newGameName?: string) {
      const requestedGameName = (newGameName ?? this.gameName)?.trim()
      if (!requestedGameName) return false

      // Share the same pending request between App and other startup consumers.
      const pending = pendingGameRequests.get(requestedGameName)
      if (pending) return pending

      if (this.game?.name === requestedGameName && this.game?.mainhash) {
        return this.game
      }

      const request = client
        .getGame({ game: requestedGameName })
        .then((r) => {
          if (r.success && !Array.isArray(r.data) && r.data?.name) {
            const game = r.data as Game
            return this.SET_GAME(game)
          }

          const cachedGame = this.allGames.find((g) => g.name === requestedGameName)
          if (cachedGame) {
            client.setGameContext(cachedGame)
            return this.SET_GAME(cachedGame)
          }

          return false
        })
        .finally(() => pendingGameRequests.delete(requestedGameName))

      pendingGameRequests.set(requestedGameName, request)
      return request
    },
    async resetBikeTagCache() {
      // TODO: add a check for stale cache before unnecessarily resetting
      const now = Date.now()
      if (now - this.lastCacheResetTime >= this.cacheResetInterval) {
        this.lastCacheResetTime = now
        tagRequestGeneration += 1
        pendingTagsRequests.clear()
        await this.fetchTags(false)
        await this.fetchCurrentBikeTag()
        await this.fetchQueuedTags(false)
        debug(`${BikeTagDefaults.store}::data`, 'reset cache')
      }
    },
    async fetchCredentials(fetchNewCredentials = false) {
      const player = this.profile?.sub
      if (!player) return false
      try {
        const current = client.config().biketag
        if (!fetchNewCredentials && current?.clientPlayerId === player && current.clientToken) {
          const { p_id, exp } = decodeJwt(current.clientToken)
          if (p_id === player && exp && exp > Date.now() / 1000 + 60) return true
        }

        let token: string | undefined
        if (player.includes('|')) {
          const accessToken = await this.getPlayerAccessToken?.()
          if (!accessToken) return false
          const { data } = await client.plainRequest({
            method: 'POST',
            url: getApiUrl('authorize'),
            headers: { authorization: `Bearer ${accessToken}` },
            data: {
              p_id: player,
              client_id: window.location.hostname.replace(/^[^.]+\.(?=[^.]+\.)/, ''),
              client_assertion: BikeTagEnv.B_KEY,
              grant_type: 'biketag_origin_assertion',
            },
          })
          if (player !== this.profile?.sub || decodeJwt(data).p_id !== player) return false
          token = data
          client.config({ biketag: { clientPlayerId: player, clientToken: token } })
        } else {
          const credentials = await client.fetchCredentials(`player-id ${player}`)
          token = credentials.biketag?.clientToken
        }
        if (!token || player !== this.profile?.sub) return false
        this.token = setTokenInCookie(token)
        return true
      } catch (e: any) {
        debug(BikeTagDefaults.store, e?.message ?? 'Credential refresh failed', 'warn')
        return false
      }
    },
    async FetchAllData(
      opts: {
        currentBikeTagSync?: boolean
        skipCurrentBikeTag?: boolean
        tagsSync?: boolean
        skipTags?: boolean
        playersSync?: boolean
        skipPlayers?: boolean
        leaderboardSync?: boolean
        skipLeaderboard?: boolean
        credentialsSync?: boolean
        skipCredentials?: boolean
        queuedTagsSync?: boolean
        skipQueuedTags?: boolean
        allGamesSync?: boolean
        skipAllGames?: boolean
      } = {},
    ) {
      const initResults: any[] = []
      this.fetchingData = true

      if (!opts.skipCurrentBikeTag) {
        if (opts.currentBikeTagSync) initResults.push(await this.fetchCurrentBikeTag())
        else initResults.push(this.fetchCurrentBikeTag())
      }
      if (!opts.skipTags) {
        if (opts.tagsSync) initResults.push(await this.fetchTags())
        else initResults.push(this.fetchTags())
      }
      if (!opts.skipPlayers) {
        if (opts.playersSync) initResults.push(await this.fetchPlayers())
        else initResults.push(this.fetchPlayers())
      }
      if (!opts.skipLeaderboard) {
        if (opts.leaderboardSync) initResults.push(await this.fetchLeaderboard())
        else initResults.push(this.fetchLeaderboard())
      }
      if (!opts.skipQueuedTags) {
        if (opts.queuedTagsSync) initResults.push(await this.fetchQueuedTags())
        else initResults.push(this.fetchQueuedTags())
      }
      if (!opts.skipAllGames) {
        if (opts.allGamesSync) initResults.push(await this.fetchAllGames())
        else initResults.push(this.fetchAllGames())
      }
      if (!opts.skipCredentials) {
        if (opts.credentialsSync) initResults.push(await this.fetchCredentials())
        else this.fetchCredentials() // don't include in initial data fetch results
      }

      await Promise.allSettled(initResults)
      this.dataFetched = true
      this.fetchingData = false

      return initResults
    },
    fetchAllGames(cached = true) {
      return client
        .getAllGames(undefined, {
          cached,
        })
        .then((d) => {
          if (d.success) {
            const games = d.data as unknown as Game[]
            const supportedGames = getSupportedGames(games)
            return this.SET_ALL_GAMES(supportedGames)
          }

          return false
        })
    },
    fetchAllAchievements(cached = true) {
      return client
        .getAchievements(undefined, { cached })
        .then((r) => this.SET_ACHIEVEMENTS(r.data))
    },
    fetchCurrentBikeTag(cached = true) {
      return client.getTag(undefined, { cached }).then((r) => {
        return this.SET_CURRENT_TAG(r.data)
      })
    },
    fetchTags(cached = true) {
      const generation = tagRequestGeneration
      const key = `${this.gameName}:${cached}:${generation}`
      const pending = pendingTagsRequests.get(key)
      if (pending) return pending

      const request = client
        .tags(undefined, { cached })
        .then((tags) => (generation === tagRequestGeneration ? this.SET_TAGS(tags) : this.tags))
        .finally(() => pendingTagsRequests.delete(key))

      pendingTagsRequests.set(key, request)
      return request
    },
    async fetchQueuedTags(cached = true) {
      if (this.currentBikeTag?.tagnumber > 0) {
        return client.queue(undefined, { cached }).then((d) => {
          if ((d as Tag[])?.length > 0) {
            const currentBikeTagQueue: Tag[] = d as Tag[]
            // const currentBikeTagQueue: Tag[] = (d as Tag[]).filter(
            //   (t) =>
            //     t.tagnumber > this.currentBikeTag.tagnumber ||
            //     (t.tagnumber === this.currentBikeTag.tagnumber && !t.mysteryImageUrl),
            // )

            /// Get the player queued tag by player id
            const [playerQueuedTag] = currentBikeTagQueue.filter(
              (t) => this.profile?.sub && t.playerId === this.profile.sub,
            )

            if (playerQueuedTag) {
              this.SET_QUEUED_TAG(playerQueuedTag)
              this.SET_QUEUED_TAG_STATE(playerQueuedTag)
            } else {
              this.SET_QUEUED_TAG()
              this.SET_QUEUED_TAG_STATE()
            }

            return this.SET_QUEUED_TAGS(currentBikeTagQueue)
          } else {
            this.SET_QUEUED_TAG()
            this.SET_QUEUED_TAG_STATE()
            return this.SET_QUEUED_TAGS([])
          }
        })
      }

      return false
    },
    fetchPlayers(cached = true) {
      return client.players(undefined, { cached }).then(this.SET_PLAYERS)
    },
    fetchLeaderboard(cached = true) {
      return client.players({ sort: 'top', limit: 10 }, { cached }).then(this.SET_LEADERBOARD)
    },
    async fetchLeaderboardPlayersProfiles(cached = true) {
      const names = this.leaderboard.map((p) => p.name)
      return client.players({ names }, { cached }).then(async (d) => {
        if (Array.isArray(d)) {
          d.forEach((p) => this.SET_PLAYER(p))
        }
      })
    },
    // eslint-disable-next-line no-empty-pattern
    async fetchPlayerProfile(name: any, force = false) {
      const existingPlayerIndex = this.players.findIndex((p) => p.name === name)
      if (!force && existingPlayerIndex !== -1) {
        const hasTags = !!this.players[existingPlayerIndex].tags?.length
        const biconIsSet = !!this.players[existingPlayerIndex].bicon?.length
        const hasSlug = !!this.players[existingPlayerIndex].slug?.length
        const mightAlreadyHaveBeenFetched = hasTags && (hasSlug || biconIsSet)

        if (mightAlreadyHaveBeenFetched) {
          return this.players[existingPlayerIndex]
        }
      }

      const playerProfileResult = await client
        .plainRequest({
          method: 'GET',
          url: getApiUrl('profile'),
          params: {
            name,
          },
        })
        .catch((err) => ({
          status: err.response?.status,
          data: err.response?.data,
        }))

      if (playerProfileResult.status !== 200) {
        return existingPlayerIndex !== -1 ? this.players[existingPlayerIndex] : {}
      }

      const playerProfile = playerProfileResult.data

      return this.SET_PLAYER(playerProfile, existingPlayerIndex)
    },
    setFormStepToJoin(d: any) {
      if (this.formStep === BiketagQueueFormSteps.viewRound || d) {
        return this.SET_FORM_STEP_TO_JOIN(d)
      }
      return true
    },
    async approveTag(d: any) {
      if (this.profile?.isBikeTagAmbassador) {
        d.hash = this.game.queuehash
        try {
          const approveTagResponse = await client.plainRequest({
            method: 'POST',
            url: getApiUrl('approve'),
            data: { tag: d, ambassadorId: this.profile.sub },
            headers: {
              authorization: `Bearer ${this.auth0Token}`,
            },
          })
          if (approveTagResponse.status > 199 && approveTagResponse.status < 300) {
            tagRequestGeneration += 1
            pendingTagsRequests.clear()
            await Promise.allSettled([this.fetchTags(false), this.fetchCurrentBikeTag(false)])
            await Promise.allSettled([this.fetchQueuedTags(false)])
            return Array.isArray(approveTagResponse.data) ? approveTagResponse.data : []
          } else {
            return `BikeTag round #${d.tagnumber} couldn't be posted`
          }
        } catch (e: any) {
          console.error('error approving tag', e?.message ?? e)
          return 'error approving tag'
        }
      }

      return 'incorrect permissions'
    },
    async tagMetadata(payload: {
      action: 'retrieve' | 'load' | 'generate'
      type: 'mystery' | 'found'
      tagnumber: number
      tag?: Record<string, unknown>
    }) {
      if (!this.isBikeTagAdmin) throw new Error('Admin access required')
      const response = await fetch(getApiUrl('tag-metadata'), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${this.auth0Token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      })
      const result = await response.json().catch(() => null)
      if (!response.ok || !result) {
        throw new Error(result?.error || 'Tag metadata request failed')
      }
      return result
    },
    async testEmail(payload?: {
      action: 'preview' | 'send'
      template: string
      recipient?: string
    }) {
      if (!this.isBikeTagAdmin) throw new Error('Admin access required')

      const response = await fetch(getApiUrl('email-test'), {
        method: payload ? 'POST' : 'GET',
        headers: {
          authorization: `Bearer ${this.auth0Token}`,
          ...(payload ? { 'Content-Type': 'application/json' } : {}),
        },
        ...(payload ? { body: JSON.stringify(payload) } : {}),
      })
      const body = await response.text()
      let result: any
      try {
        result = JSON.parse(body)
      } catch {
        result = null
      }
      if (!response.ok) throw new Error(result?.error || 'Email test request failed')
      return result
    },
    async scanQueueIssues() {
      if (!this.isBikeTagAdmin) {
        return 'incorrect permissions'
      }

      try {
        const response = await client.plainRequest({
          method: 'GET',
          url: getApiUrl('queue-fix'),
          headers: {
            authorization: `Bearer ${this.auth0Token}`,
          },
        })

        if (response.status > 199 && response.status < 300) {
          return typeof response.data === 'string' ? JSON.parse(response.data) : response.data
        }

        return response.data?.error || 'failed to scan queue'
      } catch (e: any) {
        console.error('error scanning queue', e?.message ?? e)
        return 'error scanning queue'
      }
    },
    async fetchGameSettings() {
      if (!this.isBikeTagAmbassador) {
        return 'incorrect permissions'
      }

      try {
        const response = await client.plainRequest({
          method: 'GET',
          url: getApiUrl('settings'),
          headers: {
            authorization: `Bearer ${this.auth0Token}`,
          },
        })

        if (response.status > 199 && response.status < 300) {
          return typeof response.data === 'string' ? JSON.parse(response.data) : response.data
        }

        return response.data?.error || 'failed to load game settings'
      } catch (e: any) {
        console.error('error loading game settings', e?.message ?? e)
        return 'error loading game settings'
      }
    },
    async updateGameSettings(settings: Array<{ _id?: string; key: string; value: string }>) {
      if (!this.isBikeTagAdmin) {
        return 'incorrect permissions'
      }

      try {
        const response = await client.plainRequest({
          method: 'POST',
          url: getApiUrl('settings'),
          headers: {
            authorization: `Bearer ${this.auth0Token}`,
          },
          data: { settings },
        })

        if (response.status > 199 && response.status < 300) {
          this.resetBikeTagCache()
          const gameResponse = await client.getGame({ game: this.gameName })
          if (gameResponse.success) {
            const game = gameResponse.data as Game
            this.SET_GAME(game)
          }
          return typeof response.data === 'string' ? JSON.parse(response.data) : response.data
        }

        return response.data?.error || 'failed to update game settings'
      } catch (e: any) {
        console.error('error updating game settings', e?.message ?? e)
        return 'error updating game settings'
      }
    },
    async requestGameSettingChange(payload: {
      settingKey: string
      settingName?: string
      settingDescription?: string
      currentValue?: string
      requestedValue: string
      reason: string
    }) {
      if (!this.isBikeTagAmbassador) {
        return 'incorrect permissions'
      }

      try {
        const response = await client.plainRequest({
          method: 'POST',
          url: getApiUrl('settings'),
          headers: {
            authorization: `Bearer ${this.auth0Token}`,
          },
          data: {
            requestChange: true,
            ...payload,
          },
        })

        if (response.status > 199 && response.status < 300) {
          return typeof response.data === 'string' ? JSON.parse(response.data) : response.data
        }

        return response.data?.error || 'failed to send setting change request'
      } catch (e: any) {
        console.error('error sending setting change request', e?.message ?? e)
        return 'error sending setting change request'
      }
    },
    async fixQueueIssues(fixKey?: string) {
      if (!this.isBikeTagAdmin) {
        return 'incorrect permissions'
      }

      try {
        const response = await client.plainRequest({
          method: 'POST',
          url: getApiUrl('queue-fix'),
          data: { fix: true, ...(fixKey ? { fixKey } : {}) },
          headers: {
            authorization: `Bearer ${this.auth0Token}`,
          },
        })

        if (response.status > 199 && response.status < 300) {
          this.resetBikeTagCache()
          return typeof response.data === 'string' ? JSON.parse(response.data) : response.data
        }

        return response.data?.error || 'failed to fix queue'
      } catch (e: any) {
        console.error('error fixing queue', e?.message ?? e)
        return 'error fixing queue'
      }
    },
    async deleteQueueIssue(issue: { key?: string; url?: string }) {
      if (!this.isBikeTagAdmin) {
        return 'incorrect permissions'
      }

      try {
        const response = await client.plainRequest({
          method: 'POST',
          url: getApiUrl('queue-fix'),
          data: {
            deleteKey: issue.key,
            deleteUrl: issue.url,
          },
          headers: {
            authorization: `Bearer ${this.auth0Token}`,
          },
        })

        if (response.status > 199 && response.status < 300) {
          this.resetBikeTagCache()
          return typeof response.data === 'string' ? JSON.parse(response.data) : response.data
        }

        return response.data?.error || 'failed to delete queue file'
      } catch (e: any) {
        console.error('error deleting queue file', e?.message ?? e)
        return 'error deleting queue file'
      }
    },
    async deleteWrongRoundQueueFiles() {
      if (!this.isBikeTagAdmin) {
        return 'incorrect permissions'
      }

      try {
        const response = await client.plainRequest({
          method: 'POST',
          url: getApiUrl('queue-fix'),
          data: {
            deleteWrongRound: true,
          },
          headers: {
            authorization: `Bearer ${this.auth0Token}`,
          },
        })

        if (response.status > 199 && response.status < 300) {
          this.resetBikeTagCache()
          return typeof response.data === 'string' ? JSON.parse(response.data) : response.data
        }

        return response.data?.error || 'failed to delete wrong-round queue files'
      } catch (e: any) {
        console.error('error deleting wrong-round queue files', e?.message ?? e)
        return 'error deleting wrong-round queue files'
      }
    },
    async clearQueueFolder() {
      if (!this.isBikeTagAdmin) {
        return 'incorrect permissions'
      }

      try {
        const response = await client.plainRequest({
          method: 'POST',
          url: getApiUrl('queue-fix'),
          data: {
            clearQueue: true,
          },
          headers: {
            authorization: `Bearer ${this.auth0Token}`,
          },
        })

        if (response.status > 199 && response.status < 300) {
          this.resetBikeTagCache()
          return typeof response.data === 'string' ? JSON.parse(response.data) : response.data
        }

        return response.data?.error || 'failed to clear queue'
      } catch (e: any) {
        console.error('error clearing queue', e?.message ?? e)
        return 'error clearing queue'
      }
    },
    async moveQueueFoundToMain(issue: { key?: string; url?: string; targetTagnumber?: number }) {
      if (!this.isBikeTagAdmin) {
        return 'incorrect permissions'
      }

      try {
        const response = await client.plainRequest({
          method: 'POST',
          url: getApiUrl('queue-fix'),
          data: {
            moveToMainKey: issue.key,
            moveToMainUrl: issue.url,
            moveToMainTargetRound: issue.targetTagnumber,
          },
          headers: {
            authorization: `Bearer ${this.auth0Token}`,
          },
        })

        if (response.status > 199 && response.status < 300) {
          this.resetBikeTagCache()
          return typeof response.data === 'string' ? JSON.parse(response.data) : response.data
        }

        return response.data?.error || 'failed to move queue found image to main'
      } catch (e: any) {
        const message =
          e?.response?.data?.error ?? e?.message ?? 'error moving queue found image to main'
        console.error('error moving queue found image to main', message)
        return typeof message === 'string' ? message : 'error moving queue found image to main'
      }
    },
    async resendLatestPostNotifications(notificationTargets: string[]) {
      if (!this.isBikeTagAdmin) {
        return 'incorrect permissions'
      }
      if (!Array.isArray(notificationTargets) || !notificationTargets.length) {
        return 'select at least one notification destination'
      }

      try {
        const response = await client.plainRequest({
          method: 'POST',
          url: getApiUrl('autopost-notify'),
          data: {
            force: true,
            notificationTargets,
          },
          headers: {
            authorization: `Bearer ${this.auth0Token}`,
          },
        })

        if (response.status > 199 && response.status < 300) {
          return typeof response.data === 'string' && response.data.length
            ? JSON.parse(response.data)
            : response.data || []
        }

        return Array.isArray(response.data)
          ? response.data.join(' ')
          : response.data?.error || response.data || 'failed to resend post notifications'
      } catch (e: any) {
        console.error('error resending post notifications', e?.message ?? e)
        const errorData = e.response?.data
        if (Array.isArray(errorData)) return errorData
        if (typeof errorData === 'string') {
          try {
            const parsedData = JSON.parse(errorData)
            if (Array.isArray(parsedData)) return parsedData
          } catch {
            // Keep the original response text for non-JSON errors.
          }
        }
        return errorData?.error || errorData || 'error resending post notifications'
      }
    },
    async dequeueTag(d: any) {
      if (this.profile?.isBikeTagAmbassador) {
        try {
          const dequequeTagResponse = await client.plainRequest({
            method: 'POST',
            url: getApiUrl('delete'),
            data: { tag: d, ambassadorId: this.profile.sub },
            headers: {
              authorization: `Bearer ${this.auth0Token}`,
            },
          })

          if (dequequeTagResponse.status > 199 && dequequeTagResponse.status < 300) {
            this.resetBikeTagCache()
            return true
          } else {
            return `BikeTag #${d.tagnumber} couldn't be dequeued`
          }
        } catch (e: any) {
          console.error('error deleting tag', e?.message ?? e)
          return 'error deleting tag'
        }
      }

      return 'incorrect permissions'
    },
    async deleteCurrentTag(d: any) {
      if (this.profile?.isBikeTagAmbassador) {
        try {
          d.folder = 'main'
          const deleteTagResponse = await client.plainRequest({
            method: 'POST',
            url: getApiUrl('delete'),
            data: { tag: d, ambassadorId: this.profile.sub },
            headers: {
              authorization: `Bearer ${this.auth0Token}`,
            },
          })
          if (deleteTagResponse.status > 199 && deleteTagResponse.status < 300) {
            this.resetBikeTagCache()
            return true
          } else {
            return `BikeTag #${d.tagnumber} couldn't be deleted`
          }
        } catch (e: any) {
          console.error('error deleting tag', e?.message ?? e)
          return 'error deleting tag'
        }
      }

      return 'incorrect permissions'
    },
    async updateCurrentTag(d: any) {
      if (this.profile?.isBikeTagAmbassador) {
        try {
          const updateTagResponse = await client.plainRequest({
            method: 'POST',
            url: getApiUrl('update'),
            data: { tag: d, ambassadorId: this.profile.sub, metadataOnly: true },
            headers: {
              authorization: `Bearer ${this.auth0Token}`,
            },
          })
          if (
            updateTagResponse.status > 199 &&
            updateTagResponse.status < 300 &&
            updateTagResponse.data?.success !== false
          ) {
            this.resetBikeTagCache()
            return true
          } else {
            return updateTagResponse.data?.error || `BikeTag #${d.tagnumber} couldn't be updated`
          }
        } catch (e: any) {
          console.error('error updating tag', e?.message ?? e)
          return e?.response?.data?.error || 'error updating tag'
        }
      }

      return 'incorrect permissions'
    },
    async launchGameTag(d: any) {
      if (!this.isBikeTagAmbassador && !this.isBikeTagAdmin) {
        return 'incorrect permissions'
      }

      let stage = 'preparing the launch'
      const describeError = (value: any): string => {
        if (typeof value === 'string') return value.trim().slice(0, 1000)
        if (value instanceof Error) {
          return (value.message || value.name || '').trim().slice(0, 1000)
        }
        if (value && typeof value === 'object') {
          const detail = value.error ?? value.message ?? value.detail ?? value.code
          if (detail !== undefined && detail !== value) return describeError(detail)
          try {
            const serialized = JSON.stringify(value)
            return serialized === '{}' ? '' : serialized.slice(0, 1000)
          } catch {
            return ''
          }
        }
        return value == null ? '' : String(value)
      }

      try {
        stage = 'loading game storage settings'
        const launchGame = this.game?.name ? this.game : await this.setGame(this.gameName)
        if (!launchGame?.name) {
          return `Could not load game storage settings for ${this.gameName}.`
        }

        const gameContext = client.setGameContext(launchGame)
        const configuredAdapters = client.config().availableApis
        console.info('[launchGameTag] Resolved game image storage', {
          game: this.gameName,
          imageSource: gameContext.imageSource ?? 'unconfigured',
          configuredAdapters,
        })
        if (!gameContext.imageSource) {
          return `Image storage is not configured for ${this.gameName}. Set the game image provider to AWS or Imgur before launching.`
        }

        stage = 'refreshing upload credentials'
        console.info('[launchGameTag] Refreshing upload credentials', { game: this.gameName })
        await this.fetchCredentials(true)

        const uploadPlayerId = d.playerId?.length ? d.playerId : this.profile.sub
        let tag = {
          ...d,
          game: this.gameName,
          tagnumber: 1,
          playerId: uploadPlayerId,
          folder: 'main',
        }

        if (d.mysteryImage && !d.mysteryImageUrl) {
          stage = 'calling the mystery image upload'
          console.info('[launchGameTag] Starting mystery image upload', {
            game: this.gameName,
            tagnumber: tag.tagnumber,
            contentType: d.mysteryImage.type ?? 'image/jpeg',
            imageSizeBytes: d.mysteryImage.size,
            hasPlayerId: !!uploadPlayerId,
          })
          const upload = await client.uploadTagImage({
            ...tag,
            mysteryImage: d.mysteryImage,
            contentType: d.mysteryImage.type ?? 'image/jpeg',
          })
          console.info('[launchGameTag] Mystery image upload returned', {
            game: this.gameName,
            success: upload.success,
            status: upload.status,
            source: upload.source,
            error: upload.error,
            hasImageUrl: !!upload.data?.mysteryImageUrl,
          })
          if (!upload.success) {
            const detail = describeError(upload.error) || 'upload returned no error detail'
            console.error('[launchGameTag] Mystery image upload failed', {
              game: this.gameName,
              status: upload.status,
              source: upload.source,
              error: upload.error,
            })
            return `Mystery image upload failed${upload.status ? ` (HTTP ${upload.status})` : ''}: ${detail}`
          }
          tag = { ...tag, ...upload.data }
        }

        if (!tag.mysteryImageUrl?.length) {
          return 'Mystery image is missing after upload; the launch request was not sent.'
        }

        stage = 'sending the launch request'
        console.info('[launchGameTag] Sending launch endpoint request', {
          game: this.gameName,
          tagnumber: tag.tagnumber,
          hasPlayerId: !!uploadPlayerId,
          hasMysteryImageUrl: !!tag.mysteryImageUrl,
        })
        const response = await client.plainRequest({
          method: 'POST',
          url: getApiUrl('launch'),
          data: {
            game: tag.game,
            playerId: uploadPlayerId,
            mysteryPlayer: tag.mysteryPlayer,
            mysteryTime: tag.mysteryTime,
            mysteryImageUrl: tag.mysteryImageUrl,
            hint: tag.hint,
            ambassadorId: this.profile.sub,
          },
          headers: {
            authorization: `Bearer ${this.auth0Token}`,
          },
        })
        console.info('[launchGameTag] Launch endpoint responded', {
          game: this.gameName,
          status: response.status,
          success: response.status > 199 && response.status < 300,
        })

        if (response.status > 199 && response.status < 300) {
          const result =
            typeof response.data === 'string' ? JSON.parse(response.data) : response.data
          if (result.errors) {
            const errorMessages = result.results
              ?.filter((r: any) => r.error)
              ?.map((r: any) => r.message || r.error)
              ?.join(', ')
            const detail = errorMessages || result.error || result.message || 'no reason provided'
            console.error('[launchGameTag] Launch function rejected the game', {
              game: this.gameName,
              result,
            })
            return `The launch function rejected the game: ${detail}`
          }
          this.resetBikeTagCache()
          return true
        }

        const responseDetail = describeError(response.data)
        const statusMessage = `Launch request failed with HTTP ${response.status}`
        console.error('[launchGameTag] Unexpected launch response', {
          game: this.gameName,
          status: response.status,
          data: response.data,
        })
        return responseDetail ? `${statusMessage}: ${responseDetail}` : statusMessage
      } catch (e: any) {
        const status = e?.response?.status
        const responseData = e?.response?.data
        const detail =
          describeError(responseData) ||
          describeError(e) ||
          'No response details were provided by the browser or server.'
        const failure = `${stage} failed${status ? ` (HTTP ${status})` : ''}: ${detail}`
        console.error('[launchGameTag] Launch failed', {
          game: this.gameName,
          stage,
          status,
          responseData,
          errorType: typeof e,
          errorName: e?.name,
          errorCode: e?.code,
          errorMessage: e?.message,
          errorStack: e?.stack,
          error: e,
        })
        return failure
      }
    },
    async createNewRoundTag(d: any) {
      if (!this.profile?.isBikeTagAmbassador) {
        return 'incorrect permissions'
      }

      try {
        await this.fetchCredentials(true)

        const uploadPlayerId = d.playerId?.length ? d.playerId : this.profile.sub
        const tag = { ...d, game: this.gameName, playerId: uploadPlayerId }

        if (d.foundImage && !d.foundImageUrl) {
          // A find belongs to the previous round. Upload only that photo so the
          // adapters cannot interpret a two-photo payload as a queued submission.
          const foundUpload = await client.uploadTagImage({
            ...tag,
            tagnumber: d.tagnumber - 1,
            folder: 'queue',
            hash: this.game.queuehash,
            type: 'stream',
            contentType: d.foundImage.type || 'image/jpeg',
            mysteryImage: undefined,
            mysteryImageUrl: undefined,
          })
          if (!foundUpload.success) {
            return foundUpload.error || 'failed to upload found image'
          }
          tag.foundImageUrl = foundUpload.data?.foundImageUrl
          tag.foundTime = foundUpload.data?.foundTime ?? tag.foundTime
        }

        if (d.mysteryImage && !d.mysteryImageUrl) {
          const mysteryUpload = await client.uploadTagImage({
            ...tag,
            folder: 'queue',
            hash: this.game.queuehash,
            type: 'stream',
            contentType: d.mysteryImage.type || 'image/jpeg',
            foundImage: undefined,
            foundImageUrl: undefined,
          })
          if (!mysteryUpload.success) {
            return mysteryUpload.error || 'failed to upload mystery image'
          }
          tag.mysteryImageUrl = mysteryUpload.data?.mysteryImageUrl
          tag.mysteryTime = mysteryUpload.data?.mysteryTime ?? tag.mysteryTime
        }

        if (!tag.foundImageUrl?.length || !tag.mysteryImageUrl?.length) {
          return 'found and mystery images are required'
        }

        if ((d.foundImage && !d.foundImageUrl) || (d.mysteryImage && !d.mysteryImageUrl)) {
          await client.getQueue({ resize: true, reindex: true }, { source: 'biketag' })
        }

        const response = await client.plainRequest({
          method: 'POST',
          url: getApiUrl('new'),
          data: {
            game: tag.game,
            tagnumber: tag.tagnumber,
            playerId: uploadPlayerId,
            foundPlayer: tag.foundPlayer,
            foundTime: tag.foundTime,
            foundLocation: tag.foundLocation,
            foundImageUrl: tag.foundImageUrl,
            mysteryPlayer: tag.mysteryPlayer,
            mysteryTime: tag.mysteryTime,
            mysteryImageUrl: tag.mysteryImageUrl,
            hint: tag.hint,
            ambassadorId: this.profile.sub,
          },
          headers: {
            authorization: `Bearer ${this.auth0Token}`,
          },
        })

        if (response.status > 199 && response.status < 300) {
          const result =
            typeof response.data === 'string' ? JSON.parse(response.data) : response.data
          if (result.errors) {
            const errorMessages = result.results
              ?.filter((r: any) => r.error)
              ?.map((r: any) => r.message || r.error)
              ?.join(', ')
            return errorMessages || 'failed to create new round'
          }
          this.resetBikeTagCache()
          return true
        }

        return response.data?.error || `BikeTag round #${tag.tagnumber} couldn't be created`
      } catch (e: any) {
        console.error('error creating new round', e?.message ?? e)
        const body = e?.response?.data
        if (typeof body === 'string') return body
        if (body?.errors && Array.isArray(body.results)) {
          const errorMessages = body.results
            .filter((r: any) => r?.error)
            .map((r: any) => r.message || r.error)
            .join(', ')
          if (errorMessages) return errorMessages
        }
        return body?.error || 'error creating new round'
      }
    },
    async assignPlayerName(profile: any) {
      const nameAssigned = await client.plainRequest({
        method: 'PUT',
        url: getApiUrl('profile'),
        headers: {
          authorization: `Bearer ${profile.token}`,
          'content-type': 'application/json',
        },
        data: { user_metadata: { name: profile.user_metadata?.name } },
      })

      if (nameAssigned.status === 200) {
        profile.name = nameAssigned.data.user_metadata.name
        return this.SET_PROFILE(profile)
      }

      return null
    },
    async updateProfile(profile: any) {
      // Update Auth0 Profile
      profile.name = this.profile.name
      const user_metadata = profile.user_metadata
      const updatedProfileResponse = await client.plainRequest({
        method: 'PATCH',
        url: getApiUrl('profile'),
        headers: {
          authorization: `Bearer ${profile.token}`,
          'content-type': 'application/json',
        },
        data: { user_metadata },
      })

      return this.SET_PROFILE(updatedProfileResponse.data)
    },
    async checkPasscode({ name, passcode }: any) {
      return client.plainRequest({
        method: 'GET',
        url: getApiUrl('profile'),
        headers: {
          authorization: `Basic ${encodeBikeTagString(`${name}::${passcode}`)}`,
        },
      })
    },
    getBikeTagAchievement(name: string) {
      return this.achievements.find((a) => a.name === name)
    },
    getBikeTagAchievements(names: string | string[]) {
      names = Array.isArray(names) ? names : [names]
      return this.achievements.filter((a) => names.includes(a.name))
    },
    async approveRejectedImage(imageUrl: string) {
      if (!this.profile?.isBikeTagAmbassador) {
        return 'incorrect permissions'
      }

      try {
        const response = await client.plainRequest({
          method: 'POST',
          url: getApiUrl('rejections'),
          data: {
            action: 'approve',
            imageUrl,
            ambassadorId: this.profile.sub,
            currentRound: this.currentBikeTag?.tagnumber,
          },
          headers: {
            authorization: `Bearer ${this.auth0Token}`,
          },
        })

        if (response.status >= 200 && response.status < 300) {
          await this.fetchRejectedImages(false)
          await this.fetchQueuedTags(false)
          return true
        }

        return response.data?.error ?? 'failed to approve rejected image'
      } catch (error: any) {
        return error?.message ?? 'failed to approve rejected image'
      }
    },
    async deleteRejectedImage(imageUrl: string) {
      if (!this.profile?.isBikeTagAmbassador) {
        return 'incorrect permissions'
      }

      try {
        const response = await client.plainRequest({
          method: 'POST',
          url: getApiUrl('rejections'),
          data: {
            action: 'delete',
            imageUrl,
            ambassadorId: this.profile.sub,
            currentRound: this.currentBikeTag?.tagnumber,
          },
          headers: {
            authorization: `Bearer ${this.auth0Token}`,
          },
        })

        if (response.status >= 200 && response.status < 300) {
          await this.fetchRejectedImages(false)
          return true
        }

        return response.data?.error ?? 'failed to delete rejected image'
      } catch (error: any) {
        return error?.message ?? 'failed to delete rejected image'
      }
    },
    async fetchRejectedImages(cached = true) {
      if (!this.profile?.isBikeTagAmbassador) {
        return []
      }

      try {
        const response = await client.plainRequest({
          method: 'GET',
          url: getApiUrl('rejections'),
          cached,
          params: {
            ambassadorId: this.profile.sub,
            currentRound: this.currentBikeTag?.tagnumber,
          },
          headers: {
            authorization: `Bearer ${this.auth0Token}`,
          },
        })

        const rejected = response.data?.rejected ?? []
        this.SET_REJECTED_IMAGES(rejected)
        return rejected
      } catch (error: any) {
        debug(`${BikeTagDefaults.store}::fetch-rejected-images`, error?.message ?? error, 'warn')
        return []
      }
    },
    async ensureScreeningAuth(): Promise<string | undefined> {
      let token = resolveBikeTagJwtToken(this.token)

      if (!token?.length && this.profile?.sub) {
        await this.fetchCredentials(true)
        token = resolveBikeTagJwtToken(this.token)
      }

      if (token?.length) {
        this.token = token
        client.config({ biketag: { clientToken: token } } as any, false, true)
      }

      return token
    },
    async applyPlayerRejectedUploadState(rejected: PlayerRejectedUpload) {
      await this.fetchQueuedTags(false)

      if (rejected.type === 'found') {
        if (this.playerTag?.foundImageUrl?.length) {
          this.SET_QUEUED_TAG({})
        }
        this.RESET_FORM_STEP_TO_FOUND()
        return
      }

      if (rejected.type === 'mystery') {
        const queuedFoundTag: any = BikeTagClient.getters.getOnlyFoundTagFromTagData(this.playerTag)
        this.SET_QUEUED_TAG(queuedFoundTag)
        this.RESET_FORM_STEP_TO_MYSTERY()
      }
    },
    async fetchPlayerRejectedUpload() {
      if (!isScreeningEnabled(this.game?.settings) || !this.profile?.sub) {
        return null
      }

      const token = await this.ensureScreeningAuth()
      if (!token?.length) {
        debug(`${BikeTagDefaults.store}::fetch-rejected-upload`, 'no JWT available', 'warn')
        return null
      }

      try {
        const response = await client.plainRequest({
          method: 'GET',
          url: getApiUrl('screen'),
          params: {
            playerId: this.profile.sub,
            statusOnly: 'true',
            currentRound: this.currentBikeTag?.tagnumber,
          },
          headers: getBikeTagJwtAuthHeaders(token),
        })

        const data = response.data ?? {}

        if (data.rejected) {
          this.SET_PLAYER_REJECTED_UPLOAD(data.rejected)
          clearUploadRateLimitKey(
            this.gameName,
            this.currentBikeTag?.tagnumber ?? 0,
            data.rejected.type,
          )
          await this.applyPlayerRejectedUploadState(data.rejected)
        }

        return data.rejected ?? null
      } catch (error: any) {
        debug(`${BikeTagDefaults.store}::fetch-rejected-upload`, error?.message ?? error, 'warn')
        return null
      }
    },
    async screenUploadedImage(imageUrl: string, imageType: 'found' | 'mystery', playerIp = '') {
      if (!isScreeningEnabled(this.game?.settings)) {
        return
      }

      const screeningKey = `${imageType}:${imageUrl}`
      if (this.screenedUploadKeys.includes(screeningKey)) {
        return
      }

      const token = await this.ensureScreeningAuth()
      if (!token?.length) {
        debug(`${BikeTagDefaults.store}::screen-image`, 'no JWT available', 'warn')
        return
      }

      this.screenedUploadKeys.push(screeningKey)

      void client
        .plainRequest({
          method: 'POST',
          url: getApiUrl('screen-background'),
          data: {
            imageUrl,
            imageType,
            playerId: this.profile.sub,
            playerIP: playerIp,
            currentRound: this.currentBikeTag?.tagnumber,
          },
          headers: getBikeTagJwtAuthHeaders(token),
        })
        .catch((error: any) => {
          this.screenedUploadKeys = this.screenedUploadKeys.filter((key) => key !== screeningKey)
          debug(`${BikeTagDefaults.store}::screen-image`, error?.message ?? error, 'warn')
        })

      this.schedulePlayerRejectionChecks()
    },
    schedulePlayerRejectionChecks() {
      if (typeof window === 'undefined') return

      const delaysMs = [15000, 30000, 45000, 60000]
      for (const delayMs of delaysMs) {
        window.setTimeout(() => {
          void this.fetchPlayerRejectedUpload()
        }, delayMs)
      }
    },
    cleanupRejectedUpload(imageType: 'found' | 'mystery', rejectedImageUrl?: string) {
      return this.cleanupRejectedUploadForSlot(imageType, rejectedImageUrl)
    },
    async cleanupRejectedUploadForSlot(imageType: 'found' | 'mystery', rejectedImageUrl?: string) {
      if (!isScreeningEnabled(this.game?.settings)) {
        return false
      }

      const token = await this.ensureScreeningAuth()
      if (!token?.length) {
        return false
      }

      try {
        const response = await client.plainRequest({
          method: 'POST',
          url: getApiUrl('screen'),
          data: {
            action: 'cleanup-rejected',
            imageType,
            playerId: this.profile.sub,
            currentRound: this.currentBikeTag?.tagnumber,
            ...(rejectedImageUrl?.length ? { imageUrl: rejectedImageUrl } : {}),
          },
          headers: getBikeTagJwtAuthHeaders(token),
        })

        if (response.status >= 200 && response.status < 300 && response.data?.deleted) {
          if (this.playerRejectedUpload?.type === imageType) {
            this.SET_PLAYER_REJECTED_UPLOAD(null)
          }
          await this.fetchQueuedTags(false)
        }

        return response.status >= 200 && response.status < 300
      } catch (error: any) {
        debug(`${BikeTagDefaults.store}::cleanup-rejected`, error?.message ?? error, 'warn')
        return false
      }
    },
    async dequeueFoundTag() {
      if (this.profile?.sub && this.playerTag?.playerId === this.profile.sub) {
        const queuedTag: any = this.playerTag
        return client.deleteTag(queuedTag).then(async (t) => {
          if (t.success) {
            debug(`${BikeTagDefaults.store}::dequeue-found-tag`, this.playerTag)
            await client.getQueue(
              { resize: true, reindex: true },
              { source: 'biketag', cached: false },
            )
            this.SET_QUEUED_TAG()
            this.RESET_FORM_STEP_TO_FOUND()

            return true
          } else {
            return t.error ? t.error : Array.isArray(t.data) ? t.data.join(' - ') : t.data
          }
        })
      }

      return false
    },
    async dequeueMysteryTag() {
      if (this.profile?.sub && this.playerTag?.playerId === this.profile.sub) {
        const queuedFoundTag: any = BikeTagClient.getters.getOnlyFoundTagFromTagData(this.playerTag)
        const queuedMysteryTag: any = BikeTagClient.getters.getOnlyMysteryTagFromTagData(
          this.playerTag,
        )
        return client.deleteTag(queuedMysteryTag).then(async (t) => {
          if (t.success) {
            debug(`${BikeTagDefaults.store}::dequeue-mystery-tag`, 'mystery tag dequeued')
            await client.getQueue(
              { resize: true, reindex: true },
              { source: 'biketag', cached: false },
            )
            this.SET_QUEUED_TAG(queuedFoundTag)
            this.RESET_FORM_STEP_TO_MYSTERY()

            return true
          } else {
            debug(
              `${BikeTagDefaults.store}::dequeue-mystery-tag`,
              'dequeue BikeTag failed: ' + t.error,
              'error',
            )
            return t.error
          }
        })
      }
      return false
    },
    async addFoundTag(d: any, record?: SubmissionStageRecorder) {
      debug(
        'gps::store::add-found-tag',
        {
          inputGps: summarizeTagGps(d?.gps),
          tagnumber: d?.tagnumber,
          hasFoundImage: !!d?.foundImage,
          hasFoundImageUrl: !!d?.foundImageUrl,
        },
        'info',
      )
      if (d.foundImage && !d.foundImageUrl) {
        if (!(await this.fetchCredentials()))
          throw new Error('Could not establish player credentials')
        d.playerId = this.profile.sub

        await observeSubmissionStage(
          'found:cleanup-rejected-upload',
          () => this.cleanupRejectedUploadForSlot('found', this.playerRejectedUpload?.imageUrl),
          record,
        )

        this.screenedUploadKeys = this.screenedUploadKeys.filter((key) => !key.startsWith('found:'))

        return observeSubmissionStage(
          'found:queue-tag',
          () => queueTagWithUploadRecovery(client, d, record),
          record,
        ).then(async (t) => {
          if (t.success) {
            debug(
              'gps::store::add-found-tag-response',
              {
                responseGps: summarizeTagGps(t.data?.gps),
                inputGps: summarizeTagGps(d?.gps),
                tagnumber: t.data?.tagnumber,
              },
              'info',
            )
            await observeSubmissionStage(
              'found:refresh-queue',
              () => client.getQueue({ resize: true, reindex: true }, { source: 'biketag' }),
              record,
            )
            const imageUrl = t.data?.foundImageUrl
            if (imageUrl) {
              void this.screenUploadedImage(imageUrl, 'found', d.playerIP ?? '')
            }

            this.SET_PLAYER_REJECTED_UPLOAD(null)
            this.SET_QUEUE_FOUND(t.data)
          } else {
            debug(
              `${BikeTagDefaults.store}::queue-found-tag`,
              'queue (Found) BikeTag failed: ' + t.error,
              'error',
            )
            return t.error
          }
          return t.success
        })
      }
      return this.SET_QUEUE_FOUND(d)
    },
    async addMysteryTag(d: any, record?: SubmissionStageRecorder) {
      if (d.mysteryImage && !d.mysteryImageUrl) {
        if (!(await this.fetchCredentials()))
          throw new Error('Could not establish player credentials')
        d.playerId = this.profile.sub

        await observeSubmissionStage(
          'mystery:cleanup-rejected-upload',
          () => this.cleanupRejectedUploadForSlot('mystery', this.playerRejectedUpload?.imageUrl),
          record,
        )

        this.screenedUploadKeys = this.screenedUploadKeys.filter(
          (key) => !key.startsWith('mystery:'),
        )

        return observeSubmissionStage(
          'mystery:queue-tag',
          () => queueTagWithUploadRecovery(client, d, record),
          record,
        ).then(async (t) => {
          if (t.success) {
            await observeSubmissionStage(
              'mystery:refresh-queue',
              () => client.getQueue({ resize: true, reindex: true }, { source: 'biketag' }),
              record,
            )
            const imageUrl = t.data?.mysteryImageUrl
            if (imageUrl) {
              void this.screenUploadedImage(imageUrl, 'mystery', d.playerIP ?? '')
            }

            this.SET_PLAYER_REJECTED_UPLOAD(null)
            this.SET_QUEUE_MYSTERY(t.data)
            await observeSubmissionStage(
              'mystery:refresh-queue',
              () => client.getQueue({ resize: true, reindex: true }, { source: 'biketag' }),
              record,
            )
          } else {
            debug(
              `${BikeTagDefaults.store}::queue-mystery-tag`,
              'queue (Mystery) BikeTag failed: ' + t.error,
              'error',
            )
            return t.error
          }
          return t.success
        })
      }
      return this.SET_QUEUE_MYSTERY(d)
    },
    async postNewBikeTag(d: any, record?: SubmissionStageRecorder) {
      debug(
        'gps::store::post-new-biketag',
        {
          inputGps: summarizeTagGps(d?.gps),
          playerTagGps: summarizeTagGps(this.playerTag?.gps),
          tagnumber: d?.tagnumber,
        },
        'info',
      )
      if (d.mysteryImageUrl && d.foundImageUrl) {
        d.playerId = this.profile.sub

        return observeSubmissionStage('post:queue-tag', () => client.queueTag(d), record).then(
          async (t) => {
            if (t.success) {
              debug(
                'gps::store::post-new-biketag-response',
                {
                  responseGps: summarizeTagGps(t.data?.gps),
                  inputGps: summarizeTagGps(d?.gps),
                  playerTagGps: summarizeTagGps(this.playerTag?.gps),
                },
                'info',
              )
              this.SET_QUEUED_SUBMITTED(t.data)
              await observeSubmissionStage(
                'post:refresh-queue',
                () => client.getQueue({ resize: true, reindex: true }, { source: 'biketag' }),
                record,
              )
            } else {
              debug(
                `${BikeTagDefaults.store}::queue-post-tag`,
                'queue (Post) BikeTag failed: ' + t.error,
                'error',
              )
              return t.error
            }
            return t.success
          },
        )
      }
      return false
    },
    // async resetFormStep() {
    //   return this.RESET_FORM_STEP()
    // },
    // async resetFormStepToFound() {
    //   await this.SET_QUEUED_TAG()
    //   return this.RESET_FORM_STEP_TO_FOUND()
    // },
    // async resetFormStepToMystery() {
    //   await this.SET_QUEUED_TAG({
    //     foundImage: this.playerTag.foundImage,
    //     foundImageUrl: this.playerTag.foundImageUrl,
    //     foundLocation: this.playerTag.foundLocation,
    //     foundPlayer: this.playerTag.foundPlayer,
    //     playerId: this.playerTag.playerId,
    //   })
    //   return this.RESET_FORM_STEP_TO_MYSTERY()
    // },
    // async resetFormStepToPost() {
    //   await this.SET_QUEUED_TAG({
    //     foundImage: this.playerTag.foundImage,
    //     foundImageUrl: this.playerTag.foundImageUrl,
    //     foundLocation: this.playerTag.foundLocation,
    //     foundPlayer: this.playerTag.foundPlayer,
    //     mysteryImage: this.playerTag.foundImage,
    //     playerId: this.playerTag.playerId,
    //     mysteryImageUrl: this.playerTag.foundImageUrl,
    //     hint: this.playerTag.hint,
    //     mysteryPlayer: this.playerTag.mysteryPlayer,
    //   })
    //   // return this.RESET_FORM_STEP_TO_POST()
    //   return undefined
    // },

    // ==================================================================
    // ======= mutations ================================================
    // ==================================================================

    SET_PROFILE(profile?: any) {
      const oldState = this.profile
      if (!profile || profile.sub !== oldState?.sub) {
        this.token = setTokenInCookie('')
        client.config(
          {
            biketag: {
              ...client.config().biketag,
              clientPlayerId: undefined,
              clientToken: undefined,
            },
          },
          true,
        )
      }

      if (profile) {
        profile = { ...profile }
        if (isGlobalAdminEmail(profile.email)) {
          profile.isBikeTagAdmin = true
          profile.isBikeTagAmbassador = true
        }
      }

      if (
        profile &&
        (profile.sub !== oldState?.sub ||
          profile.name !== oldState?.name ||
          profile?.user_metadata?.name !== oldState?.user_metadata?.name ||
          profile?.isBikeTagAmbassador !== oldState?.isBikeTagAmbassador ||
          profile?.isBikeTagAdmin !== oldState?.isBikeTagAdmin)
      ) {
        this.profile = profile
        setProfileCookie(profile)
        debug(`${BikeTagDefaults.store}::profile`, profile)
      } else if (!profile) {
        setProfileCookie()
        this.profile = getProfileFromCookie()
        debug(`${BikeTagDefaults.store}::profile`, this.profile)
      }

      return this.profile
    },
    SET_GAME(game: any) {
      const oldState = this.game
      this.game = game ? { ...game, settings: game.settings ?? {} } : game
      this.fetchingData = true

      if (oldState?.name !== game?.name) {
        debug(`${BikeTagDefaults.store}::game`, { game })
      }

      return this.game
    },
    SET_ALL_GAMES(allGames: any) {
      const oldState = this.allGames
      this.allGames = allGames
      this.fetchingData = true

      if (oldState?.length !== allGames?.length) {
        debug(`${BikeTagDefaults.store}::all-games`, { allGames })
      }

      return this.allGames
    },
    SET_CURRENT_TAG(tag: any) {
      const oldState = this.currentBikeTag
      this.currentBikeTag = tag

      if (oldState?.tagnumber !== tag?.tagnumber) {
        debug(`${BikeTagDefaults.store}::current-bike-tag`, { tag })
      }

      return this.currentBikeTag
    },
    SET_ACHIEVEMENTS(achievements: any) {
      const oldState = this.achievements
      this.achievements = achievements

      if (oldState?.length !== achievements?.length) {
        debug(`${BikeTagDefaults.store}::achievements`, { achievements })
      }

      return this.achievements
    },
    SET_TAGS(tags: any) {
      const oldState = this.tags
      this.tags = tags

      if (oldState?.length !== tags?.length) {
        debug(`${BikeTagDefaults.store}::tags`, { tags })
      }

      return this.tags
    },
    SET_LEADERBOARD(leaderboard: any) {
      const oldState = this.leaderboard
      this.leaderboard = leaderboard

      if (oldState?.length !== leaderboard?.length) {
        debug(`${BikeTagDefaults.store}::leaderboard`, { leaderboard })
      }

      return this.leaderboard
    },
    SET_PLAYER(player: any, existingPlayerIndex?: number) {
      if (player) {
        existingPlayerIndex =
          existingPlayerIndex ?? this.players.findIndex((p) => p.name === player.name)
        if (existingPlayerIndex !== -1) {
          const existingPlayer = this.players[existingPlayerIndex]
          player = { ...existingPlayer, ...player }
          player.tags = existingPlayer.tags?.length ? existingPlayer.tags : player.tags
          player.achievements = existingPlayer.achievements?.length
            ? existingPlayer.achievements
            : player.achievements
          player.games =
            existingPlayer.games?.length > player.games?.length
              ? existingPlayer.games
              : player.games
          this.players[existingPlayerIndex] = player
          debug(`${BikeTagDefaults.store}::player: ${player.name}`, { player })
        }
      }
      return player
    },
    SET_PLAYERS(players: any) {
      const oldState = this.players
      this.players = players

      if (oldState?.length !== players?.length) {
        debug(`${BikeTagDefaults.store}::players`, { players })
      }

      return this.players
    },
    SET_QUEUED_TAGS(queuedTags: any) {
      const oldState = this.tagsInRound
      this.tagsInRound = queuedTags

      if (oldState?.length !== queuedTags?.length || queuedTags.length === 0) {
        debug(`${BikeTagDefaults.store}::queued-tags`, { queuedTags })
      }

      return this.tagsInRound
    },
    SET_PLAYER_REJECTED_UPLOAD(rejected?: PlayerRejectedUpload | null) {
      this.playerRejectedUpload = rejected ?? null
      return this.playerRejectedUpload
    },
    SET_REJECTED_IMAGES(rejectedImages: any[] = []) {
      this.rejectedImages = rejectedImages
      return this.rejectedImages
    },
    SET_QUEUE_FOUND(data: any) {
      const oldState = this.playerTag
      debug(
        'gps::store::set-queue-found',
        {
          incomingGps: summarizeTagGps(data?.gps),
          previousGps: summarizeTagGps(oldState?.gps),
        },
        'info',
      )
      this.playerTag = BikeTagClient.createTagObject(data, this.playerTag)
      // setQueuedTagInCookie(this.queuedTag)

      // this.queuedTag.foundImageUrl = data.foundImageUrl
      // this.queuedTag.foundImage = data.foundImage
      // this.queuedTag.foundLocation = data.foundLocation
      // this.queuedTag.foundPlayer = data.foundPlayer
      // this.queuedTag.tagnumber = data.tagnumber
      // this.queuedTag.playerId = data.playerId

      if (
        oldState?.foundImageUrl !== data?.foundImageUrl ||
        oldState?.foundImage !== data?.foundImage ||
        oldState?.foundLocation !== data?.foundLocation ||
        oldState?.foundPlayer !== data?.foundPlayer ||
        oldState?.tagnumber !== data?.tagnumber ||
        /// In case of a reset to this step
        oldState?.mysteryPlayer !== data?.foundPlayer
      ) {
        debug(`${BikeTagDefaults.store}::queued-found-tag`, {
          ...this.playerTag,
          gpsTrace: summarizeTagGps(this.playerTag?.gps),
        })
        if (oldState?.mysteryPlayer !== data?.foundPlayer) {
          this.formStep = BiketagQueueFormSteps.roundJoined
        } else {
          this.formStep = BiketagQueueFormSteps.addFoundImage
        }
      }

      return this.playerTag
    },
    SET_QUEUE_MYSTERY(data: any) {
      const oldState = this.playerTag
      this.playerTag = BikeTagClient.createTagObject(data, this.playerTag)
      // setQueuedTagInCookie(this.queuedTag)

      // this.queuedTag.mysteryImageUrl = data.mysteryImageUrl
      // this.queuedTag.mysteryImage = data.mysteryImage
      // this.queuedTag.hint = data.hint
      // this.queuedTag.mysteryPlayer = data.mysteryPlayer ?? this.queuedTag.foundPlayer
      // this.queuedTag.tagnumber = data.tagnumber
      // this.queuedTag.playerId = data.playerId
      // this.queuedTag.game = data.game ?? this.game.name

      if (
        oldState?.mysteryImageUrl !== data?.mysteryImageUrl ||
        oldState?.mysteryImage !== data?.mysteryImage ||
        oldState?.hint !== data?.hint ||
        oldState?.mysteryPlayer !== data?.mysteryPlayer ||
        oldState?.discussionUrl !== data?.discussionUrl ||
        oldState?.mentionUrl !== data?.mentionUrl ||
        oldState?.tagnumber !== data?.tagnumber
      ) {
        debug(`${BikeTagDefaults.store}::queued-mystery-tag`, this.playerTag)
        if (
          oldState?.discussionUrl !== data?.discussionUrl ||
          oldState?.mentionUrl !== data?.mentionUrl
        ) {
          this.formStep = BiketagQueueFormSteps.roundPosted
        } else {
          this.formStep = BiketagQueueFormSteps.addMysteryImage
        }
      }

      return this.playerTag
    },
    SET_QUEUED_SUBMITTED(data: any) {
      const oldState = this.playerTag
      this.playerTag.discussionUrl = data.discussionUrl
      this.playerTag.mentionUrl = data.mentionUrl
      // setQueuedTagInCookie(this.queuedTag)

      if (
        oldState?.discussionUrl !== data?.discussionUrl ||
        oldState?.mentionUrl !== data?.mentionUrl
      ) {
        debug(`${BikeTagDefaults.store}::submitted-tag`, this.playerTag)
        this.formStep = BiketagQueueFormSteps.roundPosted
      }

      return this.playerTag
    },
    SET_QUEUED_TAG(data?: any) {
      const oldState = this.playerTag
      // setQueuedTagInCookie(data ? this.queuedTag : undefined)

      if (!data) {
        this.playerTag = {} as Tag
      } else if (
        oldState?.mysteryImageUrl !== data?.mysteryImageUrl ||
        oldState?.mysteryImage !== data?.mysteryImage ||
        oldState?.hint !== data?.hint ||
        oldState?.mysteryPlayer !== data?.mysteryPlayer ||
        oldState?.foundImageUrl !== data?.foundImageUrl ||
        oldState?.foundImage !== data?.foundImage ||
        oldState?.foundLocation !== data?.foundImageUrl ||
        oldState?.foundPlayer !== data?.foundPlayer ||
        oldState?.discussionUrl !== data?.discussionUrl ||
        oldState?.mentionUrl !== data?.mentionUrl ||
        oldState?.tagnumber !== data?.tagnumber
      ) {
        this.playerTag = BikeTagClient.createTagObject(data ?? {}, data ? {} : this.playerTag)
        debug(`${BikeTagDefaults.store}::queued-tag`, this.playerTag)
      }

      return this.playerTag
    },
    SET_FORM_STEP_TO_JOIN(force: any) {
      const setQueudState = this.formStep !== BiketagQueueFormSteps.roundJoined || force
      const oldState = this.formStep
      if (setQueudState && this.playerTag) {
        this.formStep = getQueuedTagState(this.playerTag)
      } else {
        this.formStep = BiketagQueueFormSteps.roundJoined
      }

      if (oldState !== this.formStep) {
        debug(`${BikeTagDefaults.store}::queue-state`, BiketagQueueFormSteps[this.formStep])
      }

      return this.formStep
    },
    SET_QUEUED_TAG_STATE(tag?: any) {
      // this.formStep = getQueuedTagState(tag ?? this.queuedTag)
      /// If the current player won the last round, set the tag state to share post
      if (
        this.currentBikeTag?.tagnumber > 1 &&
        ((this.profile?.name && this.profile?.name === this.currentBikeTag?.mysteryPlayer) ||
          (this.profile?.sub && this.profile?.sub === this.currentBikeTag?.playerId))
      ) {
        this.formStep = BiketagQueueFormSteps.shareBikeTagPost
      } else if (tag) {
        this.formStep = getQueuedTagState(tag)
      } else {
        this.formStep = BiketagQueueFormSteps.addFoundImage
      }

      return this.formStep
    },
    // RESET_FORM_STEP() {
    //   this.formStep =
    //     this.queuedTags?.length > 0 ? BiketagFormSteps.viewRound : BiketagFormSteps.addFoundImage
    //   debug('state::queue', BiketagFormSteps[this.formStep])
    // },
    RESET_FORM_STEP_TO_FOUND() {
      console.log('RESET_FORM_STEP_TO_FOUND')
      this.formStep = BiketagQueueFormSteps.addFoundImage
      debug(`${BikeTagDefaults.store}::queue-state`, BiketagQueueFormSteps[this.formStep])

      return this.formStep
    },
    RESET_FORM_STEP_TO_MYSTERY() {
      this.formStep = BiketagQueueFormSteps.addMysteryImage
      debug(`${BikeTagDefaults.store}::queue-state`, BiketagQueueFormSteps[this.formStep])

      return this.formStep
    },
    SET_REGION_POLYGON(regionPolygon: any) {
      this.regionPolygon = setRegionPolygonInCookie(regionPolygon, `${gameName}::regionPolygon`)

      return this.regionPolygon
    },
  },

  getters: {
    getAmbassadorId(state) {
      if (state.profile?.isBikeTagAmbassador) {
        return state.profile?.sub
      }
      return null
    },
    getImageSized: (state) => {
      return (url: string, s: Parameters<typeof getImageSized>[1] = 'm') => getImageSized(url, s)
    },
    getQueuedTagState: (state) => {
      return getQueuedTagState(state.playerTag)
    },
    getGame(state) {
      return state.game
    },
    getAllGames(state) {
      return state.allGames
    },
    getGameSlug(state) {
      return state.game?.slug
    },
    getPlayerId(state) {
      return state.profile?.sub
    },
    getPlayerName(state) {
      return state.profile?.user_metadata?.name
    },
    getGameBoundary(state) {
      return state.game?.boundary
    },
    getGameSettings(state) {
      return state.game?.settings
    },
    getGameAchievements(state) {
      return state.achievements
    },
    getEasterEgg(state) {
      if (state.game?.settings) {
        const jingle = state.game?.settings['easter::jingle']
        if (jingle) {
          return `https://biketag.org/${jingle}`
        }
      }

      return `https://biketag.org/${BikeTagDefaults.jingle}`
    },
    getGameTitle(state) {
      const gamePrefix = state.gameName?.length ? `${state.gameName?.toUpperCase()}.` : ''
      const gamePostfix = state.gameName?.length ? '' : '.ORG'
      return `${gamePrefix}BIKETAG${gamePostfix}`
    },
    getDefaultLogo() {
      return BikeTagDefaults.logo
    },
    getGameName(state) {
      return state.gameName
    },
    getGameNameProper(state) {
      return state.gameNameProper
    },
    getGameNameUrl(state) {
      return `https://${state.gameName}.biketag.org`
    },
    getLogoUrl(state) {
      return (size = '', logo?: string, squared = false) => {
        logo = logo ? logo : state.game?.logo?.length ? state.game?.logo : undefined

        if (!logo) {
          return BikeTagDefaults.logo
        }

        return logo.indexOf('imgur.com') !== -1
          ? logo
          : getSanityImageUrl(logo, size, BikeTagDefaults.sanityBaseCDNUrl, squared)
      }
    },
    getCurrentHint(state) {
      return state.currentBikeTag?.hint
    },
    getCurrentBikeTag(state) {
      return state.currentBikeTag
    },
    getPreviousBikeTag(state) {
      return state.tags.find((t) => t.tagnumber === state.currentBikeTag.tagnumber - 1)
    },
    getTags(state) {
      return state.tags
    },
    getQueuedTags(state) {
      return state.tagsInRound
    },
    getPlayers(state) {
      return state.players
    },
    getLeaderboard(state) {
      return state.leaderboard
    },
    getFormStep(state) {
      return BiketagQueueFormSteps[state.formStep]
    },
    getRejectedImages(state) {
      return state.rejectedImages ?? []
    },
    getPlayerRejectedUpload(state) {
      return state.playerRejectedUpload
    },
    isScreeningEnabledForGame(state) {
      return isScreeningEnabled(state.game?.settings)
    },
    getPlayerTag(state) {
      return state.playerTag
    },
    getMostRecentlyViewedTagnumber(state) {
      return getMostRecentlyViewedBikeTagTagnumber(state.currentBikeTag?.tagnumber)
    },
    getProfile(state) {
      return state.profile
    },
    getGameNotices() {
      return {
        imgurDelay: BikeTagEnv.IMGUR_DELAY,
      }
    },
    isBikeTagAmbassador(state) {
      return !!state.profile?.isBikeTagAmbassador || isGlobalAdminEmail(state.profile?.email)
    },
    isBikeTagAdmin(state) {
      return !!state.profile?.isBikeTagAdmin || isGlobalAdminEmail(state.profile?.email)
    },
    canLaunchGame(state) {
      return (
        state.currentBikeTag === null ||
        (!!state.currentBikeTag &&
          'tagnumber' in state.currentBikeTag &&
          !state.currentBikeTag.tagnumber)
      )
    },
  },
})

/// TODO: check to see if we can automatically call initBikeTagStore
export interface BikeTagStore extends ReturnType<typeof useBikeTagStore> {}
