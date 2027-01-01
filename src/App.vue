<template>
  <Head>
    <title>{{ title }}</title>
    <meta name="description" :content="description" />

    <!-- Social -->
    <meta property="og:site_name" :content="siteName" />
    <meta property="og:title" :content="title" />
    <meta property="og:description" :content="description" />
    <meta property="og:image" :content="logo" />
  </Head>
  <div :class="isWhiteBackground">
    <div :class="`${isNotLanding ? 'spacer-top' : 'spacer-less'} ${isWhiteBackground}`"></div>
    <bike-tag-menu v-if="isNotLanding" variant="top" />
    <confetti-explosion v-if="showConfetti" />
    <service-worker />
    <router-view />
    <!-- <template v-if="!isNotLanding">
      <bike-tag-menu variant="bottom" />
      <div class="spacer-bottom"></div>
    </template> -->
  </div>
</template>

<script setup name="App">
import { useBikeTagStore } from '@/store/index'
import { useAuth0 } from '@auth0/auth0-vue'
import { computed, inject, nextTick, onMounted, ref, watch } from 'vue'
import ConfettiExplosion from 'vue-confetti-explosion'
import { useRouter } from 'vue-router'
import { configurePlayerAuthorization } from './common/player-client'
import { debug, getApiUrl, isAuthenticationEnabled } from './common'

// componets
import BikeTagMenu from '@/components/BikeTagMenu.vue'
import ServiceWorker from '@/components/ServiceWorker.vue'
import { Head } from '@vueuse/head'
import { useI18n } from 'vue-i18n'

// data
const gameIsSet = ref(false)
const showConfetti = ref(false)
const store = useBikeTagStore()
const router = useRouter()
const { t } = useI18n()
const toast = inject('toast')
const auth0 = isAuthenticationEnabled() ? useAuth0() : undefined

if (auth0) {
  configurePlayerAuthorization(
    new URL(getApiUrl('authorize'), window.location.origin).href,
    async (player) => {
      if (auth0.isAuthenticated.value && auth0.user.value?.sub === player) {
        return auth0.getAccessTokenSilently()
      }
    },
  )
}

// computed
const isLogout = computed(() => router.currentRoute.value.name === 'Logout')
const isNotLanding = computed(() => gameIsSet.value && router.currentRoute.value.name !== 'Landing')
const isWhiteBackground = computed(() =>
  ['About', 'API', 'Privacy', 'Terms', 'Code of Conduct'].includes(router.currentRoute.value.name)
    ? 'white-bck'
    : '',
)
const logo = computed(() => store.getLogoUrl('m'))
const siteName = computed(
  () => `BikeTag ${store.getGameNameProper?.length ? store.getGameNameProper : 'Game'}`,
)
const title = computed(function () {
  if (router.currentRoute.value.name === 'API') return 'BikeTag API'
  return `${isNotLanding.value ? store.getGameNameProper : t('app.gameof')} BikeTag!`
})
const description = computed(() =>
  router.currentRoute.value.name === 'API'
    ? 'Explore the BikeTag API with endpoint examples and expandable JSON responses.'
    : `The BikeTag game in ${store.getGame?.region?.description}`,
)

onMounted(async () => {
  await nextTick()
  await router.isReady()

  if (isLogout.value) {
    if (auth0?.isAuthenticated.value) {
      await store.setProfile()
      const returnTo = `${window.location.origin}/logout`
      await auth0.logout({ returnTo })
    }
    router.push('/')
  }

  if (auth0) {
    const checkAuth = async () => {
      if (!auth0.isLoading.value && auth0.isAuthenticated.value) {
        if (auth0.idTokenClaims.value) {
          const token = auth0.idTokenClaims.value.__raw
          if (
            store.getProfile?.sub !== auth0.user?.value?.sub ||
            !store.getProfile?.user_metadata?.name?.length
          ) {
            await store.setProfile(auth0.user.value, token)
          } else {
            await store.setProfile(undefined, token)
          }
        }
      }
    }

    watch(
      [() => auth0.isLoading.value, () => auth0.isAuthenticated.value],
      async ([loading, isAuth]) => {
        if (!loading && isAuth) {
          await checkAuth()
        } else if (!loading && store.getProfile?.sub?.includes('|')) {
          await store.setProfile()
        }
      },
      { immediate: true },
    )

    watch(
      () => auth0.idTokenClaims.value,
      async () => {
        if (!auth0.isLoading.value && auth0.isAuthenticated.value) {
          await checkAuth()
        }
      },
    )
  }
})

// methods
function checkForNewBikeTagPost() {
  if (
    store.getCurrentBikeTag?.tagnumber > store.getMostRecentlyViewedTagnumber &&
    store.getMostRecentlyViewedTagnumber !== 0
  ) {
    let showNewRoundNotification = true
    debug('play::new-biketag-posted', store.getCurrentBikeTag.tagnumber, 'info')
    if (store.getCurrentBikeTag?.playerId?.length && store.getProfile?.sub?.length) {
      const playerIdMatches = store.getCurrentBikeTag.playerId === store.getProfile.sub
      const playerName = store.getProfile.user_metadata?.name
      const playerNameMatches = store.getCurrentBikeTag.mysteryPlayer === playerName
      const visitingPlayerWonMostRecent =
        playerIdMatches && ((!!playerName && playerNameMatches) || !playerName)

      if (visitingPlayerWonMostRecent) {
        toast.success(
          `YOU WON Round #${store.getCurrentBikeTag.tagnumber} of BikeTag ${store.getGameNameProper}!!`,
          { type: 'default', position: 'top' },
        )
        showConfetti.value = true
        setTimeout(() => {
          showConfetti.value = false
        }, 3000)
        showNewRoundNotification = false
      }
    }
    if (showNewRoundNotification) {
      toast.open({
        message: `Round #${store.getCurrentBikeTag.tagnumber} of BikeTag ${store.getGameNameProper} has been posted!`,
        type: 'default',
        position: 'top',
      })
    }
  }
}

// created
async function created() {
  /// Set it first thing
  await router.isReady()
  const _gameIsSet = store.gameName?.length !== 0
  const routeIsRoot = router.currentRoute.value.path === '/'
  const routeIsLanding = router.currentRoute.value.name === 'Landing'

  if (_gameIsSet && (!routeIsLanding || routeIsRoot)) {
    const game = await store.setGame().catch((err) => {
      debug('view::data-init', err, 'error')
      // router.push('/landing')
    })
    gameIsSet.value = true
    const routeIsHome = routeIsRoot ? true : router.currentRoute.value?.name === 'Home'

    if (game && routeIsHome) {
      const tagnumber =
        router.currentRoute.value.path.length > 1
          ? parseInt(router.currentRoute.value.path.split('/')[1])
          : undefined
      const params = { tagnumber: Number.isNaN(tagnumber) ? undefined : tagnumber }
      await router.push({ name: 'Home', params })
    }
    await store.FetchAllData({ currentBikeTagSync: true })

    checkForNewBikeTagPost()
  } else if (!_gameIsSet) {
    await store.fetchAllGames()
  }
  debug(`view::init`, 'app created', 'info')
}

created()
</script>

<style lang="scss">
@import './assets/styles/settings';

.white-bck {
  background: white !important;
}

#app {
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
  text-align: center;
  overflow: hidden;
  font-family: $default-font-family;
  font-size: $default-font-size;
}

.spacer-bottom {
  margin-bottom: 50px;
}

.spacer-less {
  height: 0;
}

.spacer-top {
  height: 85px;

  @media (width >=990px) {
    height: 105px;
  }

  @media (min-width: $breakpoint-desktop) {
    height: 130px;
  }
}
</style>
