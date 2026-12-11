package io.tubora.backgroundaudio;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.AudioAttributes;
import android.media.AudioFocusRequest;
import android.media.AudioManager;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;
import androidx.core.content.ContextCompat;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Foreground service (type mediaPlayback) hosting a platform
 * {@link MediaSession} and a {@link Notification.MediaStyle} notification.
 *
 * Playback itself lives in the WebView; this service only mirrors metadata
 * and forwards user actions to JS via
 * {@link TuboraBackgroundAudioPlugin#dispatchMediaAction}. No androidx.media
 * dependency: platform MediaSession/MediaStyle cover lock-screen controls.
 */
public class BackgroundAudioService extends Service {

    static final String ACTION_UPDATE = "io.tubora.backgroundaudio.action.UPDATE";
    private static final String ACTION_PLAY = "io.tubora.backgroundaudio.action.PLAY";
    private static final String ACTION_PAUSE = "io.tubora.backgroundaudio.action.PAUSE";
    private static final String ACTION_NEXT = "io.tubora.backgroundaudio.action.NEXT";
    private static final String ACTION_PREVIOUS = "io.tubora.backgroundaudio.action.PREVIOUS";
    private static final String ACTION_STOP = "io.tubora.backgroundaudio.action.STOP";

    static final String EXTRA_TITLE = "title";
    static final String EXTRA_ARTIST = "artist";
    static final String EXTRA_ARTWORK_URL = "artworkUrl";
    static final String EXTRA_DURATION_SEC = "durationSec";
    static final String EXTRA_POSITION_SEC = "positionSec";
    static final String EXTRA_PLAYING = "playing";

    private static final int NOTIFICATION_ID = 0x7B0A;
    private static final String CHANNEL_ID = "tubora_playback";
    private static final int MAX_ARTWORK_PX = 512;

    private MediaSession mediaSession;
    private NotificationManager notificationManager;
    private AudioManager audioManager;
    private AudioFocusRequest focusRequest; // API 26+ only
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final ExecutorService artworkExecutor = Executors.newSingleThreadExecutor();
    private boolean noisyReceiverRegistered;
    private boolean foregroundStarted;

    private String title = "";
    private String artist = "";
    private String artworkUrl;
    private Bitmap artwork;
    private long durationMs = -1;
    private long positionMs = 0;
    private boolean playing;
    private boolean resumeOnFocusGain;

    private final AudioManager.OnAudioFocusChangeListener focusListener = change -> {
        switch (change) {
            case AudioManager.AUDIOFOCUS_LOSS:
                resumeOnFocusGain = false;
                if (playing) {
                    onUserAction("pause", null, false);
                }
                break;
            case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT:
            case AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK:
                // No ducking channel into the web player, so pause and
                // resume when focus returns.
                if (playing) {
                    resumeOnFocusGain = true;
                    // Keep the focus request alive so GAIN is delivered.
                    onUserAction("pause", null, false);
                }
                break;
            case AudioManager.AUDIOFOCUS_GAIN:
                if (resumeOnFocusGain) {
                    resumeOnFocusGain = false;
                    onUserAction("play", null);
                }
                break;
            default:
                break;
        }
    };

    /** Headphones unplugged / Bluetooth disconnected: pause, don't blast. */
    private final BroadcastReceiver noisyReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context context, Intent intent) {
            if (AudioManager.ACTION_AUDIO_BECOMING_NOISY.equals(intent.getAction()) && playing) {
                resumeOnFocusGain = false;
                onUserAction("pause", null);
            }
        }
    };

    private final MediaSession.Callback sessionCallback = new MediaSession.Callback() {
        @Override
        public void onPlay() {
            onUserAction("play", null);
        }

        @Override
        public void onPause() {
            onUserAction("pause", null);
        }

        @Override
        public void onSkipToNext() {
            onUserAction("next", null);
        }

        @Override
        public void onSkipToPrevious() {
            onUserAction("previous", null);
        }

        @Override
        public void onSeekTo(long posMs) {
            positionMs = posMs;
            onUserAction("seek", posMs / 1000.0);
        }

        @Override
        public void onStop() {
            stopFromUser();
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        notificationManager = (NotificationManager) getSystemService(Context.NOTIFICATION_SERVICE);
        audioManager = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
        createChannel();

        mediaSession = new MediaSession(this, "TuboraBackgroundAudio");
        mediaSession.setCallback(sessionCallback, mainHandler);
        // Deprecated flags, still honoured: route media buttons to the callback.
        mediaSession.setFlags(MediaSession.FLAG_HANDLES_MEDIA_BUTTONS | MediaSession.FLAG_HANDLES_TRANSPORT_CONTROLS);
        mediaSession.setActive(true);

        ContextCompat.registerReceiver(
            this,
            noisyReceiver,
            new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY),
            ContextCompat.RECEIVER_EXPORTED
        );
        noisyReceiverRegistered = true;
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : null;

        if (ACTION_STOP.equals(action)) {
            stopFromUser();
            return START_NOT_STICKY;
        }
        if (ACTION_PLAY.equals(action)) {
            onUserAction("play", null);
        } else if (ACTION_PAUSE.equals(action)) {
            onUserAction("pause", null);
        } else if (ACTION_NEXT.equals(action)) {
            onUserAction("next", null);
        } else if (ACTION_PREVIOUS.equals(action)) {
            onUserAction("previous", null);
        } else if (intent != null) {
            applyUpdate(intent);
        } else if (title.isEmpty()) {
            // Sticky restart with no state to show: don't linger.
            stopSelf();
            return START_NOT_STICKY;
        }

        // Every startForegroundService() must be answered promptly, so
        // (re)enter foreground on each command, not just the first.
        startForegroundCompat(buildNotification());
        updateSession();
        return playing ? START_STICKY : START_NOT_STICKY;
    }

    @Override
    public void onTaskRemoved(Intent rootIntent) {
        // Swiped away from recents: stop rather than play on invisibly.
        shutdown();
        super.onTaskRemoved(rootIntent);
    }

    @Override
    public void onDestroy() {
        if (noisyReceiverRegistered) {
            try {
                unregisterReceiver(noisyReceiver);
            } catch (IllegalArgumentException ignored) {}
            noisyReceiverRegistered = false;
        }
        abandonAudioFocus();
        if (mediaSession != null) {
            mediaSession.setActive(false);
            mediaSession.release();
            mediaSession = null;
        }
        artworkExecutor.shutdownNow();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    // ---- state coming from JS ------------------------------------------------

    private void applyUpdate(Intent intent) {
        if (intent.hasExtra(EXTRA_TITLE)) {
            title = nullToEmpty(intent.getStringExtra(EXTRA_TITLE));
        }
        if (intent.hasExtra(EXTRA_ARTIST)) {
            artist = nullToEmpty(intent.getStringExtra(EXTRA_ARTIST));
        }
        if (intent.hasExtra(EXTRA_DURATION_SEC)) {
            durationMs = Math.round(intent.getDoubleExtra(EXTRA_DURATION_SEC, -1) * 1000);
        }
        if (intent.hasExtra(EXTRA_POSITION_SEC)) {
            positionMs = Math.round(intent.getDoubleExtra(EXTRA_POSITION_SEC, 0) * 1000);
        }
        if (intent.hasExtra(EXTRA_ARTWORK_URL)) {
            String url = intent.getStringExtra(EXTRA_ARTWORK_URL);
            if (url != null && !url.equals(artworkUrl)) {
                artworkUrl = url;
                artwork = null;
                downloadArtwork(url);
            }
        }
        boolean nowPlaying = intent.getBooleanExtra(EXTRA_PLAYING, playing);
        if (nowPlaying && !playing) {
            requestAudioFocus();
        } else if (!nowPlaying && playing) {
            // JS paused (its own UI, track end, focus loss we forwarded...).
            abandonAudioFocus();
        }
        playing = nowPlaying;
    }

    /** User pressed something: forward to JS, mirror optimistically. */
    private void onUserAction(String action, Double positionSec) {
        onUserAction(action, positionSec, true);
    }

    private void onUserAction(String action, Double positionSec, boolean abandonFocusOnPause) {
        if ("play".equals(action)) {
            requestAudioFocus();
            playing = true;
        } else if ("pause".equals(action)) {
            playing = false;
            if (abandonFocusOnPause) {
                abandonAudioFocus();
            }
        }
        TuboraBackgroundAudioPlugin.dispatchMediaAction(action, positionSec);
        if (foregroundStarted) {
            notificationManager.notify(NOTIFICATION_ID, buildNotification());
            updateSession();
        }
    }

    private void stopFromUser() {
        TuboraBackgroundAudioPlugin.dispatchMediaAction("stop", null);
        shutdown();
    }

    private void shutdown() {
        playing = false;
        resumeOnFocusGain = false;
        abandonAudioFocus();
        if (Build.VERSION.SDK_INT >= 24) {
            stopForeground(STOP_FOREGROUND_REMOVE);
        } else {
            stopForeground(true);
        }
        foregroundStarted = false;
        stopSelf();
    }

    // ---- notification / session ----------------------------------------------

    private void startForegroundCompat(Notification notification) {
        if (Build.VERSION.SDK_INT >= 29) {
            startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK);
        } else {
            startForeground(NOTIFICATION_ID, notification);
        }
        foregroundStarted = true;
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT >= 26 && notificationManager != null) {
            NotificationChannel channel = new NotificationChannel(
                CHANNEL_ID,
                "Playback",
                NotificationManager.IMPORTANCE_LOW
            );
            channel.setDescription("Now playing controls");
            channel.setShowBadge(false);
            notificationManager.createNotificationChannel(channel);
        }
    }

    private Notification buildNotification() {
        Notification.Builder builder = Build.VERSION.SDK_INT >= 26
            ? new Notification.Builder(this, CHANNEL_ID)
            : new Notification.Builder(this); // pre-Oreo: no channels

        Notification.MediaStyle style = new Notification.MediaStyle()
            .setShowActionsInCompactView(0, 1, 2); // previous, play/pause, next
        if (mediaSession != null) {
            style.setMediaSession(mediaSession.getSessionToken());
        }

        builder
            .setContentTitle(title.isEmpty() ? "Tubora" : title)
            .setContentText(artist)
            .setSmallIcon(android.R.drawable.ic_media_play)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setCategory(Notification.CATEGORY_TRANSPORT)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setOngoing(playing)
            .setStyle(style)
            .addAction(action(android.R.drawable.ic_media_previous, "Previous", ACTION_PREVIOUS, 1))
            .addAction(
                playing
                    ? action(android.R.drawable.ic_media_pause, "Pause", ACTION_PAUSE, 2)
                    : action(android.R.drawable.ic_media_play, "Play", ACTION_PLAY, 2)
            )
            .addAction(action(android.R.drawable.ic_media_next, "Next", ACTION_NEXT, 3))
            .addAction(action(android.R.drawable.ic_menu_close_clear_cancel, "Stop", ACTION_STOP, 4));

        if (artwork != null) {
            builder.setLargeIcon(artwork);
        }
        Intent launch = getPackageManager().getLaunchIntentForPackage(getPackageName());
        if (launch != null) {
            builder.setContentIntent(
                PendingIntent.getActivity(this, 0, launch, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE)
            );
        }
        return builder.build();
    }

    private Notification.Action action(int icon, String label, String intentAction, int requestCode) {
        Intent intent = new Intent(this, BackgroundAudioService.class).setAction(intentAction);
        PendingIntent pending = PendingIntent.getService(
            this,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
        return new Notification.Action.Builder(icon, label, pending).build();
    }

    private void updateSession() {
        if (mediaSession == null) {
            return;
        }
        MediaMetadata.Builder metadata = new MediaMetadata.Builder()
            .putString(MediaMetadata.METADATA_KEY_TITLE, title)
            .putString(MediaMetadata.METADATA_KEY_ARTIST, artist)
            .putString(MediaMetadata.METADATA_KEY_ALBUM_ARTIST, artist);
        if (durationMs >= 0) {
            metadata.putLong(MediaMetadata.METADATA_KEY_DURATION, durationMs);
        }
        if (artwork != null) {
            metadata.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, artwork);
            metadata.putBitmap(MediaMetadata.METADATA_KEY_ART, artwork);
        }
        mediaSession.setMetadata(metadata.build());

        long actions = PlaybackState.ACTION_PLAY
            | PlaybackState.ACTION_PAUSE
            | PlaybackState.ACTION_PLAY_PAUSE
            | PlaybackState.ACTION_SKIP_TO_NEXT
            | PlaybackState.ACTION_SKIP_TO_PREVIOUS
            | PlaybackState.ACTION_SEEK_TO
            | PlaybackState.ACTION_STOP;
        mediaSession.setPlaybackState(
            new PlaybackState.Builder()
                .setActions(actions)
                .setState(
                    playing ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED,
                    positionMs,
                    playing ? 1.0f : 0.0f,
                    SystemClock.elapsedRealtime()
                )
                .build()
        );
    }

    // ---- audio focus -----------------------------------------------------------

    private void requestAudioFocus() {
        if (audioManager == null) {
            return;
        }
        if (Build.VERSION.SDK_INT >= 26) {
            if (focusRequest == null) {
                focusRequest = new AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                    .setAudioAttributes(
                        new AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_MEDIA)
                            .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                            .build()
                    )
                    .setOnAudioFocusChangeListener(focusListener, mainHandler)
                    .setWillPauseWhenDucked(true)
                    .build();
            }
            audioManager.requestAudioFocus(focusRequest);
        } else {
            audioManager.requestAudioFocus(focusListener, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN);
        }
    }

    private void abandonAudioFocus() {
        if (audioManager == null) {
            return;
        }
        if (Build.VERSION.SDK_INT >= 26) {
            if (focusRequest != null) {
                audioManager.abandonAudioFocusRequest(focusRequest);
            }
        } else {
            audioManager.abandonAudioFocus(focusListener);
        }
    }

    // ---- artwork -----------------------------------------------------------------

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
                updateSession();
                if (foregroundStarted) {
                    notificationManager.notify(NOTIFICATION_ID, buildNotification());
                }
            });
        });
    }

    private static Bitmap scaleDown(Bitmap bitmap) {
        int width = bitmap.getWidth();
        int height = bitmap.getHeight();
        int max = Math.max(width, height);
        if (max <= MAX_ARTWORK_PX) {
            return bitmap;
        }
        float ratio = (float) MAX_ARTWORK_PX / max;
        return Bitmap.createScaledBitmap(bitmap, Math.round(width * ratio), Math.round(height * ratio), true);
    }

    private static String nullToEmpty(String value) {
        return value != null ? value : "";
    }
}
