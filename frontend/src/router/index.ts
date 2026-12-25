import { createRouter, createWebHistory } from 'vue-router'
import { useAuthStore } from '../stores/auth'

const router = createRouter({
  history: createWebHistory(),
  // A new screen opens from its top: without this, Vue Router leaves the
  // scroll alone and one screen's position carries into the next (the
  // editor is used scrolled to its save button, and the routine it opens
  // must show its title and its sync mark). Back and forward restore.
  scrollBehavior(_to, _from, savedPosition) {
    return savedPosition ?? { top: 0 }
  },
  routes: [
    {
      path: '/',
      redirect: '/home',
    },
    {
      path: '/login',
      name: 'login',
      component: () => import('../views/LoginView.vue'),
      meta: { guestOnly: true },
    },
    {
      path: '/register',
      name: 'register',
      component: () => import('../views/RegisterView.vue'),
      meta: { guestOnly: true },
    },
    {
      path: '/home',
      name: 'home',
      component: () => import('../views/HomeView.vue'),
      meta: { requiresAuth: true },
    },
    {
      path: '/exercises',
      name: 'catalog',
      component: () => import('../views/CatalogView.vue'),
      meta: { requiresAuth: true },
    },
    {
      path: '/exercises/:id',
      name: 'exercise-detail',
      component: () => import('../views/ExerciseDetailView.vue'),
      meta: { requiresAuth: true },
    },
    {
      path: '/routines',
      name: 'routines',
      component: () => import('../views/RoutinesView.vue'),
      meta: { requiresAuth: true },
    },
    {
      path: '/routines/new',
      name: 'routine-new',
      component: () => import('../views/RoutineEditorView.vue'),
      meta: { requiresAuth: true },
    },
    {
      path: '/routines/:id',
      name: 'routine-detail',
      component: () => import('../views/RoutineDetailView.vue'),
      meta: { requiresAuth: true },
    },
    {
      path: '/routines/:id/edit',
      name: 'routine-edit',
      component: () => import('../views/RoutineEditorView.vue'),
      meta: { requiresAuth: true },
    },
    {
      path: '/:pathMatch(.*)*',
      redirect: '/home',
    },
  ],
})

// Route guard: protected pages need a session; auth pages are guest-only.
router.beforeEach((to) => {
  const auth = useAuthStore()
  if (to.meta.requiresAuth && !auth.isAuthenticated) return '/login'
  if (to.meta.guestOnly && auth.isAuthenticated) return '/home'
})

export default router
