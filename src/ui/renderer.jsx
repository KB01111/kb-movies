import { createRoot } from 'react-dom/client';
import { createPortal } from 'react-dom';
import {
  ClerkProvider, SignIn, useAuth, useClerk, useUser,
} from '@clerk/electron/react';
import { useEffect, useRef, useState } from 'react';

const api = window.movies;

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
            onClick={() => { setOpen(false); void clerk.signOut(); }}
          >
            Sign out
          </button>
        </div>
      )}
    </div>
  );
}

function AuthGate() {
  const { isLoaded, isSignedIn, userId, getToken } = useAuth();
  const clerk = useClerk();
  const started = useRef(false);
  const playerUi = useRef(null);
  const activeUser = useRef(null);
  const unlockedRef = useRef(false);
  const [unlocked, setUnlocked] = useState(false);
  const [authError, setAuthError] = useState('');
  const [retry, setRetry] = useState(0);

  useEffect(() => {
    const locked = !unlocked;
    document.documentElement.classList.toggle('auth-locked', locked);
    setBackgroundInert(locked);
  }, [unlocked]);

  useEffect(() => {
    if (!isLoaded) return undefined;
    let cancelled = false;
    const sessionToken = async () => {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const token = await getToken();
        if (token) return token;
        await new Promise(resolve => setTimeout(resolve, 200));
      }
      return null;
    };
    if (isSignedIn && userId) {
      if (unlockedRef.current && activeUser.current === userId) return undefined;
      const switching = Boolean(activeUser.current && activeUser.current !== userId);
      const needsReload = switching || started.current;
      if (switching) {
        // Cover the previous account's library while the new session is verified.
        unlockedRef.current = false;
        setUnlocked(false);
        playerUi.current?.stopPlayback();
      }
      setAuthError('');
      void (async () => {
        try {
          const token = await sessionToken();
          if (cancelled) return;
          if (!token) throw new Error('Missing session token');
          await api.setUser(userId, token);
          if (cancelled) return;
          if (needsReload) {
            activeUser.current = null;
            await api.reloadApp();
            return;
          }
          if (!started.current) {
            started.current = true;
            playerUi.current = await import('./ui.js');
          }
          if (cancelled) return;
          activeUser.current = userId;
          unlockedRef.current = true;
          setUnlocked(true);
        } catch (error) {
          if (cancelled) return;
          console.error('Sign-in could not be verified:', error);
          unlockedRef.current = false;
          setUnlocked(false);
          const message = String(error?.message || '');
          setAuthError(message.includes('Could not copy your existing library')
            ? 'Your existing library could not be copied to this account. Try again.'
            : 'Your session could not be verified. Try again or sign out.');
        }
      })();
      return () => { cancelled = true; };
    }
    setAuthError('');
    unlockedRef.current = false;
    setUnlocked(false);
    if (activeUser.current || started.current) {
      activeUser.current = null;
      started.current = false;
      void api.setUser(null).then(() => api.reloadApp()).catch(() => {});
    }
    return undefined;
  }, [isLoaded, isSignedIn, userId, getToken, retry]);

  if (!isLoaded || (isSignedIn && !unlocked)) {
    return (
      <div className="auth-screen" role={authError ? 'alert' : 'status'}>
        <div className="auth-card auth-loading">
          <span className="auth-mark" aria-hidden="true">▶</span>
          <p>
            {!isLoaded ? 'Checking your session…' : authError ? 'We could not open your library.' : 'Opening your library…'}
          </p>
          {isLoaded && authError && (
            <>
              <p className="auth-error">{authError}</p>
              <div className="auth-actions">
                <button type="button" className="primary" onClick={() => setRetry(value => value + 1)}>Try again</button>
                <button
                  type="button"
                  className="control"
                  onClick={() => {
                    setAuthError('');
                    void clerk.signOut().catch(() => setAuthError('Could not sign out. Try again.'));
                  }}
                >
                  Sign out
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    );
  }

  if (isSignedIn) return null;

  return (
    <div className="auth-screen">
      <div className="auth-card">
        <div className="auth-brand">
          <span className="auth-mark" aria-hidden="true">▶</span>
          <div>
            <strong>KB<span>Movies</span></strong>
            <p>Your cinematic library, private to your profile on this device.</p>
          </div>
        </div>
        <SignIn
          routing="hash"
          appearance={{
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
          }}
        />
        <p className="auth-footnote">Sign in with Google or GitHub to keep your watchlist and progress private to your profile.</p>
      </div>
    </div>
  );
}

function MissingConfig() {
  return (
    <div className="auth-screen">
      <div className="auth-card">
        <div className="auth-brand">
          <span className="auth-mark" aria-hidden="true">▶</span>
          <div>
            <strong>KB<span>Movies</span></strong>
            <p>Sign-in is not configured yet.</p>
          </div>
        </div>
        <p className="auth-footnote">
          Set CLERK_PUBLISHABLE_KEY before building, enable Google and GitHub in your Clerk
          dashboard, and allowlist kb-app://library as an origin.
        </p>
      </div>
    </div>
  );
}

async function bootstrap() {
  document.documentElement.classList.add('auth-locked');
  setBackgroundInert(true);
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
    document.documentElement.classList.remove('auth-locked');
    setBackgroundInert(false);
    void api.setUser('user_smoke0001').then(() => import('./ui.js'));
    return;
  }
  if (!config?.publishableKey) {
    createRoot(authRoot).render(<MissingConfig />);
    return;
  }
  createRoot(authRoot).render(
    <ClerkProvider publishableKey={config.publishableKey}>
      <AppRoot accountRoot={accountRoot} />
    </ClerkProvider>,
  );
}

function AppRoot({ accountRoot }) {
  const { isSignedIn } = useAuth();
  return (
    <>
      <AuthGate />
      {isSignedIn && accountRoot ? createPortal(<AccountControl />, accountRoot) : null}
    </>
  );
}

void bootstrap();
