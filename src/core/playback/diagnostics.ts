/**
 * Playback error presentation + copyable diagnostics (pure, testable).
 *
 * Device failure reports used to show the same wall of text twice: the
 * native side joined every candidate failure into its rejection, then the
 * JS controller appended "Tried: <the same failures>" again. The UI now
 * shows one concise line (concisePlaybackError) and offers the full
 * per-candidate detail behind "Copy diagnostics"
 * (formatPlaybackDiagnostics) — route/client, label, kind, host and the
 * HTTP/error status per attempt, never the signed stream URL itself.
 */

export interface PlaybackAttemptDiagnostic {
  label: string;
  /** Route/client that minted the stream, e.g. 'ios' | 'invidious'. */
  source?: string;
  kind?: string;
  origin?: string;
  /** Stream/manifest carried a PO token (pot routes are tried first;
   *  a pot-less 403 vs a pot 403 point at different causes). */
  hasPotToken?: boolean;
  /** Stream URL; only its host is ever printed (URLs are signed). */
  url?: string;
  error?: string;
}

export interface PlaybackDiagnosticsInput {
  videoId?: string;
  title?: string;
  /** Headline error, if any (de-duplicated before printing). */
  message?: string;
  attempts: PlaybackAttemptDiagnostic[];
  /** Extra context lines (format counts, sources present, …). */
  notes?: string[];
}

/** Extract an HTTP status (or ExoPlayer error code name) from an error. */
export function statusOfError(error: string | undefined): string | undefined {
  if (!error) return undefined;
  const http = error.match(/\bHTTP (\d{3})\b/i)
    ?? error.match(/\bstatus[: ]+(\d{3})\b/i)
    ?? error.match(/\b(403|404|410|429|500|502|503)\b/);
  if (http) return `HTTP ${http[1]}`;
  const code = error.match(/\bERROR_CODE_[A-Z_]+\b/);
  return code?.[0];
}

function hostOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  if (url.startsWith('data:')) return 'data: manifest';
  try { return new URL(url).host; } catch { return undefined; }
}

/**
 * Collapse a duplicated error wall into one copy: drops a trailing
 * "Tried: …" / "Every stream failed. …" restatement when its content is
 * already in the head, and removes exact repeated segments.
 */
export function dedupeErrorText(message: string): string {
  let text = message.replace(/\s+/g, ' ').trim();
  if (!text) return text;
  // "<head>. Tried: <same failures as head>" — the classic double wall.
  const tried = text.match(/^(.*?)\.?\s*Tried:\s*(.+)$/i);
  if (tried) {
    const head = tried[1].trim();
    const tail = tried[2].trim().replace(/\.$/, '');
    const tailParts = tail.split(/;\s*/).filter(Boolean);
    const headLower = head.toLowerCase();
    const duplicated = tailParts.length > 0 && tailParts.every(
      (part) => headLower.includes(part.split(':')[0].trim().toLowerCase())
        && (part.length < 24 || headLower.includes(
          part.slice(0, Math.min(48, part.length)).toLowerCase())));
    if (duplicated) text = head.endsWith('.') ? head : `${head}.`;
  }
  // Exact repeated halves / segments ("X. X." / "X; X").
  const segments = text.split(/(?<=[.;])\s+/).map((s) => s.trim()).filter(Boolean);
  const seen = new Set<string>();
  const unique = segments.filter((segment) => {
    const key = segment.toLowerCase().replace(/[.;]$/, '');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return unique.join(' ');
}

/**
 * One-line, human error for the UI. Keeps the candidate labels that were
 * tried (so the user can see routes were attempted) but never the joined
 * per-candidate failure wall — that lives in the diagnostics copy.
 */
export function concisePlaybackError(
  message: string,
  attempts: PlaybackAttemptDiagnostic[] = [],
): string {
  const deduped = dedupeErrorText(message);
  const labels = [...new Set(attempts.map((a) => a.label).filter(Boolean))];
  const tried = labels.length ? ` Tried: ${labels.join('; ')}.` : '';
  // Already concise (single short sentence, no failure wall): keep it,
  // appending the tried labels only if they are not already named.
  const looksLikeWall = deduped.length > 220
    || (deduped.match(/ERROR_CODE_|HTTP \d{3}/g) ?? []).length > 1
    || /every stream failed\./i.test(deduped) && deduped.length > 140;
  if (!looksLikeWall) {
    if (!labels.length || labels.every((l) => deduped.includes(l))) return deduped;
    return `${deduped.replace(/\.$/, '')}.${tried}`;
  }
  const subject = /track/i.test(deduped) ? 'track'
    : /short/i.test(deduped) ? 'short' : 'video';
  const status = statusOfError(deduped);
  return `Couldn't play this ${subject} — every stream failed`
    + `${status ? ` (${status})` : ''}.${tried}`
    + ' Retry fetches fresh streams.';
}

/** Full copyable diagnostics: one line per candidate attempt. */
export function formatPlaybackDiagnostics(
  input: PlaybackDiagnosticsInput,
): string {
  const lines: string[] = ['Tubora playback diagnostics'];
  if (input.videoId) lines.push(`video: ${input.videoId}`);
  if (input.title) lines.push(`title: ${input.title}`);
  if (input.message) lines.push(`error: ${dedupeErrorText(input.message)}`);
  for (const note of input.notes ?? []) lines.push(note);
  if (input.attempts.length) {
    lines.push('attempts:');
    input.attempts.forEach((attempt, i) => {
      const bits = [
        `${i + 1}. ${attempt.label}`,
        `route=${attempt.source ?? 'unknown'}`,
        attempt.kind ? `kind=${attempt.kind}` : null,
        attempt.origin ? `origin=${attempt.origin}` : null,
        attempt.hasPotToken !== undefined
          ? `pot=${attempt.hasPotToken ? 'yes' : 'no'}` : null,
        hostOf(attempt.url) ? `host=${hostOf(attempt.url)}` : null,
        statusOfError(attempt.error)
          ? `status=${statusOfError(attempt.error)}` : null,
        attempt.error ? `error=${dedupeErrorText(attempt.error)}` : 'not tried / no error recorded',
      ].filter(Boolean);
      lines.push(`- ${bits.join(' · ')}`);
    });
  } else {
    lines.push('attempts: none (no playable candidate was built)');
  }
  return lines.join('\n');
}

export interface ClipboardLike {
  writeText(text: string): Promise<void>;
}

/**
 * Copy text, preferring the async Clipboard API and falling back to a
 * hidden textarea + execCommand (older WebViews). Returns success.
 * `clipboard`/`doc` are injectable for tests.
 */
export async function copyTextToClipboard(
  text: string,
  opts: { clipboard?: ClipboardLike | null; doc?: Document | null } = {},
): Promise<boolean> {
  const clipboard = opts.clipboard !== undefined ? opts.clipboard
    : (typeof navigator !== 'undefined' ? navigator.clipboard : null);
  if (clipboard?.writeText) {
    try {
      await clipboard.writeText(text);
      return true;
    } catch { /* fall through to textarea */ }
  }
  const doc = opts.doc !== undefined ? opts.doc
    : (typeof document !== 'undefined' ? document : null);
  if (!doc?.body) return false;
  const textarea = doc.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', '');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  doc.body.appendChild(textarea);
  try {
    textarea.select();
    return doc.execCommand('copy');
  } catch {
    return false;
  } finally {
    textarea.remove();
  }
}
