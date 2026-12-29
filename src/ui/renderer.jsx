import { createRoot } from 'react-dom/client';
import { createPortal } from 'react-dom';
import {
  ClerkProvider, SignIn, useAuth, useClerk, useUser,
} from '@clerk/electron/react';
import { useEffect, useRef, useState } from 'react';

const api = window.movies;

let appUiPromise = null;
function loadAppUi() {
  if (!appUiPromise) appUiPromise = import('./ui.js');
  return appUiPromise;
}

function setBackgroundInert(locked) {
  for (const element of document.querySelectorAll('body > header, body > .shell')) {
    element.toggleAttribute('inert', locked);
    if (locked) element.setAttribute('aria-hidden', 'true');
    else element.removeAttribute('aria-hidden');
  }
}

function initialsFor(user) {
  const source = user?.fullName || user?.firstName || user?.primaryEmailAddress?.emailAddress || 'KB';
  return source.split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0]).join('').toUpperCase();
}

const SIGN_IN_APPEARANCE = {
  variables: {
    colorPrimary: 'var(--accent)',
    colorBackground: 'transparent',
    colorText: 'var(--text)',
    colorTextSecondary: 'var(--soft)',
    colorInputBackground: 'var(--raised)',
    colorInputText: 'var(--text)',
    colorNeutral: 'var(--text)',
    borderRadius: '10px',
    fontFamily: '"Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif',
  },
  elements: {
    card: { background: 'transparent', boxShadow: 'none', border: 'none', padding: 0 },
    headerTitle: { color: 'var(--text)', fontSize: '22px', letterSpacing: '-0.03em' },
    headerSubtitle: { color: 'var(--soft)' },
    socialButtonsBlockButton: {
      background: 'var(--line)', border: '1px solid var(--line-strong)', color: 'var(--text)',
    },
    dividerLine: { background: 'var(--line-strong)' },
    dividerText: { color: 'var(--soft)' },
    formFieldInput: { background: 'var(--raised)', border: '1px solid var(--line-strong)', color: 'var(--text)' },
    footer: { background: 'transparent' },
    footerActionText: { color: 'var(--soft)' },
    footerActionLink: { color: 'var(--accent-strong)' },
  },
};

function AccountControl() {
  const { user } = useUser();
  const clerk = useClerk();
  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);
  const triggerRef = useRef(null);
  const menuRef = useRef(null);
  const openFocusRef = useRef('first');
  const label = user?.fullName || user?.primaryEmailAddress?.emailAddress || 'Account';
  const menuItems = () => Array.from(menuRef.current?.querySelectorAll('[role="menuitem"]:not([disabled])') ?? []);
  const signOut = () => {
    setOpen(false);
    // A no-op callback stops Clerk from navigating the renderer after sign-out.
    void clerk.signOut(() => {}).catch(error => console.error('Sign-out failed:', error));
  };

  useEffect(() => {
    if (!open) return undefined;
    const items = menuItems();
    if (items.length) items[openFocusRef.current === 'last' ? items.length - 1 : 0].focus();
    const close = event => {
      if (!rootRef.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', close);
    document.addEventListener('focusin', close);
    return () => {
      document.removeEventListener('pointerdown', close);
      document.removeEventListener('focusin', close);
    };
  }, [open]);

  const closeMenu = restoreFocus => {
    setOpen(false);
    if (restoreFocus) triggerRef.current?.focus();
  };

  const onMenuKeyDown = event => {
    const items = menuItems();
    if (!items.length) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      closeMenu(true);
      return;
    }
    if (event.key === 'Tab') {
      setOpen(false);
      return;
    }
    let index = items.indexOf(document.activeElement);
    if (event.key === 'ArrowDown') index = (index + 1) % items.length;
    else if (event.key === 'ArrowUp') index = (index - 1 + items.length) % items.length;
    else if (event.key === 'Home') index = 0;
    else if (event.key === 'End') index = items.length - 1;
    else return;
    event.preventDefault();
    items[index]?.focus();
  };

  const onTriggerKeyDown = event => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    if (open) {
      const items = menuItems();
      if (items.length) items[event.key === 'ArrowUp' ? items.length - 1 : 0].focus();
      return;
    }
    openFocusRef.current = event.key === 'ArrowUp' ? 'last' : 'first';
    setOpen(true);
  };

  return (
    <div className="account" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="account-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? 'account-menu' : undefined}
        aria-label={`Account: ${label}`}
        onClick={() => {
          if (!open) openFocusRef.current = 'first';
          setOpen(value => !value);
        }}
        onKeyDown={onTriggerKeyDown}
      >
        {user?.imageUrl
          ? <img className="account-avatar" src={user.imageUrl} alt="" referrerPolicy="no-referrer" />
          : <span className="account-avatar account-initials">{initialsFor(user)}</span>}
        <span className="account-name">{label}</span>
        <svg className="icon account-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
      </button>
      {open && (
        <div
          id="account-menu"
          className="account-menu"
          role="menu"
          aria-label="Account menu"
          ref={menuRef}
          onKeyDown={onMenuKeyDown}
        >
          <p className="account-menu-email">{user?.primaryEmailAddress?.emailAddress}</p>
          {typeof clerk.openUserProfile === 'function' && (
            <button type="button" role="menuitem" onClick={() => { setOpen(false); clerk.openUserProfile(); }}>
              Manage account
            </button>
          )}
          <button
            type="button"
            role="menuitem"
            className="account-signout"
            onClick={signOut}
          >
            Sign out
          </button>
        </div>
      )}
    </div>
  );
}

function GuestAccountControl({ onSignIn }) {
  return (
    <div className="account">
      <button
        type="button"
        className="account-trigger"
        aria-label="Sign in to your account"
        aria-haspopup="dialog"
        onClick={onSignIn}
      >
        <span className="account-avatar account-initials">KB</span>
        <span className="account-name">Sign in</span>
        <svg className="icon account-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m9 18 6-6-6-6" /></svg>
      </button>
    </div>
  );
}

function SignInOverlay({ isLoaded, isSignedIn, status, authError, onRetry, onSignOut, onClose }) {
  const closeRef = useRef(null);

  useEffect(() => {
    closeRef.current?.focus();
  }, []);

  const unavailable = !isLoaded && status === 'error';
  let content;
  if (isLoaded && isSignedIn) {
    content = authError ? (
      <div className="auth-panel" role="alert">
        <p>We could not open your account.</p>
        <p className="auth-error">{authError}</p>
        <div className="auth-actions">
          <button type="button" className="primary" onClick={onRetry}>Try again</button>
          <button type="button" className="control" onClick={onSignOut}>Sign out</button>
        </div>
      </div>
    ) : (
      <div className="auth-panel" role="status">
        <p>Opening your library…</p>
      </div>
    );
  } else if (unavailable) {
    content = (
      <div className="auth-panel" role="alert">
        <p>Sign-in is unavailable right now.</p>
        <p className="auth-error">KB Movies still works without an account. You can try signing in again later.</p>
      </div>
    );
  } else if (!isLoaded) {
    content = (
      <div className="auth-panel" role="status">
        <p>Connecting to sign-in…</p>
      </div>
    );
  } else {
    content = (
      <>
        <SignIn routing="hash" appearance={SIGN_IN_APPEARANCE} />
        <p className="auth-footnote">Sign in with Google or GitHub to keep your watchlist and progress private to your profile.</p>
      </>
    );
  }

  return (
    <div className="auth-screen" role="dialog" aria-modal="true" aria-label="Sign in to KB Movies">
      <div className="auth-card">
        <div className="auth-header">
          <div className="auth-brand">
            <span className="auth-mark" aria-hidden="true">▶</span>
            <div>
              <strong>KB<span>Movies</span></strong>
              <p>Your cinematic library, private to your profile on this device.</p>
            </div>
          </div>
          <button
            ref={closeRef}
            type="button"
            className="icon-button auth-close"
            aria-label="Close sign in"
            onClick={onClose}
          >
            <svg className="icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg>
          </button>
        </div>
        {content}
        <button type="button" className="control auth-continue" onClick={onClose}>
          Continue without an account
        </button>
      </div>
    </div>
  );
}

function AppRoot({ accountRoot }) {
  const { isLoaded, isSignedIn, userId, getToken } = useAuth();
  const clerk = useClerk();
  const [signInOpen, setSignInOpen] = useState(false);
  const [authError, setAuthError] = useState('');
  const [activeUserId, setActiveUserId] = useState(null);
  const [retry, setRetry] = useState(0);
  const signInTriggerRef = useRef(null);
  const appliedUserRef = useRef(null);
  const loadedUserRef = useRef(null);
  const profileQueueRef = useRef(Promise.resolve());

  useEffect(() => {
    if (!signInOpen) return undefined;
    document.documentElement.classList.add('auth-locked');
    setBackgroundInert(true);
    const onKeyDown = event => {
      if (event.key === 'Escape') setSignInOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.documentElement.classList.remove('auth-locked');
      setBackgroundInert(false);
      document.removeEventListener('keydown', onKeyDown);
      const trigger = signInTriggerRef.current;
      signInTriggerRef.current = null;
      const returnTarget = trigger?.isConnected ? trigger : accountRoot?.querySelector('.account-trigger');
      returnTarget?.focus();
    };
  }, [accountRoot, signInOpen]);

  useEffect(() => {
    if (!isLoaded) return undefined;
    let cancelled = false;
    const commitProfile = (id, getSessionToken) => {
      const commit = profileQueueRef.current.then(async () => {
        if (cancelled) return;
        const needsCommit = appliedUserRef.current !== id;
        const needsReload = needsCommit || loadedUserRef.current !== id;
        if (needsReload) {
          let token;
          if (needsCommit) {
            token = await getSessionToken?.();
            if (cancelled) return;
            if (id && !token) throw new Error('Missing session token');
          }
          const { switchProfile } = await loadAppUi();
          if (cancelled) return;
          const reloaded = await switchProfile(async () => {
            if (cancelled) return false;
            if (needsCommit) {
              await api.setUser(id, token);
              appliedUserRef.current = id;
              if (cancelled) return false;
            }
            return true;
          });
          if (reloaded) loadedUserRef.current = id;
        }
        if (!cancelled) setActiveUserId(id);
      });
      // Subsequent auth changes still need to run if this commit fails.
      profileQueueRef.current = commit.catch(() => {});
      return commit;
    };
    if (isSignedIn && userId) {
      const sessionToken = async () => {
        for (let attempt = 0; attempt < 5 && !cancelled; attempt += 1) {
          const token = await getToken();
          if (token) return token;
          await new Promise(resolve => setTimeout(resolve, 200));
        }
        return null;
      };
      setAuthError('');
      void (async () => {
        try {
          await commitProfile(userId, sessionToken);
          if (cancelled) return;
          setSignInOpen(false);
        } catch (error) {
          if (cancelled) return;
          console.error('Sign-in could not be verified:', error);
          const message = String(error?.message || '');
          setAuthError(message.includes('Could not copy your existing library')
            ? 'Your existing library could not be copied to this account. Try again.'
            : 'Your session could not be verified. Try again or sign out.');
          if (appliedUserRef.current && appliedUserRef.current !== userId) {
            setActiveUserId(null);
            void commitProfile(null).catch(resetError => {
              console.error('Could not switch to the local library:', resetError);
            });
          }
        }
      })();
      return () => { cancelled = true; };
    }
    setAuthError('');
    setActiveUserId(null);
    void commitProfile(null).catch(error => {
      console.error('Could not switch to the local library:', error);
    });
    return () => { cancelled = true; };
  }, [isLoaded, isSignedIn, userId, retry, getToken]);

  const accountActive = Boolean(isSignedIn && userId && activeUserId === userId);
  return (
    <>
      {accountRoot && createPortal(
        accountActive
          ? <AccountControl />
          : <GuestAccountControl onSignIn={event => {
            signInTriggerRef.current = event.currentTarget;
            setSignInOpen(true);
          }} />,
        accountRoot,
      )}
      {signInOpen && (
        <SignInOverlay
          isLoaded={isLoaded}
          isSignedIn={isSignedIn}
          status={clerk.status}
          authError={authError}
          onRetry={() => {
            setAuthError('');
            setRetry(value => value + 1);
          }}
          onSignOut={() => {
            setAuthError('');
            // A no-op callback stops Clerk from navigating the renderer after sign-out.
            void clerk.signOut(() => {}).catch(() => setAuthError('Could not sign out. Try again.'));
          }}
          onClose={() => setSignInOpen(false)}
        />
      )}
    </>
  );
}

async function bootstrap() {
  const authRoot = document.getElementById('auth-root');
  const accountRoot = document.getElementById('account-root');
  if (!authRoot) return;
  let config = null;
  try {
    config = await api.authConfig();
  } catch {
    config = null;
  }
  if (config?.smoke) {
    await api.setUser('user_smoke0001').catch(() => {});
    await loadAppUi();
    return;
  }
  void loadAppUi();
  if (!config?.publishableKey) return;
  createRoot(authRoot).render(
    <ClerkProvider publishableKey={config.publishableKey}>
      <AppRoot accountRoot={accountRoot} />
    </ClerkProvider>,
  );
}

void bootstrap();
