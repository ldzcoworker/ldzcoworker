import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/AuthContext';
import { ApiError } from '../lib/api';

export function RegisterPage(): JSX.Element {
  const { register } = useAuth();
  const navigate = useNavigate();
  const [form, setForm] = useState({
    name: '',
    organizationName: '',
    email: '',
    password: '',
  });
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const onChange = (field: keyof typeof form) => (e: React.ChangeEvent<HTMLInputElement>) =>
    setForm((prev) => ({ ...prev, [field]: e.target.value }));

  const onSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    setSubmitting(true);
    try {
      await register(form);
      navigate('/', { replace: true });
    } catch (err) {
      setError(err instanceof ApiError ? err.message : 'Unable to create account');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="flex min-h-screen items-center justify-center bg-gray-50 px-4 py-10">
      <form onSubmit={onSubmit} className="w-full max-w-md rounded-xl border border-gray-200 bg-white p-8 shadow-sm">
        <h1 className="text-lg font-semibold text-gray-900">Create your AI organization</h1>
        <p className="mb-6 mt-1 text-sm text-gray-500">
          You become the owner of a new workspace.
        </p>

        <label className="mb-1 block text-sm font-medium text-gray-700" htmlFor="name">Your name</label>
        <input id="name" className="input mb-3" value={form.name} onChange={onChange('name')} required maxLength={200} />

        <label className="mb-1 block text-sm font-medium text-gray-700" htmlFor="organizationName">
          Organization name
        </label>
        <input
          id="organizationName"
          className="input mb-3"
          value={form.organizationName}
          onChange={onChange('organizationName')}
          required
          maxLength={200}
        />

        <label className="mb-1 block text-sm font-medium text-gray-700" htmlFor="email">Email</label>
        <input id="email" type="email" className="input mb-3" value={form.email} onChange={onChange('email')} required />

        <label className="mb-1 block text-sm font-medium text-gray-700" htmlFor="password">
          Password (min 8 characters)
        </label>
        <input
          id="password"
          type="password"
          className="input mb-4"
          value={form.password}
          onChange={onChange('password')}
          required
          minLength={8}
        />

        {error && (
          <p role="alert" className="mb-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p>
        )}

        <button type="submit" className="btn-primary w-full" disabled={submitting}>
          {submitting ? 'Creating…' : 'Create account'}
        </button>

        <p className="mt-4 text-center text-sm text-gray-500">
          Already registered?{' '}
          <Link to="/login" className="font-medium text-primary-600 hover:underline">Sign in</Link>
        </p>
      </form>
    </div>
  );
}
