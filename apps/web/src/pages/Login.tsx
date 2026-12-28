import { useState, type FormEvent } from 'react';
import { login, type SessionUser } from '../api.ts';
import { ErrorBox } from '../components/ui.tsx';

export function LoginPage({ onLogin }: { onLogin: (u: SessionUser) => void }): JSX.Element {
  const [tenant, setTenant] = useState('acme');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent): Promise<void> {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      onLogin(await login(tenant, email, password));
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="grid min-h-screen place-items-center bg-gradient-to-br from-indigo-50 to-slate-100 p-4">
      <form
        onSubmit={(e) => void submit(e)}
        className="card w-full max-w-sm space-y-4 p-6"
        aria-labelledby="login-title"
      >
        <div>
          <h1 id="login-title" className="text-lg font-semibold">
            Sign in to FlowForge
          </h1>
          <p className="text-sm text-slate-500">
            Seed users: employee@acme.test, manager@acme.test… password flowforge123
          </p>
        </div>
        <div>
          <label className="label" htmlFor="tenant">
            Tenant
          </label>
          <input
            id="tenant"
            className="input"
            value={tenant}
            onChange={(e) => setTenant(e.target.value)}
            autoComplete="organization"
            required
          />
        </div>
        <div>
          <label className="label" htmlFor="email">
            Email
          </label>
          <input
            id="email"
            type="email"
            className="input"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoComplete="username"
            required
          />
        </div>
        <div>
          <label className="label" htmlFor="password">
            Password
          </label>
          <input
            id="password"
            type="password"
            className="input"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="current-password"
            required
          />
        </div>
        <ErrorBox error={error} />
        <button type="submit" className="btn-primary w-full justify-center" disabled={busy}>
          {busy ? 'Signing in…' : 'Sign in'}
        </button>
      </form>
    </div>
  );
}
