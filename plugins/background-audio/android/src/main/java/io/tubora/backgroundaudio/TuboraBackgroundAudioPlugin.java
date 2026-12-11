package io.tubora.backgroundaudio;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import androidx.core.content.ContextCompat;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.lang.ref.WeakReference;

/**
 * Capacitor bridge for the background-audio foreground service.
 *
 * The web player stays the single source of truth for playback: this plugin
 * only mirrors now-playing metadata into a MediaSession + media notification
 * (see {@link BackgroundAudioService}) and forwards lock-screen /
 * notification / headset actions back to JS as {@code mediaAction} events.
 */
@CapacitorPlugin(
    name = "TuboraBackgroundAudio",
    permissions = { @Permission(strings = { Manifest.permission.POST_NOTIFICATIONS }, alias = "notifications") }
)
public class TuboraBackgroundAudioPlugin extends Plugin {

    /** Lets the service reach JS without holding the Activity/Bridge alive. */
    private static WeakReference<TuboraBackgroundAudioPlugin> instance;

    @Override
    public void load() {
        instance = new WeakReference<>(this);
    }

    @Override
    protected void handleOnDestroy() {
        if (instance != null && instance.get() == this) {
            instance.clear();
        }
        super.handleOnDestroy();
    }

    /** Called by the service (any thread) for notification/session/headset actions. */
    static void dispatchMediaAction(String action, Double positionSec) {
        TuboraBackgroundAudioPlugin plugin = instance != null ? instance.get() : null;
        if (plugin == null) {
            // JS side is gone (process restarted); nothing to forward to.
            return;
        }
        JSObject data = new JSObject();
        data.put("action", action);
        if (positionSec != null) {
            data.put("positionSec", positionSec.doubleValue());
        }
        plugin.notifyListeners("mediaAction", data);
    }

    @PluginMethod
    public void setNowPlaying(PluginCall call) {
        String title = call.getString("title");
        if (title == null) {
            call.reject("title is required");
            return;
        }
        Intent intent = serviceIntent(BackgroundAudioService.ACTION_UPDATE);
        intent.putExtra(BackgroundAudioService.EXTRA_TITLE, title);
        putStringIfPresent(intent, BackgroundAudioService.EXTRA_ARTIST, call.getString("artist"));
        putStringIfPresent(intent, BackgroundAudioService.EXTRA_ARTWORK_URL, call.getString("artworkUrl"));
        putDoubleIfPresent(intent, BackgroundAudioService.EXTRA_DURATION_SEC, call.getDouble("durationSec"));
        putDoubleIfPresent(intent, BackgroundAudioService.EXTRA_POSITION_SEC, call.getDouble("positionSec"));
        intent.putExtra(BackgroundAudioService.EXTRA_PLAYING, Boolean.TRUE.equals(call.getBoolean("playing", false)));
        startService(intent);
        call.resolve();
    }

    @PluginMethod
    public void setPlaybackState(PluginCall call) {
        Intent intent = serviceIntent(BackgroundAudioService.ACTION_UPDATE);
        // No title extra: the service keeps the current metadata.
        putDoubleIfPresent(intent, BackgroundAudioService.EXTRA_DURATION_SEC, call.getDouble("durationSec"));
        putDoubleIfPresent(intent, BackgroundAudioService.EXTRA_POSITION_SEC, call.getDouble("positionSec"));
        intent.putExtra(BackgroundAudioService.EXTRA_PLAYING, Boolean.TRUE.equals(call.getBoolean("playing", false)));
        startService(intent);
        call.resolve();
    }

    @PluginMethod
    public void stop(PluginCall call) {
        // stopService (not a start) so this also works when the service is
        // not running and never trips foreground-service start deadlines.
        getContext().stopService(new Intent(getContext(), BackgroundAudioService.class));
        call.resolve();
    }

    @PluginMethod
    public void requestNotificationPermission(PluginCall call) {
        if (Build.VERSION.SDK_INT < 33) {
            resolveGranted(call, true);
            return;
        }
        if (getPermissionState("notifications") == PermissionState.GRANTED) {
            resolveGranted(call, true);
            return;
        }
        requestPermissionForAlias("notifications", call, "notificationPermissionCallback");
    }

    @PermissionCallback
    public void notificationPermissionCallback(PluginCall call) {
        resolveGranted(call, getPermissionState("notifications") == PermissionState.GRANTED);
    }

    private void resolveGranted(PluginCall call, boolean granted) {
        JSObject result = new JSObject();
        result.put("granted", granted);
        call.resolve(result);
    }

    private Intent serviceIntent(String action) {
        Intent intent = new Intent(getContext(), BackgroundAudioService.class);
        intent.setAction(action);
        return intent;
    }

    private void startService(Intent intent) {
        Context context = getContext();
        // Must be a foreground-service start: setNowPlaying/setPlaybackState
        // can be called while the app is backgrounded (e.g. track change).
        // The service calls startForeground() immediately on every start.
        ContextCompat.startForegroundService(context, intent);
    }

    private static void putStringIfPresent(Intent intent, String key, String value) {
        if (value != null) {
            intent.putExtra(key, value);
        }
    }

    private static void putDoubleIfPresent(Intent intent, String key, Double value) {
        if (value != null) {
            intent.putExtra(key, value.doubleValue());
        }
    }
}
