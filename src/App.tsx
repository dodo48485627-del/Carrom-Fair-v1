import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getRedirectResult,
  onAuthStateChanged,
  signInWithPopup,
  signInWithRedirect,
  signOut,
  type User,
  type UserCredential,
} from 'firebase/auth';
import { ErrorBoundary } from './components/ErrorBoundary';
import { OfflineIndicator } from './components/OfflineIndicator';
import { PWAInstallButton } from './components/PWAInstallButton';
import { PWAUpdateBanner } from './components/PWAUpdateBanner';
import { auth, googleProvider } from './firebase';
import { usePWAInstall } from './hooks/usePWAInstall';
import { usePWAUpdate } from './hooks/usePWAUpdate';
import {
  fetchLeaderboard,
  loadCloudUserSave,
  mergeCloudAndLocal,
  saveCloudState,
  syncOfflineRewards,
  type CloudGameState,
  type OfflineRewardInput,
} from './services/cloudSync';

const REDIRECT_PENDING_KEY = 'cf_google_redirect_pending_v1';
const REDIRECT_STATE_KEY = 'cf_google_redirect_state_v1';
const REDIRECT_TTL_MS = 10 * 60 * 1000;

type RedirectOutcome = { cred: UserCredential | null; error: unknown | null };
let redirectOutcomePromise: Promise<RedirectOutcome> | null = null;

function getRedirectOutcomeOnce(): Promise<RedirectOutcome> {
  if (!redirectOutcomePromise) {
    redirectOutcomePromise = getRedirectResult(auth)
      .then((cred) => ({ cred, error: null }))
      .catch((error) => ({ cred: null, error }));
  }
  return redirectOutcomePromise;
}

function extractAuthErrorCode(error: unknown): string {
  if (error && typeof error === 'object') {
    const rawCode = (error as { code?: unknown }).code;
    if (typeof rawCode === 'string' && rawCode) return rawCode;
  }
  const msg = error instanceof Error ? error.message : String(error || '');
  const m = msg.match(/\b(auth\/[a-z0-9-]+)\b/i);
  if (m) return m[1].toLowerCase();
  if (/disallowed_useragent/i.test(msg)) return 'auth/disallowed-useragent';
  return 'auth/unknown';
}

function isCancelledAuthCode(code: string): boolean {
  return (
    code === 'auth/popup-closed-by-user' ||
    code === 'auth/cancelled-popup-request' ||
    code === 'auth/user-cancelled'
  );
}

function isLikelyMobileOrWebView(): boolean {
  if (typeof navigator === 'undefined') return false;
  const ua = navigator.userAgent || '';
  const isStandalone =
    (typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(display-mode: standalone)').matches) ||
    Boolean((navigator as { standalone?: boolean }).standalone);
  return isStandalone || /\bwv\b|Android|iPhone|iPad|iPod|Mobile/i.test(ua);
}

function shouldFallbackToRedirect(code: string, message: string, elapsedMs: number): boolean {
  if (
    code === 'auth/popup-blocked' ||
    code === 'auth/operation-not-supported-in-this-environment'
  ) {
    return true;
  }
  if (code === 'auth/internal-error' && /popup|window|opener|blocked/i.test(message)) {
    return true;
  }
  // In some Android WebViews / standalone PWAs, window.open immediately closes the popup before Google UI even loads
  if (code === 'auth/popup-closed-by-user' && elapsedMs < 900 && isLikelyMobileOrWebView()) {
    return true;
  }
  return false;
}

function readPendingRedirectTimestamp(): number {
  try {
    const raw = sessionStorage.getItem(REDIRECT_PENDING_KEY);
    if (!raw) return 0;
    const parsed = JSON.parse(raw) as { ts?: unknown };
    const ts = Number(parsed?.ts) || 0;
    if (!ts || Date.now() - ts > REDIRECT_TTL_MS) {
      sessionStorage.removeItem(REDIRECT_PENDING_KEY);
      sessionStorage.removeItem(REDIRECT_STATE_KEY);
      return 0;
    }
    return ts;
  } catch {
    return 0;
  }
}

function clearPendingRedirectStorage(): void {
  try {
    sessionStorage.removeItem(REDIRECT_PENDING_KEY);
    sessionStorage.removeItem(REDIRECT_STATE_KEY);
  } catch {
    // Ignore storage errors
  }
}

function savePendingRedirectStorage(
  localState: Record<string, unknown>,
  pendingRewards: OfflineRewardInput[]
): void {
  try {
    sessionStorage.setItem(REDIRECT_PENDING_KEY, JSON.stringify({ ts: Date.now() }));
    sessionStorage.setItem(
      REDIRECT_STATE_KEY,
      JSON.stringify({ localState, pendingRewards })
    );
  } catch {
    // Ignore storage quota errors
  }
}

function readPendingRedirectState(): {
  localState?: Record<string, unknown>;
  pendingRewards?: OfflineRewardInput[];
} | null {
  try {
    const raw = sessionStorage.getItem(REDIRECT_STATE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      localState?: Record<string, unknown>;
      pendingRewards?: OfflineRewardInput[];
    };
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

type InboundMessage =
  | { type: 'cf:ready'; state?: Record<string, unknown>; lang?: string; pendingRewards?: OfflineRewardInput[] }
  | {
      type: 'cf:auth_google';
      mode?: 'popup' | 'redirect';
      localState?: Record<string, unknown>;
      pendingRewards?: OfflineRewardInput[];
    }
  | { type: 'cf:auth_cancel' }
  | { type: 'cf:auth_logout' }
  | { type: 'cf:sync_state'; state: Record<string, unknown>; immediate?: boolean; hasPendingRewards?: boolean }
  | { type: 'cf:offline_rewards_flush'; rewards: OfflineRewardInput[]; localState?: Record<string, unknown> }
  | { type: 'cf:leaderboard_fetch' }
  | { type: 'cf:pwa_install' }
  | { type: 'cf:pwa_check_update' }
  | { type: 'cf:pwa_apply_update' }
  | { type: 'cf:lang_change'; lang?: string }
  | { type: 'cf:match_state'; inMatch?: boolean }
  | { type: 'cf:refresh_google_photo' };

function CarromShell() {
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const syncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingStateRef = useRef<Record<string, unknown> | null>(null);
  const currentUserRef = useRef<User | null>(null);
  const latestLocalStateRef = useRef<Record<string, unknown>>({});
  const pendingRewardsCacheRef = useRef<OfflineRewardInput[]>([]);
  const rewardsFlushInFlightRef = useRef<Promise<CloudGameState | null> | null>(null);
  const iframeReadyRef = useRef(false);
  const googlePopupInFlightRef = useRef(false);
  const redirectInFlightRef = useRef(readPendingRedirectTimestamp() > 0);
  const pendingAuthResultRef = useRef<Record<string, unknown> | null>(null);
  const sessionPhotoBustRef = useRef<number>(Date.now());
  const photoReloadInFlightRef = useRef<Promise<void> | null>(null);

  const [lang, setLang] = useState('bn');
  const [inMatch, setInMatch] = useState(false);
  const [showIOSGuideExternal, setShowIOSGuideExternal] = useState(false);

  const { isInstallable, isInstalled, isIOS, install } = usePWAInstall();
  const { updateAvailable, hasPendingUpdate, isUpdating, checkForUpdates, applyUpdate } =
    usePWAUpdate();

  const postToGame = useCallback((message: Record<string, unknown>) => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage(message, window.location.origin);
  }, []);

  const pwaActionsRef = useRef({
    install,
    checkForUpdates,
    applyUpdate,
    isInstallable,
    isInstalled,
    isIOS,
    hasPendingUpdate,
  });
  pwaActionsRef.current = {
    install,
    checkForUpdates,
    applyUpdate,
    isInstallable,
    isInstalled,
    isIOS,
    hasPendingUpdate,
  };

  useEffect(() => {
    if (!iframeReadyRef.current) return;
    postToGame({
      type: 'cf:pwa_state',
      canInstall: isInstallable,
      isInstalled,
      isIOS,
      hasUpdate: hasPendingUpdate,
    });
  }, [isInstallable, isInstalled, isIOS, hasPendingUpdate, postToGame]);

  const getBestUserPhoto = (user: User | null): string => {
    if (!user) return '';
    if (user.photoURL && typeof user.photoURL === 'string' && user.photoURL.startsWith('http')) {
      return user.photoURL;
    }
    if (Array.isArray(user.providerData)) {
      for (const p of user.providerData) {
        if (p.photoURL && typeof p.photoURL === 'string' && p.photoURL.startsWith('http')) {
          return p.photoURL;
        }
      }
    }
    return '';
  };

  const stripPhotoBust = (url?: string | null): string => {
    if (!url || typeof url !== 'string') return '';
    return url.replace(/([?&])t=\d+/g, '$1').replace(/[?&]$/, '');
  };

  const addPhotoBust = (url: string, ts = Date.now()): string => {
    const clean = stripPhotoBust(url);
    if (!clean) return '';
    return `${clean}${clean.includes('?') ? '&' : '?'}t=${ts}`;
  };

  const isDeviceOnline = () => typeof navigator === 'undefined' || navigator.onLine !== false;

  const buildAuthPayload = (user: User | null, cloudSave: CloudGameState | null) => {
    const authPhoto = getBestUserPhoto(user);
    const cloudPhoto =
      cloudSave && typeof cloudSave.photoURL === 'string' && cloudSave.photoURL.startsWith('https://')
        ? cloudSave.photoURL
        : '';
    const basePhoto = isDeviceOnline() ? authPhoto || cloudPhoto : cloudPhoto || authPhoto;
    const effectivePhoto = basePhoto
      ? isDeviceOnline()
        ? addPhotoBust(basePhoto, sessionPhotoBustRef.current)
        : cloudPhoto || authPhoto
      : '';
    return {
      type: 'cf:auth_state',
      signedIn: Boolean(user),
      user: user
        ? {
            uid: user.uid,
            email: user.email || '',
            displayName: user.displayName || 'Carrom Player',
            photoURL: effectivePhoto,
          }
        : null,
      cloudSave: cloudSave && effectivePhoto ? { ...cloudSave, photoURL: effectivePhoto } : cloudSave,
    };
  };

  const refreshAuthPhotoOnStartup = useCallback(
    async (user: User) => {
      if (!user || !isDeviceOnline()) return;
      if (photoReloadInFlightRef.current) {
        return photoReloadInFlightRef.current;
      }
      const task = (async () => {
        try {
          await Promise.race([
            user.reload(),
            new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 1200)),
          ]);
        } catch {
          // Reload timeout is non-fatal
        }
        const reloaded = auth.currentUser || user;
        currentUserRef.current = reloaded;
        const freshBase = getBestUserPhoto(reloaded);
        if (!freshBase) return;
        sessionPhotoBustRef.current = Date.now();
        const freshPhoto = addPhotoBust(freshBase, sessionPhotoBustRef.current);
        if (latestLocalStateRef.current && Object.keys(latestLocalStateRef.current).length > 0) {
          latestLocalStateRef.current = {
            ...latestLocalStateRef.current,
            photoURL: freshPhoto,
          };
        }
        if (iframeReadyRef.current) {
          postToGame({
            type: 'cf:google_photo_updated',
            ok: true,
            signedIn: true,
            photoURL: freshPhoto,
            selectAvatar: false,
          });
        }
      })();
      photoReloadInFlightRef.current = task;
      try {
        await task;
      } finally {
        photoReloadInFlightRef.current = null;
      }
    },
    [postToGame]
  );

  const mergePendingRewardsCache = (rewards?: OfflineRewardInput[]) => {
    if (!Array.isArray(rewards) || !rewards.length) return pendingRewardsCacheRef.current;
    const byId = new Map<string, OfflineRewardInput>();
    for (const item of pendingRewardsCacheRef.current) {
      if (item && typeof item.rewardId === 'string') byId.set(item.rewardId, item);
    }
    for (const item of rewards) {
      if (item && typeof item.rewardId === 'string') byId.set(item.rewardId, item);
    }
    pendingRewardsCacheRef.current = Array.from(byId.values());
    return pendingRewardsCacheRef.current;
  };

  const flushOfflineRewards = useCallback(
    async (
      user: User,
      rewards?: OfflineRewardInput[],
      localBaselineState?: Record<string, unknown>,
      baselineAlreadyAppliedToLocal = false
    ): Promise<CloudGameState | null> => {
      if (!user || !isDeviceOnline()) return null;
      const list = rewards ? mergePendingRewardsCache(rewards) : pendingRewardsCacheRef.current;
      if (!list.length) return null;

      if (rewardsFlushInFlightRef.current) {
        return rewardsFlushInFlightRef.current;
      }

      const task = (async () => {
        try {
          const snapshot = [...pendingRewardsCacheRef.current];
          const res = await syncOfflineRewards(
            user,
            snapshot,
            localBaselineState || latestLocalStateRef.current,
            baselineAlreadyAppliedToLocal
          );
          const doneIds = new Set([...res.claimedIds, ...res.alreadyClaimedIds]);
          pendingRewardsCacheRef.current = pendingRewardsCacheRef.current.filter((r) => !doneIds.has(r.rewardId));
          if (iframeReadyRef.current) {
            postToGame({
              type: 'cf:rewards_synced',
              claimedIds: res.claimedIds,
              alreadyClaimedIds: res.alreadyClaimedIds,
              totalCoinsAdded: res.totalCoinsAdded,
              totalGemsAdded: res.totalGemsAdded,
              cloudSave: res.cloudState,
            });
          }
          return res.cloudState;
        } catch (error) {
          console.error('Offline reward sync failed (will retry when online):', error);
          return null;
        } finally {
          rewardsFlushInFlightRef.current = null;
        }
      })();

      rewardsFlushInFlightRef.current = task;
      return task;
    },
    [postToGame]
  );

  const flushCloudSave = async (stateToSave?: Record<string, unknown>) => {
    const user = currentUserRef.current;
    const raw = stateToSave || pendingStateRef.current;
    if (!user || !raw) return;
    // Never enqueue raw wallet snapshots while offline or while pending rewards still need atomic transaction sync
    if (!isDeviceOnline() || pendingRewardsCacheRef.current.length > 0) {
      pendingStateRef.current = raw;
      return;
    }
    pendingStateRef.current = null;
    try {
      await saveCloudState(user, raw);
      postToGame({ type: 'cf:sync_ok', at: Date.now() });
    } catch (error) {
      console.error('Cloud save error:', error);
      postToGame({ type: 'cf:sync_err' });
    }
  };

  useEffect(() => {
    const syncAndMergeSignedInUser = async (user: User): Promise<CloudGameState | null> => {
      let merged: CloudGameState | null = null;
      try {
        const cloud = await loadCloudUserSave(user);
        merged = mergeCloudAndLocal(cloud, latestLocalStateRef.current, user);
        const pending = pendingRewardsCacheRef.current;
        if (!cloud) {
          if (pending.length > 0 && isDeviceOnline()) {
            const synced = await flushOfflineRewards(
              user,
              pending,
              merged as unknown as Record<string, unknown>,
              true
            );
            if (synced) merged = synced;
          } else {
            await saveCloudState(user, merged as unknown as Record<string, unknown>);
          }
        } else if (pending.length > 0 && isDeviceOnline()) {
          const synced = await flushOfflineRewards(
            user,
            pending,
            merged as unknown as Record<string, unknown>,
            false
          );
          if (synced) merged = synced;
        }
      } catch (syncError) {
        console.error('Post-login cloud sync failed (continuing with Google session):', syncError);
      }
      return merged;
    };

    const emitOrQueueAuthResult = (payload: Record<string, unknown>) => {
      if (iframeReadyRef.current) {
        pendingAuthResultRef.current = null;
        postToGame(payload);
      } else {
        pendingAuthResultRef.current = payload;
      }
    };

    const buildErrorResult = (error: unknown, canTryRedirect: boolean) => {
      const code = extractAuthErrorCode(error);
      const rawMsg = error instanceof Error ? error.message : String(error || 'Google Sign-In failed.');
      return {
        type: 'cf:auth_result',
        ok: false,
        cancelled: isCancelledAuthCode(code),
        errorCode: code,
        error: rawMsg,
        domain: window.location.hostname || '',
        canTryRedirect:
          canTryRedirect &&
          code !== 'auth/unauthorized-domain' &&
          code !== 'auth/network-request-failed' &&
          code !== 'auth/user-disabled' &&
          code !== 'auth/web-storage-unsupported',
      };
    };

    const handleOnline = () => {
      if (iframeReadyRef.current) {
        postToGame({ type: 'cf:request_offline_rewards_flush' });
      }
      const user = currentUserRef.current;
      if (user && pendingRewardsCacheRef.current.length > 0) {
        void flushOfflineRewards(user, undefined, latestLocalStateRef.current, false);
      }
    };
    window.addEventListener('online', handleOnline);

    const wasRedirectPending = readPendingRedirectTimestamp() > 0;
    if (wasRedirectPending) {
      redirectInFlightRef.current = true;
      const savedRedirectState = readPendingRedirectState();
      if (savedRedirectState?.localState && typeof savedRedirectState.localState === 'object') {
        latestLocalStateRef.current = savedRedirectState.localState;
      }
      if (Array.isArray(savedRedirectState?.pendingRewards)) {
        mergePendingRewardsCache(savedRedirectState.pendingRewards);
      }
    }

    void (async () => {
      try {
        const outcome = await getRedirectOutcomeOnce();
        await auth.authStateReady();
        redirectInFlightRef.current = false;

        if (outcome.error) {
          clearPendingRedirectStorage();
          emitOrQueueAuthResult(buildErrorResult(outcome.error, false));
          return;
        }

        const redirectUser = outcome.cred?.user || (wasRedirectPending ? auth.currentUser : null);
        if (redirectUser) {
          clearPendingRedirectStorage();
          currentUserRef.current = redirectUser;
          const merged = await syncAndMergeSignedInUser(redirectUser);
          emitOrQueueAuthResult({
            ...buildAuthPayload(redirectUser, merged),
            type: 'cf:auth_result',
            ok: true,
          });
          if (isDeviceOnline()) {
            void refreshAuthPhotoOnStartup(redirectUser);
          }
        } else if (wasRedirectPending) {
          clearPendingRedirectStorage();
          emitOrQueueAuthResult({
            type: 'cf:auth_result',
            ok: false,
            cancelled: false,
            errorCode: 'auth/redirect-incomplete',
            error: 'Google redirect sign-in did not complete.',
            domain: window.location.hostname || '',
            canTryRedirect: true,
          });
        }
      } catch (err) {
        redirectInFlightRef.current = false;
        clearPendingRedirectStorage();
        if (wasRedirectPending) {
          emitOrQueueAuthResult(buildErrorResult(err, false));
        }
      }
    })();

    const unsubAuth = onAuthStateChanged(auth, async (user) => {
      currentUserRef.current = user;
      if (googlePopupInFlightRef.current || redirectInFlightRef.current) {
        return;
      }
      if (!user) {
        if (iframeReadyRef.current) {
          postToGame(buildAuthPayload(null, null));
        }
        return;
      }

      try {
        const cloud = await loadCloudUserSave(user);
        let merged = mergeCloudAndLocal(cloud, latestLocalStateRef.current, user);
        if (!cloud && isDeviceOnline()) {
          if (pendingRewardsCacheRef.current.length > 0) {
            const synced = await flushOfflineRewards(user, undefined, merged as unknown as Record<string, unknown>, true);
            if (synced) merged = synced;
          } else {
            await saveCloudState(user, merged as unknown as Record<string, unknown>);
          }
        } else if (cloud && isDeviceOnline() && pendingRewardsCacheRef.current.length > 0) {
          const synced = await flushOfflineRewards(user, undefined, merged as unknown as Record<string, unknown>, false);
          if (synced) merged = synced;
        }
        if (iframeReadyRef.current) {
          postToGame(buildAuthPayload(user, merged));
        }
        if (isDeviceOnline()) {
          void refreshAuthPhotoOnStartup(user);
        }
      } catch (error) {
        console.error('Auth state cloud load failed:', error);
        if (iframeReadyRef.current) {
          postToGame(buildAuthPayload(user, null));
        }
      }
    });

    const handleMessage = async (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      if (event.source !== iframeRef.current?.contentWindow) return;

      const msg = event.data as InboundMessage;
      if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;

      switch (msg.type) {
        case 'cf:ready': {
          iframeReadyRef.current = true;
          if (typeof msg.lang === 'string' && msg.lang) {
            setLang(msg.lang);
          }
          if (msg.state && typeof msg.state === 'object' && !redirectInFlightRef.current && !pendingAuthResultRef.current) {
            latestLocalStateRef.current = msg.state;
          }
          if (Array.isArray(msg.pendingRewards)) {
            mergePendingRewardsCache(msg.pendingRewards);
          }
          if (redirectInFlightRef.current) {
            postToGame({ type: 'cf:auth_status', status: 'completing_redirect' });
          } else if (pendingAuthResultRef.current) {
            const queued = pendingAuthResultRef.current;
            pendingAuthResultRef.current = null;
            postToGame(queued);
          } else {
            const user = currentUserRef.current;
            if (user) {
              if (isDeviceOnline()) {
                void refreshAuthPhotoOnStartup(user);
              }
              try {
                const cloud = await loadCloudUserSave(user);
                let merged = mergeCloudAndLocal(cloud, latestLocalStateRef.current, user);
                if (isDeviceOnline() && pendingRewardsCacheRef.current.length > 0) {
                  const synced = await flushOfflineRewards(
                    user,
                    undefined,
                    merged as unknown as Record<string, unknown>,
                    !cloud
                  );
                  if (synced) merged = synced;
                }
                postToGame(buildAuthPayload(user, merged));
              } catch (error) {
                console.error('Initial cloud load failed:', error);
                postToGame(buildAuthPayload(user, null));
              }
            } else {
              postToGame(buildAuthPayload(null, null));
            }
          }
          postToGame({
            type: 'cf:pwa_state',
            canInstall: pwaActionsRef.current.isInstallable,
            isInstalled: pwaActionsRef.current.isInstalled,
            isIOS: pwaActionsRef.current.isIOS,
            hasUpdate: pwaActionsRef.current.hasPendingUpdate,
          });
          break;
        }

        case 'cf:auth_google': {
          if (msg.localState && typeof msg.localState === 'object') {
            latestLocalStateRef.current = msg.localState;
          }
          if (Array.isArray(msg.pendingRewards)) {
            mergePendingRewardsCache(msg.pendingRewards);
          }
          if (!isDeviceOnline()) {
            postToGame({
              type: 'cf:auth_result',
              ok: false,
              cancelled: false,
              errorCode: 'auth/network-request-failed',
              error: 'No internet connection.',
              domain: window.location.hostname || '',
              canTryRedirect: false,
            });
            break;
          }

          const triggerRedirectAuth = async (): Promise<void> => {
            savePendingRedirectStorage(latestLocalStateRef.current, pendingRewardsCacheRef.current);
            postToGame({ type: 'cf:auth_status', status: 'redirecting' });
            redirectInFlightRef.current = true;
            try {
              await signInWithRedirect(auth, googleProvider);
              // Give the browser time to perform full-page navigation; clear if blocked without throw
              setTimeout(() => {
                if (redirectInFlightRef.current) {
                  redirectInFlightRef.current = false;
                  clearPendingRedirectStorage();
                  postToGame({
                    type: 'cf:auth_result',
                    ok: false,
                    cancelled: false,
                    errorCode: 'auth/redirect-blocked',
                    error: 'Browser prevented Google redirect navigation.',
                    domain: window.location.hostname || '',
                    canTryRedirect: true,
                  });
                }
              }, 4500);
            } catch (redirectError) {
              redirectInFlightRef.current = false;
              clearPendingRedirectStorage();
              postToGame(buildErrorResult(redirectError, false));
            }
          };

          if (msg.mode === 'redirect') {
            await triggerRedirectAuth();
            break;
          }

          googlePopupInFlightRef.current = true;
          const popupStartedAt = Date.now();
          try {
            const cred = await signInWithPopup(auth, googleProvider);
            const user = cred.user;
            currentUserRef.current = user;
            const merged = await syncAndMergeSignedInUser(user);
            postToGame({
              ...buildAuthPayload(user, merged),
              type: 'cf:auth_result',
              ok: true,
            });
          } catch (error) {
            const code = extractAuthErrorCode(error);
            const errMsg = error instanceof Error ? error.message : String(error || 'Google Sign-In failed.');
            const elapsedMs = Date.now() - popupStartedAt;
            if (shouldFallbackToRedirect(code, errMsg, elapsedMs)) {
              googlePopupInFlightRef.current = false;
              await triggerRedirectAuth();
              break;
            }
            postToGame(buildErrorResult(error, true));
          } finally {
            googlePopupInFlightRef.current = false;
          }
          break;
        }

        case 'cf:auth_cancel': {
          googlePopupInFlightRef.current = false;
          redirectInFlightRef.current = false;
          clearPendingRedirectStorage();
          break;
        }

        case 'cf:auth_logout': {
          if (syncTimerRef.current) {
            clearTimeout(syncTimerRef.current);
            syncTimerRef.current = null;
          }
          if (isDeviceOnline() && currentUserRef.current && pendingRewardsCacheRef.current.length > 0) {
            await flushOfflineRewards(currentUserRef.current, undefined, latestLocalStateRef.current, false);
          }
          await flushCloudSave();
          await signOut(auth);
          clearPendingRedirectStorage();
          currentUserRef.current = null;
          latestLocalStateRef.current = {};
          pendingRewardsCacheRef.current = [];
          postToGame(buildAuthPayload(null, null));
          break;
        }

        case 'cf:sync_state': {
          if (!msg.state || typeof msg.state !== 'object') return;
          latestLocalStateRef.current = msg.state;
          if (!currentUserRef.current) return;
          // Hold raw snapshot syncs whenever offline or whenever unsynced offline rewards exist
          // so stale or unmerged wallet amounts never overwrite Firestore or double-add rewards.
          if (!isDeviceOnline() || msg.hasPendingRewards || pendingRewardsCacheRef.current.length > 0) {
            pendingStateRef.current = msg.state;
            if (isDeviceOnline() && pendingRewardsCacheRef.current.length > 0) {
              void flushOfflineRewards(currentUserRef.current, undefined, msg.state, false);
            }
            return;
          }
          pendingStateRef.current = msg.state;
          if (syncTimerRef.current) {
            clearTimeout(syncTimerRef.current);
            syncTimerRef.current = null;
          }
          if (msg.immediate) {
            void flushCloudSave(msg.state);
          } else {
            syncTimerRef.current = setTimeout(() => {
              syncTimerRef.current = null;
              void flushCloudSave();
            }, 1400);
          }
          break;
        }

        case 'cf:offline_rewards_flush': {
          if (msg.localState && typeof msg.localState === 'object') {
            latestLocalStateRef.current = msg.localState;
          }
          const incoming = Array.isArray(msg.rewards) ? msg.rewards : [];
          mergePendingRewardsCache(incoming);
          const user = currentUserRef.current;
          if (user && isDeviceOnline() && pendingRewardsCacheRef.current.length > 0) {
            await flushOfflineRewards(user, undefined, latestLocalStateRef.current, false);
          }
          break;
        }

        case 'cf:leaderboard_fetch': {
          try {
            const res = await fetchLeaderboard(currentUserRef.current);
            postToGame({
              type: 'cf:leaderboard_data',
              ok: true,
              requiresAuth: res.requiresAuth,
              myUid: currentUserRef.current?.uid || '',
              entries: res.entries,
            });
          } catch (error) {
            console.error('Leaderboard fetch error:', error);
            postToGame({
              type: 'cf:leaderboard_data',
              ok: false,
              requiresAuth: !currentUserRef.current,
              myUid: currentUserRef.current?.uid || '',
              entries: [],
            });
          }
          break;
        }

        case 'cf:refresh_google_photo': {
          const user = currentUserRef.current || auth.currentUser;
          if (!user) {
            postToGame({
              type: 'cf:google_photo_updated',
              ok: false,
              signedIn: false,
              photoURL: '',
            });
            break;
          }
          const immediateBase = getBestUserPhoto(user);
          const immediatePhoto = addPhotoBust(immediateBase);
          if (immediatePhoto) {
            latestLocalStateRef.current = {
              ...(latestLocalStateRef.current || {}),
              avatarId: 'av0',
              photoURL: immediatePhoto,
            };
            postToGame({
              type: 'cf:google_photo_updated',
              ok: true,
              signedIn: true,
              photoURL: immediatePhoto,
              selectAvatar: true,
            });
          }
          void (async () => {
            try {
              await Promise.race([
                user.reload(),
                new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 900)),
              ]);
            } catch {
              // Reload timeout is non-fatal; continue with immediate photo
            }
            const reloaded = auth.currentUser || user;
            currentUserRef.current = reloaded;
            const freshBase = getBestUserPhoto(reloaded) || immediateBase;
            const freshPhoto =
              freshBase && stripPhotoBust(freshBase) === stripPhotoBust(immediatePhoto) && immediatePhoto
                ? immediatePhoto
                : addPhotoBust(freshBase);
            if (freshPhoto) {
              sessionPhotoBustRef.current = Date.now();
              latestLocalStateRef.current = {
                ...(latestLocalStateRef.current || {}),
                avatarId: 'av0',
                photoURL: freshPhoto,
              };
              if (freshPhoto !== immediatePhoto) {
                postToGame({
                  type: 'cf:google_photo_updated',
                  ok: true,
                  signedIn: true,
                  photoURL: freshPhoto,
                  selectAvatar: true,
                });
              }
              void saveCloudState(reloaded, latestLocalStateRef.current);
            } else {
              postToGame({
                type: 'cf:google_photo_updated',
                ok: false,
                signedIn: true,
                photoURL: '',
              });
            }
          })();
          break;
        }

        case 'cf:pwa_install': {
          if (pwaActionsRef.current.isInstallable) {
            await pwaActionsRef.current.install();
          } else if (pwaActionsRef.current.isIOS) {
            setShowIOSGuideExternal(true);
          }
          break;
        }

        case 'cf:pwa_check_update': {
          const hasUpdate = await pwaActionsRef.current.checkForUpdates();
          postToGame({ type: 'cf:pwa_update_checked', hasUpdate });
          break;
        }

        case 'cf:pwa_apply_update': {
          await pwaActionsRef.current.applyUpdate();
          break;
        }

        case 'cf:lang_change': {
          if (typeof msg.lang === 'string' && msg.lang) {
            setLang(msg.lang);
          }
          break;
        }

        case 'cf:match_state': {
          setInMatch(Boolean(msg.inMatch));
          break;
        }
      }
    };

    window.addEventListener('message', handleMessage);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('message', handleMessage);
      unsubAuth();
      if (syncTimerRef.current) clearTimeout(syncTimerRef.current);
    };
  }, [flushOfflineRewards, postToGame, refreshAuthPhotoOnStartup]);

  return (
    <div className="fixed inset-0 w-full h-full bg-[#090314] overflow-hidden">
      <iframe
        ref={iframeRef}
        src={`/carrom-game.html?v=${encodeURIComponent(__APP_BUILD_ID__)}`}
        title="Carrom Fair"
        className="w-full h-full border-0 block"
        allow="autoplay"
      />
      <PWAUpdateBanner
        visible={updateAvailable}
        isUpdating={isUpdating}
        lang={lang}
        onUpdate={() => void applyUpdate()}
      />
      {!updateAvailable && (
        <PWAInstallButton
          isInstallable={isInstallable}
          isInstalled={isInstalled}
          isIOS={isIOS}
          inMatch={inMatch}
          lang={lang}
          showIOSGuideExternal={showIOSGuideExternal}
          onCloseIOSGuideExternal={() => setShowIOSGuideExternal(false)}
          onInstall={install}
        />
      )}
      <OfflineIndicator lang={lang} />
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <CarromShell />
    </ErrorBoundary>
  );
}
