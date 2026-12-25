import { createApp } from 'vue'
import { createPinia } from 'pinia'
import { VueQueryPlugin } from '@tanstack/vue-query'
import { registerSW } from 'virtual:pwa-register'
import router from './router'
import { bindQueryClient, createAppQueryClient } from './services/query_client'
import './assets/main.css'
import App from './App.vue'

// Offline shell (sync D2): autoUpdate swaps the worker on the next load.
registerSW({ immediate: true })

// One QueryClient, created here so that code outside components (the sync
// engine) refetches through the same instance the plugin installs.
const queryClient = createAppQueryClient()
bindQueryClient(queryClient)

// Instantiate the app with its plugins: Pinia (session), router (screens),
// TanStack Query (server state). The auth store binds itself to the api
// client on first use — see stores/auth.ts.
createApp(App).use(createPinia()).use(VueQueryPlugin, { queryClient }).use(router).mount('#app')
