package io.tubora.nativeplayer;

import android.net.Uri;
import androidx.media3.common.C;
import androidx.media3.datasource.BaseDataSource;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DataSpec;
import androidx.media3.datasource.HttpDataSource;
import java.io.IOException;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * DataSource wrapper that bounds every upstream request to a
 * {@link #CHUNK_SIZE_BYTES} range, reopening sequentially at
 * {@code offset + bytesRead} when a chunk is exhausted.
 *
 * Why: pot-less googlevideo URLs (iOS-client adaptive formats) answer
 * 403 to open-ended ({@code Range: bytes=0-}, ExoPlayer's progressive
 * default), missing, or large ranges, but serve bounded ranges fine
 * (verified live 2026-12-11: itag 140 {@code bytes=0-1023} and
 * {@code bytes=0-1048575} -> 206; {@code bytes=0-}, no Range, and
 * {@code bytes=0-10485759} -> 403; UA/Origin/Referer irrelevant).
 * Pot-bearing URLs serve any range, so bounding is harmless for them.
 * 512KiB stays safely under the observed threshold while adding at
 * most one request per ~32s of 128kbps audio.
 *
 * Semantics preserved for the extractor above:
 * - Seeking: {@link #open} starts at the DataSpec's arbitrary position;
 *   each chunk is a subrange DataSpec (same uri/headers/flags/custom
 *   data, position/length narrowed), so per-candidate headers and
 *   redirects behave exactly as the wrapped factory's would.
 * - Length: open() returns the requested length when set (capped by
 *   any inferred total), else the remaining length inferred from
 *   Content-Range total, a full-body Content-Length, or the
 *   googlevideo {@code clen} query param, else {@link C#LENGTH_UNSET}.
 *   A short chunk alone does NOT prove EOF (a server may cap range
 *   size below the request); EOF is proven by an inferred total that
 *   ends inside the chunk, an empty chunk, or a 416 on reopen.
 * - EOF: a chunk that ends cleanly reopens the next; a 416 or empty
 *   chunk on reopen (file size an exact chunk multiple, unknown total)
 *   is EOF, not an error. Premature EOF with a known remaining length
 *   resumes at the current offset, capped at
 *   {@link #MAX_ZERO_PROGRESS_REOPENS} zero-progress attempts.
 * - Errors: any other upstream failure (403 included) propagates
 *   immediately and sticks — no reopen loop — so the candidate
 *   fallthrough in {@link NativePlayerService} moves to the next route.
 * - Alignment: every HTTP chunk response is verified before any byte
 *   is delivered. A Content-Range whose start differs from the
 *   requested position (or that is malformed / past the total) throws
 *   — delivering those bytes would feed the extractor misaligned data
 *   (parser "atom" errors). A response with no Content-Range to a
 *   position&gt;0 request is treated as a 200 full body: the upstream
 *   DefaultHttpDataSource skips {@code position} bytes, which only
 *   lands correctly if the body really starts at byte 0, so it is
 *   accepted only when Content-Length equals the independently
 *   inferred total (googlevideo {@code clen}) and the returned length
 *   equals {@code min(chunkLength, total - position)}; otherwise it
 *   throws as a clean candidate failure instead of corrupting the
 *   stream. {@link #lastChunkDiagnostic()} keeps the most recent
 *   chunk's request/response facts (no URLs) for error messages.
 * - Transfer listener: one logical transfer per open()/close() pair;
 *   internal chunk reopens do not emit extra transfer events, and the
 *   upstream instances get no listener (no double counting).
 *
 * Applied to progressive/audio candidates (and generated data: DASH,
 * whose single segment is the whole adaptive file); HLS/route-DASH
 * segment fetching keeps the normal factory — segments are already
 * bounded. The pure arithmetic mirrors the unit-tested TS helpers in
 * src/core/playback/nativePlayer.ts (chunkedRangeLength /
 * contentRangeTotal / chunkedLogicalLength); keep them in sync.
 */
public final class ChunkedHttpDataSource extends BaseDataSource {

    /** Bounded range size: 512KiB (see class doc for the 403 evidence). */
    static final long CHUNK_SIZE_BYTES = 512L * 1024L;
    /** Cap on resume attempts after premature EOF with zero progress. */
    static final int MAX_ZERO_PROGRESS_REOPENS = 3;
    /** Safety bound on the read() reopen loop. */
    private static final int MAX_READ_LOOP_ITERATIONS = 8;

    private static final Pattern CONTENT_RANGE =
        Pattern.compile("bytes\\s+(\\d+)-(\\d+)/(\\d+|\\*)",
            Pattern.CASE_INSENSITIVE);

    /** Most recent chunk request/response facts, for diagnostics.
     *  Static: chunk instances are per-candidate/per-track, but the
     *  failure that matters is whichever chunk last misbehaved.
     *  Never contains URLs/tokens. */
    private static volatile String lastChunkDiagnostic = "no chunk opened yet";

    static String lastChunkDiagnostic() {
        return lastChunkDiagnostic;
    }

    private final DataSource.Factory upstreamFactory;
    private final long chunkSizeBytes;

    private DataSpec spec;
    private DataSource upstream;
    private boolean opened;
    private boolean eof;
    /** Sticky upstream failure: rethrown by later reads, never retried. */
    private IOException failure;
    /** Absolute offset of the next byte to deliver. */
    private long position;
    /** Bytes left in the logical read; C.LENGTH_UNSET when unknown. */
    private long logicalRemaining = C.LENGTH_UNSET;
    /** Bytes left in the current chunk response. */
    private long chunkRemaining;
    /** Bytes delivered from the current chunk (progress detection). */
    private long chunkBytesRead;
    private int consecutiveZeroProgressReopens;

    ChunkedHttpDataSource(DataSource.Factory upstreamFactory) {
        this(upstreamFactory, CHUNK_SIZE_BYTES);
    }

    ChunkedHttpDataSource(DataSource.Factory upstreamFactory, long chunkSizeBytes) {
        super(/* isNetwork= */ true);
        this.upstreamFactory = upstreamFactory;
        this.chunkSizeBytes = chunkSizeBytes;
    }

    /** Factory wrapping another factory (e.g. DefaultDataSource.Factory
     *  over a per-candidate DefaultHttpDataSource.Factory). */
    public static final class Factory implements DataSource.Factory {
        private final DataSource.Factory upstreamFactory;

        public Factory(DataSource.Factory upstreamFactory) {
            this.upstreamFactory = upstreamFactory;
        }

        @Override
        public DataSource createDataSource() {
            return new ChunkedHttpDataSource(upstreamFactory);
        }
    }

    // ---- pure chunk arithmetic (mirrors nativePlayer.ts) ---------------------

    /** Length of one bounded request for a logical read of
     *  {@code requestedLength} bytes (C.LENGTH_UNSET = open-ended). */
    static long chunkLengthFor(long requestedLength, long chunkSizeBytes) {
        return requestedLength < 0
            ? chunkSizeBytes
            : Math.min(chunkSizeBytes, requestedLength);
    }

    /** Parsed Content-Range: {@code bytes start-end/total} with
     *  {@code total} null for {@code *}. */
    static final class ContentRange {
        final long start;
        final long end;
        final Long total;

        ContentRange(long start, long end, Long total) {
            this.start = start;
            this.end = end;
            this.total = total;
        }
    }

    /** Raw Content-Range header value, or null when absent. */
    private static String contentRangeHeader(
        Map<String, List<String>> headers
    ) {
        if (headers == null) {
            return null;
        }
        for (Map.Entry<String, List<String>> entry : headers.entrySet()) {
            if (entry.getKey() == null
                || !"Content-Range".equalsIgnoreCase(entry.getKey())
                || entry.getValue() == null) {
                continue;
            }
            for (String value : entry.getValue()) {
                if (value != null && !value.trim().isEmpty()) {
                    return value.trim();
                }
            }
        }
        return null;
    }

    /** Parse a Content-Range header value; null when malformed. */
    static ContentRange parseContentRange(String value) {
        if (value == null) {
            return null;
        }
        Matcher matcher = CONTENT_RANGE.matcher(value.trim());
        if (!matcher.matches()) {
            return null;
        }
        try {
            long start = Long.parseLong(matcher.group(1));
            long end = Long.parseLong(matcher.group(2));
            Long total = "*".equals(matcher.group(3))
                ? null : Long.parseLong(matcher.group(3));
            return new ContentRange(start, end, total);
        } catch (NumberFormatException ignored) {
            return null;
        }
    }

    /** Total resource length from response headers' Content-Range, or
     *  null when absent or {@code *}. Header names are case-insensitive. */
    static Long contentRangeTotal(Map<String, List<String>> headers) {
        ContentRange range = parseContentRange(contentRangeHeader(headers));
        return range != null ? range.total : null;
    }

    /** googlevideo {@code clen} query param (independent total), or null. */
    private Long clenTotal() {
        if (spec == null || spec.uri == null) {
            return null;
        }
        try {
            String clen = spec.uri.getQueryParameter("clen");
            return clen != null ? Long.parseLong(clen) : null;
        } catch (RuntimeException ignored) {
            // Opaque URI / non-numeric clen: no inference.
            return null;
        }
    }

    // ---- DataSource ------------------------------------------------------------

    @Override
    public long open(DataSpec dataSpec) throws IOException {
        if (opened) {
            close();
        }
        spec = dataSpec;
        position = dataSpec.position;
        logicalRemaining = C.LENGTH_UNSET;
        chunkRemaining = 0;
        chunkBytesRead = 0;
        consecutiveZeroProgressReopens = 0;
        eof = false;
        failure = null;
        transferInitializing(dataSpec);
        try {
            openChunk(/* initial= */ true);
        } catch (IOException | RuntimeException e) {
            closeUpstreamQuietly();
            spec = null;
            throw e;
        }
        opened = true;
        transferStarted(dataSpec);
        return logicalRemaining;
    }

    @Override
    public int read(byte[] buffer, int offset, int length) throws IOException {
        if (failure != null) {
            throw failure;
        }
        if (!opened) {
            throw new IOException("ChunkedHttpDataSource read before open");
        }
        if (length == 0) {
            return 0;
        }
        for (int iteration = 0; iteration < MAX_READ_LOOP_ITERATIONS; iteration++) {
            if (eof || logicalRemaining == 0) {
                return C.RESULT_END_OF_INPUT;
            }
            if (chunkRemaining == 0) {
                // Clean chunk EOF with (possibly) more to come: reopen
                // sequentially at the current offset. A 416/empty chunk
                // there is real EOF (openChunk sets eof); a 403
                // propagates as candidate failure, never a retry loop.
                closeUpstreamQuietly();
                try {
                    openChunk(/* initial= */ false);
                } catch (IOException e) {
                    failure = e;
                    throw e;
                }
                if (eof || chunkRemaining == 0) {
                    return C.RESULT_END_OF_INPUT;
                }
                continue;
            }
            long maxRead = chunkRemaining;
            if (logicalRemaining >= 0) {
                maxRead = Math.min(maxRead, logicalRemaining);
            }
            int toRead = (int) Math.min(length, maxRead);
            int read;
            try {
                read = upstream.read(buffer, offset, toRead);
            } catch (IOException e) {
                failure = e;
                throw e;
            }
            if (read == C.RESULT_END_OF_INPUT) {
                boolean madeProgressInChunk = chunkBytesRead > 0;
                chunkRemaining = 0;
                closeUpstreamQuietly();
                if (!madeProgressInChunk) {
                    if (logicalRemaining < 0) {
                        // Unknown total and the server closed the chunk
                        // early: that is the end of the resource.
                        eof = true;
                        logicalRemaining = 0;
                        return C.RESULT_END_OF_INPUT;
                    }
                    consecutiveZeroProgressReopens++;
                    if (consecutiveZeroProgressReopens > MAX_ZERO_PROGRESS_REOPENS) {
                        failure = new IOException(
                            "Stream ended prematurely at byte " + position
                                + " with " + logicalRemaining + " bytes remaining");
                        throw failure;
                    }
                    // Resume at the same offset (capped above).
                }
                // Progress was made in this chunk (or a capped resume is
                // allowed): loop reopens the next chunk at `position`.
                continue;
            }
            if (read > 0) {
                position += read;
                chunkRemaining -= read;
                chunkBytesRead += read;
                if (logicalRemaining > 0) {
                    logicalRemaining -= read;
                }
                consecutiveZeroProgressReopens = 0;
                bytesTransferred(read);
                return read;
            }
            // Upstream returned 0 for a non-empty request: do not spin.
            return 0;
        }
        // Reopen loop made no progress within the safety bound.
        failure = new IOException(
            "Chunked read made no progress at byte " + position);
        throw failure;
    }

    @Override
    public Uri getUri() {
        if (upstream != null) {
            Uri uri = upstream.getUri();
            if (uri != null) {
                return uri;
            }
        }
        return spec != null ? spec.uri : null;
    }

    @Override
    public Map<String, List<String>> getResponseHeaders() {
        return upstream != null
            ? upstream.getResponseHeaders()
            : Collections.emptyMap();
    }

    @Override
    public void close() throws IOException {
        closeUpstreamQuietly();
        spec = null;
        failure = null;
        eof = false;
        logicalRemaining = C.LENGTH_UNSET;
        chunkRemaining = 0;
        chunkBytesRead = 0;
        if (opened) {
            opened = false;
            transferEnded();
        }
    }

    // ---- chunk plumbing ----------------------------------------------------------

    /**
     * Open one bounded chunk at {@link #position}. On the initial open
     * this also settles {@link #logicalRemaining}. A 416 or empty
     * chunk on reopen is EOF. Every other failure propagates.
     */
    private void openChunk(boolean initial) throws IOException {
        long want = initial ? spec.length : logicalRemaining;
        long chunkLength = chunkLengthFor(want, chunkSizeBytes);
        if (chunkLength == 0) {
            eof = true;
            logicalRemaining = 0;
            chunkRemaining = 0;
            return;
        }
        // buildUpon preserves uri/headers/flags/custom data (and any
        // fields added by newer Media3); only the range narrows.
        DataSpec chunkSpec = spec.buildUpon()
            .setPosition(position)
            .setLength(chunkLength)
            .build();
        upstream = upstreamFactory.createDataSource();
        long returned;
        try {
            returned = upstream.open(chunkSpec);
        } catch (HttpDataSource.InvalidResponseCodeException e) {
            lastChunkDiagnostic = "chunk pos=" + position
                + " len=" + chunkLength + " http=" + e.responseCode;
            closeUpstreamQuietly();
            if (!initial && e.responseCode == 416) {
                // Range starts at/past EOF (unknown total, exact chunk
                // multiple): end of input, not a candidate failure.
                eof = true;
                logicalRemaining = 0;
                chunkRemaining = 0;
                return;
            }
            throw e;
        } catch (IOException | RuntimeException e) {
            lastChunkDiagnostic = "chunk pos=" + position
                + " len=" + chunkLength + " open failed: "
                + e.getClass().getSimpleName();
            closeUpstreamQuietly();
            throw e;
        }
        chunkBytesRead = 0;
        chunkRemaining = returned < 0
            ? chunkLength
            : Math.min(returned, chunkLength);
        // Non-HTTP schemes (data: DASH manifest, file:, content:) are
        // not range resources: a short return IS the whole resource.
        // Without this, reading the manifest to its end left
        // logicalRemaining unset, the next read reopened past EOF,
        // and the data-scheme source threw — surfacing as
        // ERROR_CODE_IO_UNSPECIFIED for the whole candidate.
        String scheme = spec != null && spec.uri != null
            ? spec.uri.getScheme() : null;
        boolean httpScheme = "http".equals(scheme) || "https".equals(scheme);
        if (httpScheme) {
            // Verify alignment before a single byte is delivered; a
            // mismatch throws and the candidate falls through cleanly
            // instead of feeding the extractor shifted bytes.
            try {
                validateChunkAlignment(chunkLength, returned);
            } catch (IOException e) {
                closeUpstreamQuietly();
                throw e;
            }
        } else {
            lastChunkDiagnostic = "chunk pos=" + position
                + " len=" + chunkLength + " returned=" + returned
                + " scheme=" + scheme;
        }
        if (!httpScheme && returned >= 0 && returned <= chunkLength) {
            if (initial) {
                logicalRemaining = returned;
            }
        }
        if (returned == 0) {
            eof = true;
            logicalRemaining = 0;
            return;
        }
        // A short chunk (returned < chunkLength) is not by itself EOF:
        // the server may cap range size, or the range may be truncated
        // by EOF. Only an inferred total distinguishes them; without
        // one, keep the requested/unknown logical length and let the
        // next reopen discover EOF (416/empty) if that is what it was.
        Long inferred = inferredRemaining(returned);
        if (initial && logicalRemaining == C.LENGTH_UNSET) {
            if (spec.length >= 0) {
                logicalRemaining = inferred != null
                    ? Math.min(spec.length, inferred)
                    : spec.length;
            } else {
                logicalRemaining = inferred != null
                    ? inferred
                    : C.LENGTH_UNSET;
            }
        } else if (logicalRemaining < 0 && inferred != null) {
            // Learn the total late if this chunk's headers reveal it.
            logicalRemaining = inferred;
        }
    }

    /**
     * Verify the just-opened HTTP chunk really starts at
     * {@link #position}; throw {@link IOException} (clean candidate
     * failure) on any doubt. Also caps {@link #chunkRemaining} to the
     * actual Content-Range length when the server served a shorter
     * range than requested, so the next chunk reopens cleanly instead
     * of hitting a premature EOF. Records
     * {@link #lastChunkDiagnostic} either way.
     */
    private void validateChunkAlignment(long chunkLength, long returned)
        throws IOException {
        Map<String, List<String>> headers = upstream != null
            ? upstream.getResponseHeaders()
            : null;
        String rawRange = contentRangeHeader(headers);
        Long contentLength = headers != null
            ? headerLong(headers, "Content-Length") : null;
        Long clen = clenTotal();
        String diagnostic = "chunk pos=" + position
            + " len=" + chunkLength
            + " returned=" + returned
            + " contentRange=" + (rawRange != null ? rawRange : "none")
            + " contentLength=" + contentLength
            + " clen=" + clen;
        lastChunkDiagnostic = diagnostic;
        if (rawRange != null) {
            ContentRange range = parseContentRange(rawRange);
            if (range == null) {
                throw new IOException(
                    "Chunk misalignment at byte " + position
                        + ": malformed Content-Range '" + rawRange + "'");
            }
            if (range.start != position) {
                throw new IOException(
                    "Chunk misalignment at byte " + position
                        + ": Content-Range start " + range.start
                        + " != requested " + position
                        + " (" + diagnostic + ")");
            }
            if (range.end < range.start
                || (range.total != null
                    && (range.end >= range.total
                        || range.total <= position))) {
                throw new IOException(
                    "Chunk misalignment at byte " + position
                        + ": impossible Content-Range '" + rawRange + "'");
            }
            long rangeLength = range.end - range.start + 1;
            if (rangeLength < chunkRemaining) {
                chunkRemaining = rangeLength;
            }
            return;
        }
        // No Content-Range: a 206 must carry one, so this is a 200
        // full body (range ignored). At position 0 that is aligned by
        // definition. Beyond 0 the upstream DefaultHttpDataSource has
        // already skipped `position` bytes, which is only correct if
        // the body truly starts at byte 0 — accept solely when that
        // is provable: Content-Length equals the independently
        // inferred total (clen) and the returned length is exactly
        // what remains of that total, capped by the chunk request.
        // Anything else (including no clen to check against) may be a
        // body that actually starts at `position`, where the skip
        // landed mid-stream: fail the candidate, never deliver it.
        if (position == 0 || returned == 0) {
            return;
        }
        long expectedReturned = clen != null
            ? Math.min(chunkLength, clen - position)
            : -1;
        if (clen == null || contentLength == null
            || contentLength.longValue() != clen.longValue()
            || returned != expectedReturned) {
            throw new IOException(
                "Chunk misalignment at byte " + position
                    + ": 200 response without Content-Range cannot be"
                    + " verified against total (expected returned="
                    + expectedReturned + ", " + diagnostic + ")");
        }
    }

    /**
     * Remaining length inferred from the just-opened chunk, or null:
     * Content-Range total, else the googlevideo {@code clen} query
     * param, else — only when there is no Content-Range, i.e. a 200
     * full body — Content-Length (the whole resource). A 206
     * Content-Length is just the range length, never the total.
     * Inferences smaller than the chunk just served are stale and
     * ignored.
     */
    private Long inferredRemaining(long returned) {
        Map<String, List<String>> headers = upstream != null
            ? upstream.getResponseHeaders()
            : null;
        Long total = contentRangeTotal(headers);
        if (total == null) {
            total = clenTotal();
        }
        if (total == null && headers != null
            && contentRangeHeader(headers) == null) {
            total = headerLong(headers, "Content-Length");
        }
        if (total == null) {
            return null;
        }
        long remaining = total - position;
        if (remaining < 0 || (returned >= 0 && remaining < returned)) {
            return null;
        }
        return remaining;
    }

    private static Long headerLong(
        Map<String, List<String>> headers, String name
    ) {
        for (Map.Entry<String, List<String>> entry : headers.entrySet()) {
            if (entry.getKey() == null
                || !name.equalsIgnoreCase(entry.getKey())
                || entry.getValue() == null) {
                continue;
            }
            for (String value : entry.getValue()) {
                try {
                    return Long.parseLong(value.trim());
                } catch (RuntimeException ignored) {
                    return null;
                }
            }
        }
        return null;
    }

    private void closeUpstreamQuietly() {
        if (upstream != null) {
            try {
                upstream.close();
            } catch (Exception ignored) {
                // Closing a spent chunk must never mask playback.
            }
            upstream = null;
        }
    }
}
