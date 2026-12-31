'use client';

import { useId, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { Button } from '@/components/ui/Button';

/** The limits `lorekit_scope_set_personal_prefixes` enforces (00140). */
const MAX_PREFIXES = 20;
const MAX_LENGTH = 200;

export interface PersonalPrefixesProps {
  scope: string;
  prefixes: readonly string[];
  /** Replace the list. Resolves to an error message to show, or `null` once saved. */
  onSave: (next: string[]) => Promise<string | null>;
}

/**
 * The key prefixes a bound scope keeps personal. The list is always readable;
 * editing sits behind "Keep keys personal".
 */
export function PersonalPrefixes({ scope, prefixes, onSave }: PersonalPrefixesProps) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  // State lags a double submit by a render; the ref does not.
  const saving = useRef(false);
  const inputId = useId();

  async function save(next: string[]): Promise<boolean> {
    if (saving.current) return false;
    saving.current = true;
    setPending(true);
    setError('');
    let failure: string | null;
    try {
      failure = await onSave(next);
    } catch {
      failure = 'Could not save. Try again.';
    }
    saving.current = false;
    setPending(false);
    if (failure) setError(failure);
    return !failure;
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    const prefix = draft.trim();
    if (!prefix) return setError('Enter the start of a key, for example user::');
    if (prefix.length > MAX_LENGTH) return setError(`A prefix can be at most ${MAX_LENGTH} characters.`);
    if (prefixes.includes(prefix)) return setError('That prefix is already in the list.');
    if (prefixes.length >= MAX_PREFIXES) return setError(`A scope can keep at most ${MAX_PREFIXES} prefixes.`);
    if (await save([...prefixes, prefix])) setDraft('');
  }

  return (
    <div className="flex min-w-0 flex-col gap-2">
      {prefixes.length > 0 && (
        <ul className="flex flex-col gap-1" aria-label={`Personal key prefixes of ${scope}`}>
          {prefixes.map((prefix) => (
            <li key={prefix} className="flex min-w-0 items-center gap-2 text-xs text-[var(--color-content-secondary)]">
              <span className="min-w-0 [overflow-wrap:anywhere]">
                Keys starting <code className="font-mono text-[var(--color-content-primary)]">{prefix}</code> stay
                personal
              </span>
              {open && (
                <Button
                  type="button"
                  variant="danger-outline"
                  size="sm"
                  disabled={pending}
                  analyticsId="org.scope-personal-prefix-remove"
                  aria-label={`Remove personal prefix ${prefix} from ${scope}`}
                  onClick={() => void save(prefixes.filter((p) => p !== prefix))}
                  leftIcon={<X className="size-3.5" aria-hidden />}
                >
                  Remove
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}

      {open ? (
        <form onSubmit={handleSubmit} className="flex flex-col gap-2">
          <label htmlFor={inputId} className="text-xs text-[var(--color-content-secondary)]">
            Personal key prefix
          </label>
          <div className="flex flex-wrap gap-2">
            <input
              id={inputId}
              value={draft}
              onChange={(e) => {
                setDraft(e.target.value);
                setError('');
              }}
              placeholder="user::"
              autoFocus
              aria-invalid={!!error}
              className="min-w-0 flex-1 rounded-lg border border-[var(--color-border)] bg-[var(--color-bg)] px-3 py-1.5 font-mono text-sm text-[var(--color-content-primary)] focus-visible:outline focus-visible:outline-2 focus-visible:outline-[var(--color-accent)]"
            />
            <Button type="submit" variant="primary" size="sm" isLoading={pending} analyticsId="org.scope-personal-prefix-add">
              Add
            </Button>
            <Button
              type="button"
              variant="outline"
              size="sm"
              analyticsId="org.scope-personal-prefix-done"
              onClick={() => {
                setOpen(false);
                setDraft('');
                setError('');
              }}
            >
              Done
            </Button>
          </div>
          <p className="text-[10px] text-[var(--color-content-tertiary)]">
            Writes of matching keys go to the writer&rsquo;s own memories. Records already in the org stay there.
          </p>
        </form>
      ) : (
        <div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            analyticsId="org.scope-personal-prefix-edit"
            aria-label={`Keep keys personal in ${scope}`}
            onClick={() => setOpen(true)}
          >
            Keep keys personal
          </Button>
        </div>
      )}

      {error && (
        <p role="alert" className="text-xs text-[var(--color-error)]">
          {error}
        </p>
      )}
    </div>
  );
}
