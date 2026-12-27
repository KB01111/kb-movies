import { createRoot } from 'react-dom/client';
import { createPortal } from 'react-dom';
import {
  ClerkProvider, SignIn, useAuth, useClerk, useUser,
} from '@clerk/electron/react';
import { useEffect, useRef, useState } from 'react';

const api = window.movies;

function initialsFor(user) {
  const source = user?.fullName || user?.firstName || user?.primaryEmailAddress?.emailAddress || 'KB';
  return source.split(/\s+/).filter(Boolean).slice(0, 2).map(part => part[0]).join('').toUpperCase();
}

function AccountControl() {
  const { user } = useUser();
  const clerk = useClerk();
  const [open, setOpen] = useState(false);
  const rootRef = useRef(null);
  const label = user?.fullName || user?.primaryEmailAddress?.emailAddress || 'Account';

  useEffect(() => {
    if (!open) return undefined;
    const close = event => {
      if (!rootRef.current?.contains(event.target)) setOpen(false);
    };
    document.addEventListener('pointerdown', close);
    return () => document.removeEventListener('pointerdown', close);
  }, [open]);

  return (
    <div className="account" ref={rootRef}>
      <button
        type="button"
        className="account-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen(value => !value)}
      >
        {user?.imageUrl
          ? <img className="account-avatar" src={user.imageUrl} alt="" referrerPolicy="no-referrer" />
          : <span className="account-avatar account-initials">{initialsFor(user)}</span>}
        <span className="account-name">{label}</span>
        <svg className="icon account-chevron" viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
      </button>
      {open && (
        <div className="account-menu" role="menu">
          <p className="account-menu-email">{user?.primaryEmailAddress?.emailAddress}</p>
          {typeof clerk.openUserProfile === 'function' && (
            <button type="button" role="menuitem" onClick={() => { setOpen(false); clerk.openUserProfile(); }}>
              Manage account
            </button>
          )}
          <button type="button" role="menuitem" className="account-signout" onClick={() => { setOpen(false); void clerk.signOut(); }}>
            Sign out
          </button>
        </div>
      )}
    </div>
  );
}

function AuthGate() {
  const { isLoaded, isSignedIn, userId } = useAuth();
  const started = useRef(false);
  const previousUser = useRef(null);
  const [unlocked, setUnlocked] = useState(false);

  useEffect(() => {
    document.documentElement.classList.toggle('auth-locked', !unlocked);
  }, [unlocked]);

  useEffect(() => {
    if (!isLoaded) return;
    if (isSignedIn && userId) {
      if (previousUser.current && previousUser.current !== userId) {
        previousUser.current = userId;
        void api.setUser(userId).then(() => api.reloadApp());
        return;
      }
      previousUser.current = userId;
      void api.setUser(userId).then(() => {
        if (started.current) return;
        started.current = true;
        void import('./ui.js').then(() => setUnlocked(true));
      });
      return;
    }
    setUnlocked(false);
    if (previousUser.current) {
      previousUser.current = null;
      void api.setUser(null).then(() => api.reloadApp());
    }
  }, [isLoaded, isSignedIn, userId]);

  if (!isLoaded || (isSignedIn && !unlocked)) {
    return (
      <div className="auth-screen" role="status">
        <div className="auth-card auth-loading">
          <span className="auth-mark" aria-hidden="true">▶</span>
          <p>{isLoaded ? 'Opening your library…' : 'Checking your session…'}</p>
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
            <p>Your cinematic library, synced to you.</p>
          </div>
        </div>
        <SignIn
          routing="hash"
          appearance={{
            variables: {
              colorPrimary: '#f5a96b',
              colorBackground: 'transparent',
              colorText: '#f3f1ee',
              colorTextSecondary: '#a3acba',
              colorInputBackground: '#1f2430',
              colorInputText: '#f3f1ee',
              colorNeutral: '#f3f1ee',
              borderRadius: '10px',
              fontFamily: '"Segoe UI Variable Text", "Segoe UI", system-ui, sans-serif',
            },
            elements: {
              card: { background: 'transparent', boxShadow: 'none', border: 'none', padding: 0 },
              headerTitle: { color: '#f3f1ee', fontSize: '22px', letterSpacing: '-0.03em' },
              headerSubtitle: { color: '#a3acba' },
              socialButtonsBlockButton: {
                background: '#ffffff12', border: '1px solid #ffffff24', color: '#f3f1ee',
              },
              dividerLine: { background: '#ffffff20' },
              dividerText: { color: '#6f7888' },
              formFieldInput: { background: '#1f2430', border: '1px solid #ffffff24', color: '#f3f1ee' },
              footer: { background: 'transparent' },
              footerActionText: { color: '#a3acba' },
              footerActionLink: { color: '#ffbb85' },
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
