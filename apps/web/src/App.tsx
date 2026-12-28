import { useEffect, useState } from 'react';
import { logout, onSessionChange, resume, type SessionUser } from './api.ts';
import { navigate, useRoute } from './router.ts';
import { AdminPage } from './pages/Admin.tsx';
import { DesignerPage } from './pages/Designer.tsx';
import { InboxPage } from './pages/Inbox.tsx';
import { InstanceDetailPage } from './pages/InstanceDetail.tsx';
import { InstancesPage } from './pages/Instances.tsx';
import { LoginPage } from './pages/Login.tsx';
import { StartPage } from './pages/Start.tsx';

const NAV: { path: string; label: string; roles?: string[] }[] = [
  { path: 'inbox', label: 'Inbox' },
  { path: 'start', label: 'Start workflow' },
  { path: 'instances', label: 'Instances' },
  { path: 'designer', label: 'Designer', roles: ['admin', 'designer'] },
  { path: 'admin', label: 'Admin', roles: ['admin'] },
];

export function App(): JSX.Element {
  const [user, setUser] = useState<SessionUser | null>(null);
  const [booting, setBooting] = useState(true);
  const route = useRoute();

  useEffect(() => {
    const off = onSessionChange((u) => {
      if (!u) setUser(null);
    });
    resume()
      .then((u) => setUser(u))
      .catch(() => setUser(null))
      .finally(() => setBooting(false));
    return () => {
      off();
    };
  }, []);

  if (booting) return <div className="p-8 text-sm text-slate-500">Loading…</div>;
  if (!user)
    return (
      <LoginPage
        onLogin={(u) => {
          setUser(u);
          navigate('/inbox');
        }}
      />
    );

  const [page = 'inbox', id] = route;
  const visible = NAV.filter((n) => !n.roles || n.roles.some((r) => user.roles.includes(r)));
  let content: JSX.Element;
  switch (page) {
    case 'start':
      content = <StartPage />;
      break;
    case 'instances':
      content = id ? <InstanceDetailPage id={id} user={user} /> : <InstancesPage />;
      break;
    case 'designer':
      content = <DesignerPage definitionId={id} />;
      break;
    case 'admin':
      content = <AdminPage />;
      break;
    default:
      content = <InboxPage />;
  }

  return (
    <div className="min-h-screen">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-screen-2xl items-center gap-6 px-4 py-2.5">
          <a href="#/inbox" className="flex items-center gap-2 font-semibold text-indigo-700">
            <span aria-hidden className="grid h-7 w-7 place-items-center rounded-md bg-indigo-600 text-sm text-white">
              ff
            </span>
            FlowForge
          </a>
          <nav aria-label="Main" className="flex gap-1">
            {visible.map((n) => (
              <a
                key={n.path}
                href={`#/${n.path}`}
                aria-current={page === n.path ? 'page' : undefined}
                className={`rounded-md px-3 py-1.5 text-sm font-medium ${page === n.path ? 'bg-indigo-50 text-indigo-700' : 'text-slate-600 hover:bg-slate-100'}`}
              >
                {n.label}
              </a>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-3 text-sm">
            <span className="text-slate-600" data-testid="current-user">
              {user.name} <span className="text-slate-400">· {user.roles.join(', ')}</span>
            </span>
            <button className="btn-secondary" onClick={() => void logout().then(() => setUser(null))}>
              Sign out
            </button>
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-screen-2xl px-4 py-6">{content}</main>
    </div>
  );
}
