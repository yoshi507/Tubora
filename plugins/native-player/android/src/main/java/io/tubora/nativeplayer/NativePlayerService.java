package io.tubora.nativeplayer;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import androidx.media3.common.AudioAttributes;
import androidx.media3.common.C;
import androidx.media3.common.ForwardingPlayer;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MediaMetadata;
import androidx.media3.common.MimeTypes;
import androidx.media3.common.PlaybackException;
import androidx.media3.common.Player;
import androidx.media3.common.VideoSize;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DefaultDataSource;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.exoplayer.source.MediaSource;
import androidx.media3.exoplayer.source.MergingMediaSource;
import androidx.media3.exoplayer.source.ProgressiveMediaSource;
import androidx.media3.exoplayer.dash.DashMediaSource;
import androidx.media3.exoplayer.dash.DefaultDashChunkSource;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.trackselection.DefaultTrackSelector;
import androidx.media3.session.MediaSession;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Foreground service (type mediaPlayback) hosting the Media3 ExoPlayer.
 *
 * Playback lives here, not in the WebView: googlevideo streams that fail in
 * a WebView (CORS, codec, PO-token 403s on fetch-based loaders) play through
 * ExoPlayer's native HTTP stack instead. The plugin class owns the video
 * overlay view; this service owns the player, the Media3 {@link MediaSession}
 * (lock-screen / headset controls), the media notification, and candidate
 * fallthrough: on a player error or a stall it walks to the next candidate
 * URL, preserving position, and only reports failure once every candidate
 * has failed.
 *
 * All player access happens on the main thread (ExoPlayer's application
 * looper); the plugin posts its calls there.
 */
public class NativePlayerService extends Service {

    static final String ACTION_LOAD = "io.tubora.nativeplayer.action.LOAD";
    static final String ACTION_STOP = "io.tubora.nativeplayer.action.STOP";
    private static final String ACTION_PLAY = "io.tubora.nativeplayer.action.PLAY";
    private static final String ACTION_PAUSE = "io.tubora.nativeplayer.action.PAUSE";
    private static final String ACTION_NEXT = "io.tubora.nativeplayer.action.NEXT";
    private static final String ACTION_PREVIOUS = "io.tubora.nativeplayer.action.PREVIOUS";
    static final String EXTRA_LOAD_JSON = "loadJson";
    static final String EXTRA_GENERATION = "generation";

    private static final int NOTIFICATION_ID = 0x7B0B;
    private static final String CHANNEL_ID = "tubora_native_playback";
    private static final int MAX_ARTWORK_PX = 512;
    /** A candidate that has not reached READY in this long is a stall. */
    private static final long LOAD_STALL_TIMEOUT_MS = 15_000;
    /** Continuous mid-playback buffering longer than this falls through. */
    private static final long BUFFERING_STALL_TIMEOUT_MS = 20_000;
    private static final long TICK_MS = 500;
    // Default UA when a candidate carries no headers of its own. Candidates
    // minted by another client (e.g. iOS) carry that client's UA in their
    // per-candidate headers, applied in tryCandidate().
    private static final String USER_AGENT =
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 "
            + "(KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36";

    private static volatile NativePlayerService instance;

    static NativePlayerService getInstance() {
        return instance;
    }

    /** One stream route to try, in order. */
    static final class Candidate {
        final String url;
        final String kind; // hls | dash | progressive | audio | merged
        /** Audio track for kind=merged (adaptive pair), else null. */
        final String audioUrl;
        final String label;
        /** Route/client that minted the URL (diagnostics). */
        final String source;
        /** Per-candidate request headers (allowlisted, may be empty). */
        final Map<String, String> headers;

        Candidate(
            String url, String kind, String label, String source,
            Map<String, String> headers
        ) {
            this(url, kind, label, source, headers, null);
        }

        Candidate(
            String url, String kind, String label, String source,
            Map<String, String> headers, String audioUrl
        ) {
            this.url = url;
            this.kind = kind;
            this.audioUrl = audioUrl;
            this.label = label;
            this.source = source;
            this.headers = headers;
        }
    }

    /**
     * Parse a candidate's headers object, keeping only headers a stream
     * route legitimately needs. Anything else from JS is dropped rather
     * than forwarded to googlevideo/instance hosts.
     */
    private static Map<String, String> parseHeaders(JSONObject item) {
        Map<String, String> headers = new HashMap<>();
        JSONObject raw = item.optJSONObject("headers");
        if (raw == null) {
            return headers;
        }
        Iterator<String> keys = raw.keys();
        while (keys.hasNext()) {
            String key = keys.next();
            String value = raw.optString(key, "");
            if (value.isEmpty()) {
                continue;
            }
            switch (key.toLowerCase(java.util.Locale.ROOT)) {
                case "user-agent":
                    headers.put("User-Agent", value);
                    break;
                case "referer":
                    headers.put("Referer", value);
                    break;
                case "origin":
                    headers.put("Origin", value);
                    break;
                case "accept-language":
                    headers.put("Accept-Language", value);
                    break;
                default:
                    break;
            }
        }
        return headers;
    }

    /** Parsed `load()` payload (shared by the direct and intent paths). */
    static final class LoadRequest {
        List<Candidate> candidates = new ArrayList<>();
        long startPositionMs;
        boolean autoplay = true;
        boolean audioOnly;
        boolean loop;
        String title = "Tubora";
        String artist = "";
        String artworkUrl;
    }

    static LoadRequest parseLoadRequest(JSONObject data) throws JSONException {
        LoadRequest request = new LoadRequest();
        JSONArray array = data.optJSONArray("candidates");
        if (array != null) {
            for (int i = 0; i < array.length(); i++) {
                JSONObject item = array.optJSONObject(i);
                if (item == null) {
                    continue;
                }
                String url = item.optString("url", "");
                if (url.isEmpty()) {
                    continue;
                }
                String kind = item.optString("kind", "progressive");
                String label = item.optString("label", kind);
                String source = item.optString("source", "");
                String audioUrl = item.optString("audioUrl", "");
                request.candidates.add(new Candidate(
                    url, kind, label, source, parseHeaders(item),
                    audioUrl.isEmpty() ? null : audioUrl));
            }
        }
        request.startPositionMs = Math.max(0, data.optLong("startPositionMs", 0));
        request.autoplay = data.optBoolean("autoplay", true);
        request.audioOnly = data.optBoolean("audioOnly", false);
        request.loop = data.optBoolean("loop", false);
        String title = data.optString("title", "");
        request.title = title.isEmpty() ? "Tubora" : title;
        request.artist = data.optString("artist", "");
        String artworkUrl = data.optString("artworkUrl", "");
        request.artworkUrl = artworkUrl.isEmpty() ? null : artworkUrl;
        return request;
    }

    /** Point-in-time player state for `getState()`. */
    static final class Snapshot {
        String state = "idle";
        long positionMs;
        long durationMs;
        int candidateIndex = -1;
        String error;
        boolean muted;
        float volume = 1f;
        float rate = 1f;
    }

    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService artworkExecutor = Executors.newSingleThreadExecutor();

    private ExoPlayer player;
    private DefaultTrackSelector trackSelector;
    private MediaSession mediaSession;
    private NotificationManager notificationManager;
    private boolean foregroundStarted;

    private List<Candidate> candidates = new ArrayList<>();
    private int candidateIndex = -1;
    private int loadGeneration;
    private boolean loadPending;
    private boolean handlingFailure;
    private boolean audioOnly;
    private boolean loop;
    private long startPositionMs;
    private long preservedPositionMs;
    private long candidateStartedAtMs;
    private long bufferingSinceMs;
    private String title = "Tubora";
    private String artist = "";
    private String artworkUrl;
    private Bitmap artwork;
    private String stateOverride; // "error" after every candidate failed
    private String lastError;
    private final List<String> failures = new ArrayList<>();
    private boolean muted;
    private float volume = 1f;

    private final Player.Listener playerListener = new Player.Listener() {
        @Override
        public void onPlaybackStateChanged(int playbackState) {
            if (playbackState == Player.STATE_BUFFERING) {
                if (bufferingSinceMs == 0) {
                    bufferingSinceMs = System.currentTimeMillis();
                }
            } else {
                bufferingSinceMs = 0;
            }
            if (playbackState == Player.STATE_READY) {
                onCandidateReady();
            }
            emitState();
            updateNotification();
        }

        @Override
        public void onIsPlayingChanged(boolean isPlaying) {
            emitState();
            updateNotification();
        }

        @Override
        public void onPlayerError(PlaybackException error) {
            failCurrentCandidate(describeError(error));
        }

        @Override
        public void onRenderedFirstFrame() {
            // JS uses this to drop posters/spinners only once real
            // pixels are on screen (READY can precede first frame).
            VideoSize size =
                player != null ? player.getVideoSize() : null;
            TuboraNativePlayerPlugin.dispatchFirstFrame(
                candidateIndex,
                player != null
                    ? Math.max(0, player.getCurrentPosition()) : 0,
                size != null ? size.width : 0,
                size != null ? size.height : 0);
        }

        @Override
        public void onPositionDiscontinuity(
            Player.PositionInfo oldPosition,
            Player.PositionInfo newPosition,
            int reason
        ) {
            emitState();
        }

        @Override
        public void onPlaybackParametersChanged(
            androidx.media3.common.PlaybackParameters playbackParameters
        ) {
            emitState();
        }
    };

    /**
     * Player exposed to the MediaSession. Play/pause/seek act natively and
     * are mirrored to JS; next/previous cannot act natively (single media
     * item, the queue lives in JS) so they only emit `mediaAction` events.
     */
    private final class SessionPlayer extends ForwardingPlayer {
        SessionPlayer(Player player) {
            super(player);
        }

        @Override
        public Player.Commands getAvailableCommands() {
            return super.getAvailableCommands().buildUpon()
                .add(Player.COMMAND_SEEK_TO_NEXT)
                .add(Player.COMMAND_SEEK_TO_PREVIOUS)
                .add(Player.COMMAND_STOP)
                .build();
        }

        @Override
        public void play() {
            playInternal();
            TuboraNativePlayerPlugin.dispatchMediaAction("play", null);
        }

        @Override
        public void pause() {
            pauseInternal();
            TuboraNativePlayerPlugin.dispatchMediaAction("pause", null);
        }

        @Override
        public void seekTo(long positionMs) {
            seekInternal(positionMs);
            TuboraNativePlayerPlugin.dispatchMediaAction("seek", Math.max(0, positionMs));
        }

        @Override
        public void seekToNext() {
            TuboraNativePlayerPlugin.dispatchMediaAction("next", null);
        }

        @Override
        public void seekToPrevious() {
            TuboraNativePlayerPlugin.dispatchMediaAction("previous", null);
        }

        @Override
        public void seekToNextMediaItem() {
            TuboraNativePlayerPlugin.dispatchMediaAction("next", null);
        }

        @Override
        public void seekToPreviousMediaItem() {
            TuboraNativePlayerPlugin.dispatchMediaAction("previous", null);
        }

        @Override
        public boolean isCommandAvailable(int command) {
            // The delegate has a single item, so it reports next/previous
            // unavailable; the queue in JS makes them available.
            return command == Player.COMMAND_SEEK_TO_NEXT
                || command == Player.COMMAND_SEEK_TO_PREVIOUS
                || command == Player.COMMAND_STOP
                || super.isCommandAvailable(command);
        }

        @Override
        public void stop() {
            TuboraNativePlayerPlugin.dispatchMediaAction("stop", null);
            shutdown();
        }
    }

    /** 500ms heartbeat: position updates while playing + stall detection. */
    private final Runnable tick = new Runnable() {
        @Override
        public void run() {
            if (player != null && candidateIndex >= 0 && stateOverride == null) {
                checkStall();
                if (player.isPlaying()) {
                    emitState();
                }
            }
            mainHandler.postDelayed(this, TICK_MS);
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        instance = this;
        notificationManager =
            (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        createChannel();

        trackSelector = new DefaultTrackSelector(this);
        DefaultHttpDataSource.Factory httpFactory = new DefaultHttpDataSource.Factory()
            .setUserAgent(USER_AGENT)
            .setAllowCrossProtocolRedirects(true)
            .setConnectTimeoutMs(15_000)
            .setReadTimeoutMs(15_000);
        DefaultMediaSourceFactory mediaSourceFactory =
            new DefaultMediaSourceFactory(this)
                .setDataSourceFactory(new DefaultDataSource.Factory(this, httpFactory));

        player = new ExoPlayer.Builder(this)
            .setTrackSelector(trackSelector)
            .setMediaSourceFactory(mediaSourceFactory)
            .setAudioAttributes(audioAttributes(false), true)
            .setHandleAudioBecomingNoisy(true)
            .build();
        // Keep the CPU/network awake for screen-off playback; the
        // foreground service alone does not stop Wi-Fi sleep drops.
        player.setWakeMode(C.WAKE_MODE_NETWORK);
        player.addListener(playerListener);

        mediaSession = new MediaSession.Builder(this, new SessionPlayer(player))
            .setId("TuboraNativePlayer")
            .build();

        mainHandler.postDelayed(tick, TICK_MS);
        TuboraNativePlayerPlugin.dispatchServiceReady();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        // Every startForegroundService() must be answered promptly, whatever
        // the command, so (re)enter foreground before doing anything else.
        startForegroundCompat(buildNotification());
        String action = intent != null ? intent.getAction() : null;
        if (ACTION_STOP.equals(action)) {
            shutdown();
        } else if (ACTION_PLAY.equals(action)) {
            playInternal();
            TuboraNativePlayerPlugin.dispatchMediaAction("play", null);
            updateNotification();
        } else if (ACTION_PAUSE.equals(action)) {
            pauseInternal();
            TuboraNativePlayerPlugin.dispatchMediaAction("pause", null);
            updateNotification();
        } else if (ACTION_NEXT.equals(action)) {
            TuboraNativePlayerPlugin.dispatchMediaAction("next", null);
        } else if (ACTION_PREVIOUS.equals(action)) {
            TuboraNativePlayerPlugin.dispatchMediaAction("previous", null);
        } else if (ACTION_LOAD.equals(action) && intent.hasExtra(EXTRA_LOAD_JSON)) {
            int generation = intent.getIntExtra(EXTRA_GENERATION, 0);
            try {
                LoadRequest request =
                    parseLoadRequest(new JSONObject(intent.getStringExtra(EXTRA_LOAD_JSON)));
                loadInternal(request, generation);
            } catch (JSONException e) {
                TuboraNativePlayerPlugin.dispatchLoadResult(
                    generation, false, snapshot(), "Invalid load payload: " + e.getMessage());
            }
        }
        // Process death loses the player anyway; JS reloads on next launch.
        return START_NOT_STICKY;
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        // Swiped away from recents: stop rather than play on invisibly.
        shutdown();
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        mainHandler.removeCallbacks(tick);
        if (mediaSession != null) {
            mediaSession.release();
            mediaSession = null;
        }
        if (player != null) {
            player.removeListener(playerListener);
            player.release();
            player = null;
        }
        artworkExecutor.shutdownNow();
        if (instance == this) {
            instance = null;
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    // ---- plugin-facing API (main thread) -------------------------------------

    ExoPlayer getPlayer() {
        return player;
    }

    boolean isAudioOnly() {
        return audioOnly;
    }

    boolean hasMedia() {
        return candidateIndex >= 0 && !candidates.isEmpty();
    }

    void load(LoadRequest request, int generation) {
        loadInternal(request, generation);
    }

    void play() {
        playInternal();
    }

    void pause() {
        pauseInternal();
    }

    void seekTo(long positionMs) {
        seekInternal(positionMs);
    }

    void setRate(float rate) {
        if (player != null) {
            player.setPlaybackSpeed(Math.min(3f, Math.max(0.25f, rate)));
        }
    }

    void setVolume(float newVolume) {
        volume = Math.min(1f, Math.max(0f, newVolume));
        if (volume > 0) {
            muted = false;
        }
        applyVolume();
        emitState();
    }

    void setMuted(boolean newMuted) {
        muted = newMuted;
        applyVolume();
        emitState();
    }

    void setLoop(boolean newLoop) {
        loop = newLoop;
        if (player != null) {
            player.setRepeatMode(loop ? Player.REPEAT_MODE_ONE : Player.REPEAT_MODE_OFF);
        }
    }

    void stopPlayback() {
        shutdown();
    }

    Snapshot snapshot() {
        Snapshot snapshot = new Snapshot();
        snapshot.candidateIndex = candidateIndex;
        snapshot.muted = muted;
        snapshot.volume = volume;
        if (player == null) {
            return snapshot;
        }
        snapshot.positionMs = Math.max(0, player.getCurrentPosition());
        long duration = player.getDuration();
        snapshot.durationMs = duration == C.TIME_UNSET || duration < 0 ? 0 : duration;
        snapshot.rate = player.getPlaybackParameters().speed;
        if (stateOverride != null) {
            snapshot.state = stateOverride;
            snapshot.error = lastError;
        } else if (candidateIndex < 0) {
            snapshot.state = "idle";
        } else {
            switch (player.getPlaybackState()) {
                case Player.STATE_BUFFERING:
                    snapshot.state = "buffering";
                    break;
                case Player.STATE_READY:
                    snapshot.state = player.isPlaying() ? "playing" : "paused";
                    break;
                case Player.STATE_ENDED:
                    snapshot.state = "ended";
                    break;
                default:
                    snapshot.state = "idle";
                    break;
            }
        }
        return snapshot;
    }

    // ---- playback internals ---------------------------------------------------

    private void loadInternal(LoadRequest request, int generation) {
        candidates = request.candidates;
        loadGeneration = generation;
        loadPending = true;
        audioOnly = request.audioOnly;
        loop = request.loop;
        startPositionMs = request.startPositionMs;
        preservedPositionMs = request.startPositionMs;
        title = request.title;
        artist = request.artist;
        stateOverride = null;
        lastError = null;
        failures.clear();
        if (request.artworkUrl != null && !request.artworkUrl.equals(artworkUrl)) {
            artworkUrl = request.artworkUrl;
            artwork = null;
            downloadArtwork(request.artworkUrl);
        } else if (request.artworkUrl == null) {
            artworkUrl = null;
            artwork = null;
        }

        // Audio-only: drop the video track entirely (saves data/battery and
        // lets DASH/HLS candidates play as pure audio). Video: cap adaptive
        // selection at 1080p, plenty for a phone and kind to mobile data.
        trackSelector.setParameters(trackSelector.buildUponParameters()
            .setMaxVideoSize(1920, 1080)
            .setTrackTypeDisabled(C.TRACK_TYPE_VIDEO, audioOnly)
            .build());
        player.setAudioAttributes(audioAttributes(audioOnly), true);
        player.setRepeatMode(loop ? Player.REPEAT_MODE_ONE : Player.REPEAT_MODE_OFF);
        applyVolume();

        if (candidates.isEmpty()) {
            loadPending = false;
            stateOverride = "error";
            lastError = "No playable stream candidates were provided";
            TuboraNativePlayerPlugin.dispatchLoadResult(
                generation, false, snapshot(), lastError);
            emitState();
            updateNotification();
            return;
        }
        tryCandidate(0, startPositionMs, request.autoplay);
        updateNotification();
    }

    private void tryCandidate(int index, long positionMs, boolean autoplay) {
        candidateIndex = index;
        handlingFailure = false;
        bufferingSinceMs = 0;
        candidateStartedAtMs = System.currentTimeMillis();
        preservedPositionMs = positionMs;
        Candidate candidate = candidates.get(index);

        MediaMetadata metadata = new MediaMetadata.Builder()
            .setTitle(title)
            .setArtist(artist)
            .setArtworkUri(artworkUrl != null ? Uri.parse(artworkUrl) : null)
            .build();
        MediaItem.Builder item = new MediaItem.Builder()
            .setUri(candidate.url)
            .setMediaMetadata(metadata);
        // Only manifests need an explicit mime type; progressive/audio URLs
        // (googlevideo has no file extension) are sniffed by the extractors.
        if ("hls".equals(candidate.kind)) {
            item.setMimeType(MimeTypes.APPLICATION_M3U8);
        } else if ("dash".equals(candidate.kind)) {
            item.setMimeType(MimeTypes.APPLICATION_MPD);
        }
        // Per-candidate headers: rebuild the HTTP data-source factory for
        // this attempt so the manifest, its segments and the media itself
        // all carry the headers of the route that minted the URL (e.g.
        // the iOS YouTube UA for iOS-minted streams). The next candidate
        // gets its own factory, so headers never leak across routes.
        Map<String, String> requestProperties = new HashMap<>(candidate.headers);
        String userAgent = requestProperties.remove("User-Agent");
        DefaultHttpDataSource.Factory httpFactory = new DefaultHttpDataSource.Factory()
            .setUserAgent(userAgent != null ? userAgent : USER_AGENT)
            .setAllowCrossProtocolRedirects(true)
            .setConnectTimeoutMs(15_000)
            .setReadTimeoutMs(15_000);
        if (!requestProperties.isEmpty()) {
            httpFactory.setDefaultRequestProperties(requestProperties);
        }
        // Bounded-range fetching for progressive/audio: pot-less
        // googlevideo URLs 403 on ExoPlayer's open-ended Range but
        // serve <=512KiB ranges (see ChunkedHttpDataSource). Generated
        // data: DASH gets it too — its single SegmentBase segment is
        // the whole adaptive file, fetched open-ended otherwise.
        // HLS/route-DASH keep the normal factory: their segments are
        // already bounded and manifest fetches stay untouched.
        DataSource.Factory dataSourceFactory =
            new DefaultDataSource.Factory(this, httpFactory);
        boolean chunked = "progressive".equals(candidate.kind)
            || "audio".equals(candidate.kind)
            || "merged".equals(candidate.kind)
            || ("dash".equals(candidate.kind)
                && candidate.url.startsWith("data:"));
        if (chunked) {
            dataSourceFactory =
                new ChunkedHttpDataSource.Factory(dataSourceFactory);
        }
        MediaSource mediaSource;
        if ("merged".equals(candidate.kind) && candidate.audioUrl != null) {
            // Adaptive pair without a manifest: two progressive sources
            // (each bounded-range via the chunked factory above) merged
            // into one timeline. This is the reliable replacement for
            // the generated data: DASH manifest, which failed on device
            // with ERROR_CODE_IO_UNSPECIFIED as the only candidate.
            ProgressiveMediaSource.Factory progressiveFactory =
                new ProgressiveMediaSource.Factory(dataSourceFactory);
            mediaSource = new MergingMediaSource(
                /* adjustPeriodTimeOffsets= */ true,
                /* clipDurations= */ true,
                progressiveFactory.createMediaSource(
                    new MediaItem.Builder().setUri(candidate.url)
                        .setMediaMetadata(metadata).build()),
                progressiveFactory.createMediaSource(
                    new MediaItem.Builder().setUri(candidate.audioUrl)
                        .build()));
        } else if ("dash".equals(candidate.kind)) {
            // Split factories: manifest load untouched (a data: manifest
            // through the bounded-range wrapper can reopen past EOF),
            // segments chunked (init/index/media ranges are bounded
            // DataSpecs; pot-less segment URLs need the range cap).
            DataSource.Factory plainFactory =
                new DefaultDataSource.Factory(this, httpFactory);
            mediaSource = new DashMediaSource.Factory(
                new DefaultDashChunkSource.Factory(
                    new ChunkedHttpDataSource.Factory(plainFactory)),
                plainFactory)
                .createMediaSource(item.build());
        } else {
            mediaSource = new DefaultMediaSourceFactory(this)
                .setDataSourceFactory(dataSourceFactory)
                .createMediaSource(item.build());
        }
        player.setMediaSource(mediaSource, positionMs);
        player.prepare();
        player.setPlayWhenReady(autoplay);
        emitState();
    }

    private void onCandidateReady() {
        if (!loadPending) {
            return;
        }
        loadPending = false;
        TuboraNativePlayerPlugin.dispatchLoadResult(
            loadGeneration, true, snapshot(), null);
    }

    private void failCurrentCandidate(String reason) {
        if (handlingFailure || candidateIndex < 0 || candidateIndex >= candidates.size()) {
            return;
        }
        handlingFailure = true;
        Candidate failed = candidates.get(candidateIndex);
        failures.add(failed.label + ": " + reason);
        TuboraNativePlayerPlugin.dispatchCandidateFailed(
            candidateIndex, failed.label, reason, failed.source);
        // Preserve where playback actually got to; never rewind past the
        // requested start if the candidate died before the seek landed.
        long position = Math.max(
            preservedPositionMs, Math.max(0, player.getCurrentPosition()));
        boolean autoplay = player.getPlayWhenReady();
        if (candidateIndex + 1 < candidates.size()) {
            tryCandidate(candidateIndex + 1, position, autoplay);
            updateNotification();
            return;
        }
        // Every candidate failed. Stay in the foreground with a paused
        // notification: JS may load the next queue item from the background,
        // which cannot start a fresh foreground service on Android 12+.
        preservedPositionMs = position;
        stateOverride = "error";
        lastError = "Every stream failed. " + String.join("; ", failures);
        player.setPlayWhenReady(false);
        if (loadPending) {
            loadPending = false;
            TuboraNativePlayerPlugin.dispatchLoadResult(
                loadGeneration, false, snapshot(), lastError);
        }
        emitState();
        updateNotification();
    }

    private void checkStall() {
        long now = System.currentTimeMillis();
        if (loadPending && now - candidateStartedAtMs > LOAD_STALL_TIMEOUT_MS) {
            failCurrentCandidate(
                "stalled (not ready within " + (LOAD_STALL_TIMEOUT_MS / 1000) + "s)");
        } else if (!loadPending
            && player.getPlaybackState() == Player.STATE_BUFFERING
            && bufferingSinceMs != 0
            && now - bufferingSinceMs > BUFFERING_STALL_TIMEOUT_MS) {
            failCurrentCandidate(
                "stalled buffering for over " + (BUFFERING_STALL_TIMEOUT_MS / 1000) + "s");
        }
    }

    private void playInternal() {
        if (player == null) {
            return;
        }
        if (stateOverride != null && !candidates.isEmpty()) {
            // Play after total failure retries the candidate walk.
            stateOverride = null;
            lastError = null;
            failures.clear();
            tryCandidate(0, preservedPositionMs, true);
            updateNotification();
            return;
        }
        if (player.getPlaybackState() == Player.STATE_ENDED) {
            player.seekTo(0);
        }
        player.play();
    }

    private void pauseInternal() {
        if (player != null) {
            player.pause();
        }
    }

    private void seekInternal(long positionMs) {
        if (player == null) {
            return;
        }
        long target = Math.max(0, positionMs);
        long duration = player.getDuration();
        if (duration != C.TIME_UNSET && duration > 0) {
            target = Math.min(target, duration);
        }
        preservedPositionMs = target;
        player.seekTo(target);
        emitState();
    }

    private void shutdown() {
        boolean wasActive = candidateIndex >= 0;
        candidates = new ArrayList<>();
        candidateIndex = -1;
        loadPending = false;
        stateOverride = null;
        lastError = null;
        if (player != null) {
            player.stop();
            player.clearMediaItems();
        }
        if (wasActive) {
            emitState();
        }
        if (Build.VERSION.SDK_INT >= 24) {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } else {
            stopForeground(true);
        }
        foregroundStarted = false;
        stopSelf();
    }

    private void applyVolume() {
        if (player != null) {
            player.setVolume(muted ? 0f : volume);
        }
    }

    private static AudioAttributes audioAttributes(boolean audioOnly) {
        return new AudioAttributes.Builder()
            .setUsage(C.USAGE_MEDIA)
            .setContentType(audioOnly ? C.AUDIO_CONTENT_TYPE_MUSIC : C.AUDIO_CONTENT_TYPE_MOVIE)
            .build();
    }

    private static String describeError(PlaybackException error) {
        String message = error.getMessage();
        String name = error.getErrorCodeName();
        StringBuilder out = new StringBuilder(
            message == null || message.isEmpty() ? name : name + ": " + message);
        // Cause chain: ERROR_CODE_IO_UNSPECIFIED alone is undiagnosable
        // (v0.1.7); class + message per cause, never URLs/tokens.
        Throwable cause = error.getCause();
        int depth = 0;
        while (cause != null && depth < 4) {
            out.append(" <- ").append(cause.getClass().getSimpleName());
            String causeMessage = cause.getMessage();
            if (causeMessage != null && !causeMessage.isEmpty()) {
                String safe = causeMessage.length() > 160
                    ? causeMessage.substring(0, 160) : causeMessage;
                out.append(": ").append(safe.replaceAll("https?://\\S+", "<url>"));
            }
            cause = cause.getCause();
            depth++;
        }
        return out.toString();
    }

    private void emitState() {
        TuboraNativePlayerPlugin.dispatchState(snapshot());
    }

    // ---- notification ---------------------------------------------------------

    private void startForegroundCompat(Notification notification) {
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
        foregroundStarted = true;
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT >= 26 && notificationManager != null) {
            NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID, "Playback", NotificationManager.IMPORTANCE_LOW);
            channel.setDescription("Now playing controls");
            channel.setShowBadge(false);
            notificationManager.createNotificationChannel(channel);
        }
    }

    private void updateNotification() {
        if (foregroundStarted && notificationManager != null) {
            notificationManager.notify(NOTIFICATION_ID, buildNotification());
        }
    }

    private Notification buildNotification() {
        boolean playing = player != null && player.isPlaying();
        Notification.Builder builder = Build.VERSION.SDK_INT >= 26
            ? new Notification.Builder(this, CHANNEL_ID)
            : new Notification.Builder(this);
        // No platform session token: the Media3 session drives lock-screen
        // controls itself; this notification only needs its action buttons.
        Notification.MediaStyle style = new Notification.MediaStyle()
            .setShowActionsInCompactView(0, 1, 2); // previous, play/pause, next
        builder
            .setContentTitle(title)
            .setContentText(artist)
            .setSmallIcon(android.R.drawable.ic_media_play)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setCategory(Notification.CATEGORY_TRANSPORT)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setOngoing(playing)
            .setStyle(style)
            .addAction(action(android.R.drawable.ic_media_previous, "Previous", ACTION_PREVIOUS, 1))
            .addAction(playing
                ? action(android.R.drawable.ic_media_pause, "Pause", ACTION_PAUSE, 2)
                : action(android.R.drawable.ic_media_play, "Play", ACTION_PLAY, 2))
            .addAction(action(android.R.drawable.ic_media_next, "Next", ACTION_NEXT, 3))
            .addAction(action(android.R.drawable.ic_menu_close_clear_cancel, "Stop", ACTION_STOP, 4));
        if (artwork != null) {
            builder.setLargeIcon(artwork);
        }
        Intent launch = getPackageManager().getLaunchIntentForPackage(getPackageName());
        if (launch != null) {
            builder.setContentIntent(PendingIntent.getActivity(
                this, 0, launch,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE));
        }
        return builder.build();
    }

    private Notification.Action action(
        int icon, String label, String intentAction, int requestCode
    ) {
        Intent intent = new Intent(this, NativePlayerService.class).setAction(intentAction);
        PendingIntent pending = PendingIntent.getService(
            this, requestCode, intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        return new Notification.Action.Builder(icon, label, pending).build();
    }

    // ---- artwork ----------------------------------------------------------------

    private void downloadArtwork(final String url) {
        artworkExecutor.execute(() -> {
            Bitmap bitmap = null;
            HttpURLConnection connection = null;
            try {
                connection = (HttpURLConnection) new URL(url).openConnection();
                connection.setConnectTimeout(5000);
                connection.setReadTimeout(5000);
                try (InputStream in = connection.getInputStream()) {
                    bitmap = BitmapFactory.decodeStream(in);
                }
            } catch (Exception ignored) {
                // Artwork is cosmetic; metadata without it is fine.
            } finally {
                if (connection != null) {
                    connection.disconnect();
                }
            }
            if (bitmap == null) {
                return;
            }
            final Bitmap scaled = scaleDown(bitmap);
            mainHandler.post(() -> {
                if (!url.equals(artworkUrl)) {
                    return; // track changed while downloading
                }
                artwork = scaled;
                updateNotification();
            });
        });
    }

    private static Bitmap scaleDown(Bitmap bitmap) {
        int max = Math.max(bitmap.getWidth(), bitmap.getHeight());
        if (max <= MAX_ARTWORK_PX) {
            return bitmap;
        }
        float ratio = (float) MAX_ARTWORK_PX / max;
        return Bitmap.createScaledBitmap(
            bitmap,
            Math.round(bitmap.getWidth() * ratio),
            Math.round(bitmap.getHeight() * ratio),
            true);
    }
}
