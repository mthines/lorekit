// Failure classification for the CLI command span — pure, zero-dependency.
//
// A command that exits non-zero used to export a span with NO reason: the only
// error-ish attribute was `lorekit.cli.exit_code=1`, so a 7.6 s `show` failure
// (a server timeout) and a ~0 s `purge` failure (a refused request) looked the
// same. This module turns what the CLI already knows — the HTTP status the
// store layer saw, the transport error, the text a command printed to stderr,
// the `code`/`name` of a thrown error — into ONE value from a CLOSED set
// (`error.type`) plus an optional HTTP status.
//
// PRIVACY. Nothing here ever returns, stores or exports the free-form text it
// reads. The text is matched against patterns and dropped; the exported span
// message is built from the closed type and a numeric status only
// (`failureMessage`), never from the input. Lesson content, keys, tokens, file
// paths and user identifiers therefore cannot reach the span through this path,
// whatever a command prints (see docs/otel.md, "CLI failure classification").

/** The closed vocabulary of `error.type` on a failed `lorekit.cli.*` span. */
export const ERROR_TYPES = Object.freeze([
  'usage',
  'validation',
  'auth',
  'not_found',
  'conflict',
  'rate_limited',
  'timeout',
  'server',
  'network',
  'unknown',
]);

/** Hard cap on the exported span status message. */
export const MAX_FAILURE_MESSAGE_LENGTH = 80;

/** HTTP status → type. Undefined for a status that says nothing specific. */
export function classifyHttpStatus(status) {
  const s = Number(status);
  if (!Number.isInteger(s)) return undefined;
  if (s === 401 || s === 403) return 'auth';
  if (s === 404 || s === 410) return 'not_found';
  if (s === 408 || s === 504) return 'timeout';
  if (s === 409 || s === 412) return 'conflict';
  if (s === 429) return 'rate_limited';
  if (s >= 500 && s <= 599) return 'server';
  if (s === 400 || s === 413 || s === 422) return 'validation';
  if (s >= 400 && s <= 499) return 'validation';
  return undefined;
}

/** A transport error (a `fetch` rejection, a Node system error) → type. */
export function classifyTransportError(e) {
  const code = typeof e?.code === 'string' ? e.code : '';
  const name = typeof e?.name === 'string' ? e.name : '';
  const text = String(e?.message ?? e ?? '');
  if (name === 'AbortError' || name === 'TimeoutError' || /ETIMEDOUT|ESOCKETTIMEDOUT|UND_ERR_(CONNECT_)?TIMEOUT/.test(code) || /\b(abort(ed)?|timed? ?out|timeout)\b/i.test(text)) {
    return 'timeout';
  }
  if (/^(ECONN|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|EPIPE|UND_ERR)/.test(code) || /fetch failed|network|socket|getaddrinfo|ECONN|ENOTFOUND/i.test(text)) {
    return 'network';
  }
  return undefined;
}

const ANSI = /\u001b\[[0-9;]*m/g;

/**
 * Classify the text a command printed to stderr. Returns a type or undefined
 * when the text matches nothing. The text is read, never kept.
 */
export function classifyMessage(text) {
  const t = String(text ?? '').replace(ANSI, '');
  if (!t.trim()) return undefined;
  const http = /\b(?:HTTP|status)[ :=]*([1-5]\d\d)\b/i.exec(t);
  if (http) {
    const byStatus = classifyHttpStatus(http[1]);
    if (byStatus) return byStatus;
  }
  const transport = classifyTransportError({ message: t });
  if (transport) return transport;
  if (/unauthori[sz]ed|forbidden|permission|not allowed|access denied|invalid token|token (is )?(missing|expired|rejected)|not signed in|denied by|deny constraint|scoped key|unscoped token/i.test(t)) return 'auth';
  if (/not found|no such|does not exist|unknown (scope|lesson|policy|key)|no lesson/i.test(t)) return 'not_found';
  if (/version[_ ]conflict|already exists|conflict/i.test(t)) return 'conflict';
  if (/rate.?limit|too many requests/i.test(t)) return 'rate_limited';
  if (/unknown (option|command|flag|subcommand)|unexpected argument|usage:|missing (required )?(argument|option|flag|value)|requires (a|an|--)|is required|pass --|use --|drop --|re-run with|refus(ed|ing) without|--yes/i.test(t)) return 'usage';
  if (/must be|invalid|malformed|not a valid|out of range|expected (a|an|one of)|cannot be|too (long|large)|unsupported|not supported|refused|is not configured|is disabled/i.test(t)) return 'validation';
  if (/server error|internal error|bad gateway|service unavailable|remote (read|write|request) failed/i.test(t)) return 'server';
  return undefined;
}

/** Classify a thrown error from its `code` / `name` only — never its message. */
export function classifyThrown(e) {
  const transport = classifyTransportError({ code: e?.code, name: e?.name, message: '' });
  if (transport) return transport;
  const code = typeof e?.code === 'string' ? e.code : '';
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'not_found';
  if (code === 'EACCES' || code === 'EPERM') return 'auth';
  if (e?.name === 'StoreReadError') return 'server';
  if (e?.name === 'TypeError' || e?.name === 'RangeError' || e?.name === 'SyntaxError') return 'validation';
  return 'unknown';
}

// ── The per-invocation sink ───────────────────────────────────────────────────
// A command prints its own error and returns a bare exit code, so the reason is
// only visible where it happens: the HTTP layer (`restFetch`) and the stderr
// writer (`err`). They `noteFailure*`; `traceCommand` resets the sink before a
// run and reads it once, after a non-zero exit. State holds a closed type and a
// number — never text.
let noted = { http: null, text: null };

export function resetFailure() {
  noted = { http: null, text: null };
}

/** Record what the HTTP layer saw: a non-2xx `httpStatus`, or a transport error. */
export function noteHttpFailure({ httpStatus, error } = {}) {
  const type = httpStatus !== undefined ? classifyHttpStatus(httpStatus) : classifyTransportError(error) ?? 'network';
  if (!type) return;
  noted.http = {
    type,
    ...(Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599 ? { status: httpStatus } : {}),
  };
}

/** Record the classification of a line a command wrote to stderr. First hit wins. */
export function noteErrorText(text) {
  if (noted.text) return;
  const type = classifyMessage(text);
  if (type) noted.text = { type };
}

/**
 * Name the type outright, for a command whose verdict goes to stdout and so is
 * never classified from stderr. An HTTP or transport failure still wins.
 */
export function noteFailureType(type) {
  noted.text = { type };
}

/**
 * The failure to report for a non-zero exit: the HTTP layer's verdict when it
 * saw one (a real status beats a guess), else the stderr classification, else
 * `unknown`.
 */
export function takeFailure() {
  const out = noted.http ?? noted.text ?? { type: 'unknown' };
  resetFailure();
  return out;
}

/**
 * The exported span status message: fixed words from the closed type, plus the
 * numeric status. Built only from `type`/`status` — no input text — and capped.
 */
export function failureMessage(command, { type, status } = {}) {
  const safeType = ERROR_TYPES.includes(type) ? type : 'unknown';
  const safeCommand = /^[a-z][a-z0-9-]{0,31}$/.test(String(command)) ? command : 'command';
  const http = Number.isInteger(status) ? ` (HTTP ${status})` : '';
  return `${safeCommand} failed: ${safeType}${http}`.slice(0, MAX_FAILURE_MESSAGE_LENGTH);
}
