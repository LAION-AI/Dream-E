/**
 * =============================================================================
 * APP COMPONENT - ROOT APPLICATION COMPONENT
 * =============================================================================
 *
 * This is the root component of Dream-E. It sets up:
 * 1. React Router for navigation between pages
 * 2. Global providers (context providers for state)
 * 3. The main layout structure
 * 4. Authentication routing (login, register, password reset, etc.)
 *
 * COMPONENT HIERARCHY:
 * App
 * ├── BrowserRouter (handles URL-based navigation)
 * │   ├── Routes (defines which component shows for which URL)
 * │   │   ├── PUBLIC ROUTES (no auth required):
 * │   │   │   ├── "/login" -> LoginPage
 * │   │   │   ├── "/register" -> RegisterPage
 * │   │   │   ├── "/confirm-email" -> ConfirmEmailPage
 * │   │   │   ├── "/forgot-password" -> ForgotPasswordPage
 * │   │   │   └── "/reset-password" -> ResetPasswordPage
 * │   │   ├── PROTECTED ROUTES (wrapped with AuthGuard):
 * │   │   │   ├── "/" -> StartMenu (mode selection)
 * │   │   │   ├── "/game" -> Dashboard (Game Mode projects)
 * │   │   │   ├── "/cowrite" -> Dashboard (Co-Writing Mode projects)
 * │   │   │   ├── "/edit/:id" -> Editor (node canvas)
 * │   │   │   ├── "/play/:id" -> Player (game runtime)
 * │   │   │   ├── "/cowrite/edit/:id" -> Editor (co-writing canvas)
 * │   │   │   └── "/cowrite/play/:id" -> Player (co-writing playback)
 *
 * =============================================================================
 */

import { BrowserRouter, Routes, Route, Navigate, useLocation, useNavigate } from 'react-router-dom';
import React, { Suspense, lazy, useEffect, useRef } from 'react';
import { useAuthStore } from '@stores/useAuthStore';
import { isNativeApp, saveLastRoute, getLastRoute } from '@services/nativeBridge';

// Register the bunny scene injector on window (dev utility)
import '@/utils/injectBunnyScene';

// Components are loaded lazily to improve initial load time
// This means they're only downloaded when needed

/**
 * LAZY LOADING EXPLANATION
 * Instead of loading all pages at once, we load them on-demand.
 *
 * Without lazy loading:
 *   - User opens app
 *   - Browser downloads Dashboard + Editor + Player code
 *   - Slow initial load
 *
 * With lazy loading:
 *   - User opens app
 *   - Browser downloads only Dashboard code
 *   - Fast initial load
 *   - Editor code downloads when user clicks "Edit"
 */
const StartMenu = lazy(() => import('@components/startmenu/StartMenu'));
const Dashboard = lazy(() => import('@components/dashboard/Dashboard'));
const Editor = lazy(() => import('@components/editor/Editor'));
const Player = lazy(() => import('@components/player/AdventureEngine'));
const PhotoStoryPlayer = lazy(() => import('@components/player/PhotoStoryPlayer'));

// Auth pages -- lazy-loaded since they're only needed before login
const LoginPage = lazy(() => import('@components/auth/LoginPage'));
const RegisterPage = lazy(() => import('@components/auth/RegisterPage'));
const ConfirmEmailPage = lazy(() => import('@components/auth/ConfirmEmailPage'));
const ForgotPasswordPage = lazy(() => import('@components/auth/ForgotPasswordPage'));
const ResetPasswordPage = lazy(() => import('@components/auth/ResetPasswordPage'));

// Admin pages -- lazy-loaded since they're only needed by admin users.
// Each admin page is a separate chunk so non-admin users never download this code.
const AdminLayout = lazy(() => import('@components/admin/AdminLayout'));
const AdminDashboard = lazy(() => import('@components/admin/AdminDashboard'));
const AdminUsers = lazy(() => import('@components/admin/AdminUsers'));
const AdminConfig = lazy(() => import('@components/admin/AdminConfig'));
const AdminUsage = lazy(() => import('@components/admin/AdminUsage'));

// AuthGuard is NOT lazy-loaded because it's used on every protected route
// and needs to be available immediately to prevent route flicker.
import AuthGuard from '@components/auth/AuthGuard';

/**
 * LOADING FALLBACK COMPONENT
 * Shown while lazy-loaded components are being downloaded.
 *
 * This provides visual feedback so users know the app is working,
 * not frozen.
 */
function LoadingFallback() {
  return (
    <div className="flex items-center justify-center min-h-screen bg-editor-bg">
      {/* Animated loading spinner */}
      <div className="flex flex-col items-center gap-4">
        {/* Spinner animation using Tailwind */}
        <div className="w-12 h-12 border-4 border-editor-border border-t-editor-accent rounded-full animate-spin" />
        {/* Loading text */}
        <p className="text-editor-muted text-sm">Loading...</p>
      </div>
    </div>
  );
}

/**
 * ERROR BOUNDARY FALLBACK
 * Shown when a route fails to load.
 *
 * WHY MIGHT A ROUTE FAIL?
 * - Network error while downloading the chunk
 * - JavaScript error in the component
 * - Browser incompatibility
 */
function ErrorFallback() {
  return (
    <div className="flex items-center justify-center min-h-screen bg-editor-bg">
      <div className="text-center p-8">
        <h1 className="text-2xl font-bold text-error mb-4">
          Something went wrong
        </h1>
        <p className="text-editor-muted mb-6">
          Failed to load this page. Please try again.
        </p>
        <button
          onClick={() => window.location.reload()}
          className="btn-primary"
        >
          Reload Page
        </button>
      </div>
    </div>
  );
}

/**
 * NOT FOUND PAGE
 * Shown when the URL doesn't match any defined route.
 */
function NotFound() {
  return (
    <div className="flex items-center justify-center min-h-screen bg-editor-bg">
      <div className="text-center p-8">
        <h1 className="text-6xl font-bold text-editor-accent mb-4">404</h1>
        <h2 className="text-2xl font-semibold text-editor-text mb-4">
          Page Not Found
        </h2>
        <p className="text-editor-muted mb-6">
          The page you're looking for doesn't exist.
        </p>
        <a href="/" className="btn-primary inline-block">
          Go to Dashboard
        </a>
      </div>
    </div>
  );
}

/**
 * MAIN APP COMPONENT
 * Sets up routing and wraps the application with necessary providers.
 *
 * ROUTE ORGANIZATION:
 * Routes are split into two groups:
 * 1. PUBLIC routes: Auth pages accessible without login (login, register, etc.)
 * 2. PROTECTED routes: App pages that require authentication (wrapped in AuthGuard)
 *
 * AuthGuard checks the auth store and redirects to /login if the user
 * is not authenticated. It also shows a loading spinner during token refresh
 * to prevent a flash of the login page on page reload.
 */
class AppErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { hasError: boolean; message: string }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: '' };
  }
  static getDerivedStateFromError(error: Error) {
    return { hasError: true, message: error?.message || 'Unexpected UI error' };
  }
  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('[AppErrorBoundary] Caught error:', error, info);
  }
  render() {
    if (this.state.hasError) {
      return (
        <div className="h-screen w-screen bg-editor-bg text-editor-text flex items-center justify-center p-6">
          <div className="max-w-md w-full rounded-2xl bg-editor-surface border border-red-500/40 p-6 space-y-4">
            <h2 className="text-lg font-bold text-white">Something went wrong rendering this view</h2>
            <p className="text-xs font-mono text-red-300 bg-black/40 p-3 rounded-lg break-words">
              {this.state.message}
            </p>
            <div className="flex gap-2">
              <button
                onClick={() => { this.setState({ hasError: false, message: '' }); window.location.href = '/'; }}
                className="px-4 py-2 rounded-lg bg-purple-600 hover:bg-purple-500 text-white text-sm font-medium"
              >
                Back to Start Menu
              </button>
              <button
                onClick={() => window.location.reload()}
                className="px-4 py-2 rounded-lg bg-white/10 hover:bg-white/15 text-gray-200 text-sm"
              >
                Reload
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

/**
 * STATEFUL ROUTE PERSISTENCE & RESUME
 * Persists the user's current route on every navigation, and on cold app launch
 * automatically restores the exact last screen (e.g. active Frank scene) so
 * closing & reopening the Android APK returns straight to where you left off.
 */
function RoutePersistence() {
  const location = useLocation();
  const navigate = useNavigate();
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const isLoading = useAuthStore((s) => s.isLoading);
  const didResumeRef = useRef(false);

  // Resume exact last route once on cold startup when authenticated at "/"
  useEffect(() => {
    if (didResumeRef.current || isLoading || !isAuthenticated) return;
    didResumeRef.current = true;
    const isInitialHome = location.pathname === '/' || location.pathname === '/index.html';
    if (isInitialHome) {
      const saved = getLastRoute();
      if (saved && saved !== '/' && !saved.startsWith('/login')) {
        navigate(saved, { replace: true });
      }
    }
  }, [isAuthenticated, isLoading, location.pathname, navigate]);

  // Persist current screen whenever user navigates while logged in
  useEffect(() => {
    if (!isAuthenticated) return;
    const full = `${location.pathname}${location.search}`;
    if (
      location.pathname === '/index.html' ||
      location.pathname.startsWith('/login') ||
      location.pathname.startsWith('/register')
    ) {
      return;
    }
    // Wait until initial resume check has run so "/" doesn't overwrite a saved play route
    if (!didResumeRef.current && isNativeApp()) return;
    // CRITICAL: Never persist stale `?startNode=...&mode=...` on `/play/:id` routes!
    // Otherwise playing 5 new scenes after branching from an earlier node and reopening
    // the app would jump backwards to that old `startNode` instead of the latest scene!
    let normalized = full;
    if (location.pathname.startsWith('/play/') && location.search.includes('startNode=')) {
      normalized = `${location.pathname}?openWorld=1`;
    }
    saveLastRoute(normalized);
  }, [isAuthenticated, location.pathname, location.search]);

  return null;
}

function App() {
  return (
    <AppErrorBoundary>
    <BrowserRouter>
      <RoutePersistence />
      {/**
       * SUSPENSE
       * Handles the loading state for lazy-loaded components.
       *
       * When a lazy component is loading:
       * 1. React "suspends" rendering
       * 2. Shows the fallback component
       * 3. When loaded, swaps in the real component
       */}
      <Suspense fallback={<LoadingFallback />}>
        {/**
         * ROUTES
         * Defines the URL-to-component mapping.
         *
         * The Routes component:
         * - Looks at the current URL
         * - Finds the matching Route
         * - Renders that Route's element
         */}
        <Routes>
          {/* ============================================================
              PUBLIC ROUTES - Authentication Pages
              These routes are accessible without being logged in.
              ============================================================ */}

          {/**
           * LOGIN PAGE
           * URL: /login
           * Sign-in form with email/password and Google OAuth.
           */}
          <Route path="/login" element={<LoginPage />} />

          {/**
           * REGISTER PAGE
           * URL: /register
           * Account creation form with validation.
           */}
          <Route path="/register" element={<RegisterPage />} />

          {/**
           * CONFIRM EMAIL PAGE
           * URL: /confirm-email?token=xxx
           * Validates the email confirmation token from the registration email.
           */}
          <Route path="/confirm-email" element={<ConfirmEmailPage />} />

          {/**
           * FORGOT PASSWORD PAGE
           * URL: /forgot-password
           * Requests a password reset email.
           */}
          <Route path="/forgot-password" element={<ForgotPasswordPage />} />

          {/**
           * RESET PASSWORD PAGE
           * URL: /reset-password?token=xxx
           * Sets a new password using the reset token from email.
           */}
          <Route path="/reset-password" element={<ResetPasswordPage />} />

          {/* ============================================================
              PROTECTED ROUTES - Require Authentication
              All routes below are wrapped with AuthGuard, which checks
              for a valid session and redirects to /login if needed.
              ============================================================ */}

          {/**
           * START MENU ROUTE (Landing Page)
           * URL: /
           * Shows the mode selection screen (Game Mode vs Co-Writing Mode).
           */}
          <Route path="/" element={<AuthGuard><StartMenu /></AuthGuard>} />

          {/**
           * GAME MODE DASHBOARD
           * URL: /game
           * Shows the project manager filtered to Game Mode projects.
           */}
          <Route path="/game" element={<AuthGuard><Dashboard mode="game" /></AuthGuard>} />

          {/**
           * CO-WRITING MODE DASHBOARD
           * URL: /cowrite
           * Shows the project manager filtered to Co-Writing Mode projects.
           */}
          <Route path="/cowrite" element={<AuthGuard><Dashboard mode="cowrite" /></AuthGuard>} />

          {/**
           * LEGACY REDIRECT: /dashboard -> /game
           * Maintains backwards compatibility for bookmarks or hardcoded links.
           */}
          <Route path="/dashboard" element={<Navigate to="/game" replace />} />

          {/**
           * GAME MODE EDITOR ROUTE
           * URL: /edit/:projectId
           * The :projectId is a dynamic parameter.
           *
           * Examples:
           * - /edit/project-abc-123 -> Opens project "project-abc-123"
           * - /edit/my-cool-game -> Opens project "my-cool-game"
           *
           * The Editor component can access this ID using useParams()
           */}
          <Route path="/edit/:projectId" element={<AuthGuard><Editor /></AuthGuard>} />

          {/**
           * GAME MODE PLAYER ROUTE
           * URL: /play/:projectId
           * Runs the game for the specified project.
           */}
          <Route path="/play/:projectId" element={<AuthGuard><Player /></AuthGuard>} />

          {/**
           * CO-WRITING MODE EDITOR ROUTE
           * URL: /cowrite/edit/:projectId
           * Same Editor component, but the /cowrite prefix tells navigation
           * to return to the Co-Writing dashboard instead of Game dashboard.
           */}
          <Route path="/cowrite/edit/:projectId" element={<AuthGuard><Editor /></AuthGuard>} />

          {/**
           * CO-WRITING MODE PLAYER ROUTE
           * URL: /cowrite/play/:projectId
           * Same Player component, with /cowrite prefix for correct back-nav.
           */}
          <Route path="/cowrite/play/:projectId" element={<AuthGuard><Player /></AuthGuard>} />

          {/**
           * CO-WRITING MODE PHOTO STORY ROUTE
           * URL: /cowrite/story/:projectId
           * Slideshow-style walkthrough of co-write canvas nodes (root -> plots -> acts -> scenes).
           * Supports ?startNode=nodeId to begin from a specific node.
           */}
          <Route path="/cowrite/story/:projectId" element={<AuthGuard><PhotoStoryPlayer /></AuthGuard>} />

          {/* ============================================================
              ADMIN ROUTES - Admin Panel
              These routes use AdminLayout which includes its own admin
              guard (checks is_admin via /api/v2/auth/me). They are also
              wrapped in AuthGuard for authentication. The AdminLayout
              provides sidebar navigation and renders child routes via
              <Outlet />.
              ============================================================ */}
          <Route path="/admin" element={<AuthGuard><AdminLayout /></AuthGuard>}>
            {/**
             * ADMIN DASHBOARD (index route)
             * URL: /admin
             * System overview with stats and today's usage summary.
             */}
            <Route index element={<AdminDashboard />} />

            {/**
             * ADMIN USERS
             * URL: /admin/users
             * User management with inline-editable limits and toggles.
             */}
            <Route path="users" element={<AdminUsers />} />

            {/**
             * ADMIN AI CONFIG
             * URL: /admin/config
             * Server-side AI provider configuration (image, LLM, TTS).
             */}
            <Route path="config" element={<AdminConfig />} />

            {/**
             * ADMIN USAGE
             * URL: /admin/usage
             * Usage analytics with date range and API type filters.
             */}
            <Route path="usage" element={<AdminUsage />} />
          </Route>

          {/**
           * CATCH-ALL ROUTE (404)
           * URL: anything that doesn't match above
           * Shows the "Not Found" page.
           *
           * The * path matches anything, so it must be last!
           */}
          <Route path="*" element={<NotFound />} />
        </Routes>
      </Suspense>
    </BrowserRouter>
    </AppErrorBoundary>
  );
}

// Export the App component as the default export
// This is imported by main.tsx to render the application
export default App;
