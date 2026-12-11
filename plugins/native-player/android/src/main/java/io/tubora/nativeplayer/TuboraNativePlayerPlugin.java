package io.tubora.nativeplayer;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.drawable.Drawable;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.TextureView;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebSettings;
import android.widget.FrameLayout;
import androidx.core.content.ContextCompat;
import androidx.media3.ui.AspectRatioFrameLayout;
import androidx.media3.common.Player;
import androidx.media3.common.VideoSize;
import androidx.media3.ui.PlayerView;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.lang.ref.WeakReference;
import org.json.JSONObject;

/**
 * Capacitor bridge for the native Media3 player (see
 * {@link NativePlayerService}).
 *
 * The service owns playback; this plugin owns the JS contract and the video
 * overlay, positioned from JS with {@code setBounds} in CSS pixels (= dp,
 * multiplied by display density here). Two modes:
 * <ul>
 *   <li>Above the WebView (default, Watch): a {@link PlayerView} over the
 *   in-page placeholder, resize-mode fit. Taps are forwarded as {@code tap}
 *   events and JS decides what they mean.</li>
 *   <li>Behind a transparent WebView ({@code behindWebView:true}, Shorts):
 *   a TextureView (composites/clips like a normal view, unlike a
 *   SurfaceView) inserted below the WebView at full-viewport bounds with
 *   resize-mode zoom (aspect-fill/centre-crop). Web chrome — header,
 *   action rail, channel/title, progress, bottom nav — draws and takes
 *   touches over the video, so no occlusion insets shrink or offset the
 *   picture. The page makes its background transparent over the bounds;
 *   this plugin makes the WebView itself transparent and restores it
 *   when bounds return to above mode or playback stops.</li>
 * </ul>
 *
 * Lifecycle: {@code stop()} removes overlay + service. Activity destroy
 * detaches the overlay but the service keeps playing (audio-only and
 * background video alike); on resume the overlay reattaches if bounds were
 * visible. {@code setBounds(visible:false)} hides the overlay without
 * stopping playback (mini-player / background).
 */
@CapacitorPlugin(
    name = "TuboraNativePlayer",
    permissions = { @Permission(strings = { Manifest.permission.POST_NOTIFICATIONS }, alias = "notifications") }
)
public class TuboraNativePlayerPlugin extends Plugin {

    /** Lets the service reach JS without holding the Activity/Bridge alive. */
    private static WeakReference<TuboraNativePlayerPlugin> instance;
    private static final Handler MAIN = new Handler(Looper.getMainLooper());

    // Pending load() call. Static so a result still lands (or is dropped
    // cleanly) if the Activity is recreated mid-load.
    private static PluginCall pendingLoadCall;
    private static int pendingLoadGeneration;
    private static int nextGeneration = 1;
    /** startForegroundService sent, service onCreate not seen yet. */
    private static boolean serviceStarting;

    // Last bounds from JS, static so a recreated Activity can reattach.
    private static boolean hasBounds;
    private static boolean boundsVisible;
    private static double boundsX;
    private static double boundsY;
    private static double boundsWidth;
    private static double boundsHeight;
    private static boolean boundsBehindWebView;
    private static boolean boundsZoom;
    // Overlay hidden independently of bounds (comments sheet open).
    // Bounds sync from JS must not resurrect it; only
    // setOverlayVisible(true) (or stop) clears this.
    private static boolean overlaySuppressed;

    // Settings applied before the service exists; replayed on service ready.
    private static Float pendingVolume;
    private static Boolean pendingMuted;
    private static Float pendingRate;
    private static Boolean pendingLoop;

    private FrameLayout overlay;
    private PlayerView playerView;
    // Behind-WebView (Shorts) overlay pieces; only one mode's views exist
    // at a time, recreated when the mode flips.
    private boolean overlayBehindWebView;
    private AspectRatioFrameLayout aspectLayout;
    private TextureView textureView;
    private Player videoSizePlayer;
    private final Player.Listener videoSizeListener = new Player.Listener() {
        @Override
        public void onVideoSizeChanged(VideoSize videoSize) {
            applyVideoAspect(videoSize);
        }
    };
    // Backgrounds saved before making the WebView transparent (behind
    // mode), restored verbatim on return to above mode / stop.
    private boolean webViewTransparent;
    private Drawable savedWebViewBackground;
    private Drawable savedWebViewParentBackground;
    private Drawable savedDecorBackground;

    @Override
    public void load() {
        instance = new WeakReference<>(this);
        applyWebViewZoomLock();
    }

    /**
     * Lock the app UI against pinch/double-tap zoom. Capacitor sets
     * built-in/display zoom controls off but never setSupportZoom(false)
     * (Android default true), so pinch visual-viewport zoom still worked
     * and the whole UI scaled. textZoom is deliberately NOT pinned:
     * system font scaling must keep working.
     */
    private void applyWebViewZoomLock() {
        try {
            if (getBridge() == null || getBridge().getWebView() == null) {
                return;
            }
            WebSettings settings = getBridge().getWebView().getSettings();
            settings.setSupportZoom(false);
            settings.setBuiltInZoomControls(false);
            settings.setDisplayZoomControls(false);
        } catch (RuntimeException ignored) {
            // Zoom lock is cosmetic; never break plugin load for it.
        }
    }

    @Override
    protected void handleOnResume() {
        super.handleOnResume();
        applyWebViewZoomLock();
        MAIN.post(this::attachOverlayIfNeeded);
    }

    @Override
    protected void handleOnDestroy() {
        removeOverlay();
        webViewTransparent = false;
        savedWebViewBackground = null;
        savedWebViewParentBackground = null;
        savedDecorBackground = null;
        if (instance != null && instance.get() == this) {
            instance.clear();
        }
        // Deliberately not stopping the service: playback continues
        // screen-off / across Activity recreation.
        super.handleOnDestroy();
    }

    // ---- events from the service (any thread; notifyListeners is safe) -------

    static void dispatchState(NativePlayerService.Snapshot snapshot) {
        TuboraNativePlayerPlugin plugin = current();
        if (plugin != null) {
            plugin.notifyListeners("stateChanged", stateObject(snapshot));
        }
    }

    static void dispatchCandidateFailed(
        int index, String label, String error, String source
    ) {
        TuboraNativePlayerPlugin plugin = current();
        if (plugin == null) {
            return;
        }
        JSObject data = new JSObject();
        data.put("index", index);
        data.put("label", label);
        data.put("error", error);
        if (source != null && !source.isEmpty()) {
            data.put("source", source);
        }
        plugin.notifyListeners("candidateFailed", data);
    }

    static void dispatchMediaAction(String action, Long positionMs) {
        TuboraNativePlayerPlugin plugin = current();
        if (plugin != null) {
            JSObject data = new JSObject();
            data.put("action", action);
            if (positionMs != null) {
                data.put("positionMs", positionMs.longValue());
            }
            plugin.notifyListeners("mediaAction", data);
            if ("stop".equals(action)) {
                // Service is shutting down; the overlay must not linger.
                MAIN.post(plugin::removeOverlay);
            }
        }
    }

    static void dispatchLoadResult(
        int generation,
        boolean success,
        NativePlayerService.Snapshot snapshot,
        String error
    ) {
        MAIN.post(() -> {
            if (pendingLoadCall == null || generation != pendingLoadGeneration) {
                return; // superseded or already settled
            }
            PluginCall call = pendingLoadCall;
            pendingLoadCall = null;
            if (success) {
                call.resolve(stateObject(snapshot));
            } else {
                call.reject(error != null ? error : "Native playback failed");
            }
        });
    }

    static void dispatchServiceReady() {
        serviceStarting = false;
        TuboraNativePlayerPlugin plugin = current();
        if (plugin != null) {
            MAIN.post(() -> {
                plugin.applyPendingSettings();
                plugin.attachOverlayIfNeeded();
            });
        }
    }

    private static TuboraNativePlayerPlugin current() {
        return instance != null ? instance.get() : null;
    }

    private static JSObject stateObject(NativePlayerService.Snapshot snapshot) {
        JSObject data = new JSObject();
        data.put("state", snapshot.state);
        data.put("positionMs", snapshot.positionMs);
        data.put("durationMs", snapshot.durationMs);
        data.put("candidateIndex", snapshot.candidateIndex);
        if (snapshot.error != null) {
            data.put("error", snapshot.error);
        }
        return data;
    }

    // ---- plugin methods --------------------------------------------------------

    @PluginMethod
    public void load(PluginCall call) {
        JSONObject data = call.getData();
        final NativePlayerService.LoadRequest request;
        try {
            request = NativePlayerService.parseLoadRequest(data);
        } catch (Exception e) {
            call.reject("Invalid load payload: " + e.getMessage());
            return;
        }
        if (request.candidates.isEmpty()) {
            call.reject("load() requires at least one candidate");
            return;
        }
        MAIN.post(() -> {
            if (pendingLoadCall != null) {
                pendingLoadCall.reject("Superseded by a newer load()");
                pendingLoadCall = null;
            }
            int generation = nextGeneration++;
            pendingLoadCall = call;
            pendingLoadGeneration = generation;
            if (request.audioOnly) {
                removeOverlay();
            }
            NativePlayerService service = NativePlayerService.getInstance();
            if (service != null) {
                // Already foreground: call directly. Starting a foreground
                // service again from the background (queue auto-advance)
                // would trip Android 12+ start restrictions.
                service.load(request, generation);
                attachOverlayIfNeeded();
            } else {
                Intent intent = new Intent(getContext(), NativePlayerService.class);
                intent.setAction(NativePlayerService.ACTION_LOAD);
                intent.putExtra(NativePlayerService.EXTRA_LOAD_JSON, data.toString());
                intent.putExtra(NativePlayerService.EXTRA_GENERATION, generation);
                try {
                    serviceStarting = true;
                    ContextCompat.startForegroundService(getContext(), intent);
                } catch (Exception e) {
                    serviceStarting = false;
                    if (pendingLoadCall == call) {
                        pendingLoadCall = null;
                    }
                    call.reject("Could not start native player service: " + e.getMessage());
                }
            }
        });
    }

    @PluginMethod
    public void play(PluginCall call) {
        MAIN.post(() -> {
            NativePlayerService service = NativePlayerService.getInstance();
            if (service != null) {
                service.play();
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void pause(PluginCall call) {
        MAIN.post(() -> {
            NativePlayerService service = NativePlayerService.getInstance();
            if (service != null) {
                service.pause();
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void seekTo(PluginCall call) {
        long positionMs = Math.max(0, call.getData().optLong("positionMs", 0));
        MAIN.post(() -> {
            NativePlayerService service = NativePlayerService.getInstance();
            if (service != null) {
                service.seekTo(positionMs);
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void setRate(PluginCall call) {
        float rate = (float) call.getData().optDouble("rate", 1.0);
        pendingRate = rate;
        MAIN.post(() -> {
            NativePlayerService service = NativePlayerService.getInstance();
            if (service != null) {
                service.setRate(rate);
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void setVolume(PluginCall call) {
        float volume = (float) call.getData().optDouble("volume", 1.0);
        pendingVolume = volume;
        MAIN.post(() -> {
            NativePlayerService service = NativePlayerService.getInstance();
            if (service != null) {
                service.setVolume(volume);
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void setMuted(PluginCall call) {
        boolean muted = call.getData().optBoolean("muted", false);
        pendingMuted = muted;
        MAIN.post(() -> {
            NativePlayerService service = NativePlayerService.getInstance();
            if (service != null) {
                service.setMuted(muted);
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void setLoop(PluginCall call) {
        boolean loop = call.getData().optBoolean("loop", false);
        pendingLoop = loop;
        MAIN.post(() -> {
            NativePlayerService service = NativePlayerService.getInstance();
            if (service != null) {
                service.setLoop(loop);
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void setBounds(PluginCall call) {
        JSONObject data = call.getData();
        MAIN.post(() -> {
            hasBounds = true;
            boundsX = data.optDouble("x", 0);
            boundsY = data.optDouble("y", 0);
            boundsWidth = data.optDouble("width", 0);
            boundsHeight = data.optDouble("height", 0);
            boundsVisible = data.optBoolean("visible", true);
            boundsBehindWebView = data.optBoolean("behindWebView", false);
            boundsZoom = "zoom".equals(data.optString("resizeMode", "fit"));
            attachOverlayIfNeeded();
            call.resolve();
        });
    }

    /**
     * Show/hide the overlay without touching bounds or playback, so a
     * comments sheet can cover the stage area while audio keeps playing
     * and closing the sheet restores the video in place.
     */
    @PluginMethod
    public void setOverlayVisible(PluginCall call) {
        boolean visible = call.getData().optBoolean("visible", true);
        MAIN.post(() -> {
            overlaySuppressed = !visible;
            attachOverlayIfNeeded();
            call.resolve();
        });
    }

    @PluginMethod
    public void stop(PluginCall call) {
        MAIN.post(() -> {
            if (pendingLoadCall != null) {
                pendingLoadCall.reject("Stopped");
                pendingLoadCall = null;
            }
            hasBounds = false;
            boundsVisible = false;
            boundsBehindWebView = false;
            boundsZoom = false;
            overlaySuppressed = false;
            removeOverlay();
            restoreWebViewBackground();
            NativePlayerService service = NativePlayerService.getInstance();
            if (service != null) {
                service.stopPlayback();
            } else if (serviceStarting) {
                // A foreground-service start is in flight; it must be
                // answered with startForeground() or Android crashes the
                // app, so route the stop through the service itself.
                Intent intent = new Intent(getContext(), NativePlayerService.class);
                intent.setAction(NativePlayerService.ACTION_STOP);
                try {
                    ContextCompat.startForegroundService(getContext(), intent);
                } catch (Exception ignored) {
                    getContext().stopService(
                        new Intent(getContext(), NativePlayerService.class));
                }
            } else {
                getContext().stopService(
                    new Intent(getContext(), NativePlayerService.class));
            }
            call.resolve();
        });
    }

    @PluginMethod
    public void getState(PluginCall call) {
        MAIN.post(() -> {
            NativePlayerService service = NativePlayerService.getInstance();
            NativePlayerService.Snapshot snapshot = service != null
                ? service.snapshot()
                : new NativePlayerService.Snapshot();
            JSObject result = stateObject(snapshot);
            result.put("muted", snapshot.muted);
            result.put("volume", (double) snapshot.volume);
            result.put("rate", (double) snapshot.rate);
            call.resolve(result);
        });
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

    // ---- overlay -----------------------------------------------------------------

    private void applyPendingSettings() {
        NativePlayerService service = NativePlayerService.getInstance();
        if (service == null) {
            return;
        }
        if (pendingVolume != null) {
            service.setVolume(pendingVolume);
        }
        if (pendingMuted != null) {
            service.setMuted(pendingMuted);
        }
        if (pendingRate != null) {
            service.setRate(pendingRate);
        }
        if (pendingLoop != null) {
            service.setLoop(pendingLoop);
        }
    }

    /**
     * Create/position/show or hide the overlay to match the last bounds and
     * the service state. Main thread only. Audio-only playback never gets an
     * overlay; hiding bounds keeps playback running underneath.
     */
    private void attachOverlayIfNeeded() {
        NativePlayerService service = NativePlayerService.getInstance();
        Activity activity = getActivity();
        // Transparency follows the requested mode even while the overlay
        // itself is hidden/not yet created (Shorts poster over black),
        // and is restored as soon as above-mode bounds arrive.
        if (activity != null && hasBounds) {
            if (boundsBehindWebView) {
                makeWebViewTransparent(activity);
            } else {
                restoreWebViewBackground();
            }
        }
        if (service == null || activity == null || service.isAudioOnly()
            || !service.hasMedia() || !hasBounds || !boundsVisible
            || overlaySuppressed
            || boundsWidth <= 0 || boundsHeight <= 0) {
            if (overlay != null) {
                overlay.setVisibility(View.GONE);
            }
            return;
        }
        if (overlay != null && overlayBehindWebView != boundsBehindWebView) {
            removeOverlay(); // mode flipped: rebuild with the other surface
        }
        if (overlay == null) {
            overlay = new FrameLayout(activity);
            overlay.setBackgroundColor(Color.BLACK);
            overlayBehindWebView = boundsBehindWebView;
            if (boundsBehindWebView) {
                // TextureView, not PlayerView's SurfaceView: it composites
                // in normal view z-order under the transparent WebView.
                // AspectRatioFrameLayout zoom = aspect-fill/centre-crop,
                // so landscape clips fill the vertical viewport instead
                // of letterboxing with black bars.
                aspectLayout = new AspectRatioFrameLayout(activity);
                aspectLayout.setResizeMode(
                    AspectRatioFrameLayout.RESIZE_MODE_ZOOM);
                aspectLayout.setAspectRatio(9f / 16f);
                textureView = new TextureView(activity);
                textureView.setKeepScreenOn(true);
                aspectLayout.addView(textureView,
                    new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT));
                FrameLayout.LayoutParams aspectParams =
                    new FrameLayout.LayoutParams(
                        ViewGroup.LayoutParams.MATCH_PARENT,
                        ViewGroup.LayoutParams.MATCH_PARENT);
                // Zoom may measure larger than the viewport; centre it
                // so the crop is symmetric, parent clips the overflow.
                aspectParams.gravity = Gravity.CENTER;
                overlay.addView(aspectLayout, aspectParams);
                // No tap catcher: the WebView is on top and handles
                // taps/swipes (feed scroll-snap + tap-to-pause).
            } else {
                playerView = new PlayerView(activity);
                playerView.setUseController(false);
                playerView.setShutterBackgroundColor(Color.BLACK);
                playerView.setKeepScreenOn(true);
                overlay.addView(playerView, new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT));
                // Transparent tap catcher above the surface: PlayerView
                // would otherwise swallow touches for its (disabled)
                // controller. Short press -> "tap"; vertical fling ->
                // "swipe" {direction}.
                View tapView = new View(activity);
                tapView.setClickable(true);
                final float[] downY = new float[1];
                final long[] downAt = new long[1];
                tapView.setOnTouchListener((view, event) -> {
                    float density =
                        view.getResources().getDisplayMetrics().density;
                    if (event.getActionMasked() == MotionEvent.ACTION_DOWN) {
                        downY[0] = event.getY();
                        downAt[0] = event.getEventTime();
                        return true;
                    }
                    if (event.getActionMasked() == MotionEvent.ACTION_UP) {
                        float dy = event.getY() - downY[0];
                        long dt = Math.max(1,
                            event.getEventTime() - downAt[0]);
                        if (Math.abs(dy) > 64 * density) {
                            JSObject data = new JSObject();
                            data.put("direction",
                                dy < 0 ? "next" : "previous");
                            notifyListeners("swipe", data);
                        } else if (dt < 500) {
                            notifyListeners("tap", new JSObject());
                        }
                        view.performClick();
                        return true;
                    }
                    return event.getActionMasked()
                        == MotionEvent.ACTION_MOVE;
                });
                overlay.addView(tapView, new FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.MATCH_PARENT));
            }
        }
        int resizeMode = boundsZoom
            ? AspectRatioFrameLayout.RESIZE_MODE_ZOOM
            : AspectRatioFrameLayout.RESIZE_MODE_FIT;
        if (overlayBehindWebView) {
            aspectLayout.setResizeMode(resizeMode);
            Player player = service.getPlayer();
            if (videoSizePlayer != player) {
                if (videoSizePlayer != null) {
                    videoSizePlayer.removeListener(videoSizeListener);
                }
                videoSizePlayer = player;
                if (player != null) {
                    player.addListener(videoSizeListener);
                    applyVideoAspect(player.getVideoSize());
                }
            }
            if (player != null) {
                player.setVideoTextureView(textureView);
            }
        } else {
            playerView.setResizeMode(resizeMode);
            playerView.setPlayer(service.getPlayer());
        }
        ViewGroup content = activity.findViewById(android.R.id.content);
        if (content == null) {
            return;
        }
        // JS sends CSS pixels (= dp) from getBoundingClientRect(); layout
        // params are device pixels, hence the density multiplication.
        float density = activity.getResources().getDisplayMetrics().density;
        FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(
            Math.round((float) boundsWidth * density),
            Math.round((float) boundsHeight * density));
        params.leftMargin = Math.round((float) boundsX * density);
        params.topMargin = Math.round((float) boundsY * density);
        // Bounds are WebView-viewport coordinates, but margins are
        // relative to the content view. When Capacitor/Android applies
        // system-bar insets (edge-to-edge), the WebView's viewport origin
        // is offset inside the content view — align to it (location +
        // padding) instead of assuming both origins coincide, which
        // shifted the overlay over the header / off the stage.
        try {
            if (getBridge() != null && getBridge().getWebView() != null) {
                View webView = getBridge().getWebView();
                int[] contentLoc = new int[2];
                int[] webViewLoc = new int[2];
                content.getLocationOnScreen(contentLoc);
                webView.getLocationOnScreen(webViewLoc);
                params.leftMargin += (webViewLoc[0] - contentLoc[0])
                    + webView.getPaddingLeft();
                params.topMargin += (webViewLoc[1] - contentLoc[1])
                    + webView.getPaddingTop();
            }
        } catch (RuntimeException ignored) {
            // Fall back to content-origin margins.
        }
        if (overlay.getParent() != content) {
            if (overlay.getParent() instanceof ViewGroup) {
                ((ViewGroup) overlay.getParent()).removeView(overlay);
            }
            // Behind mode goes under the WebView's container (index 0);
            // above mode on top of everything.
            if (overlayBehindWebView) {
                content.addView(overlay, 0, params);
            } else {
                content.addView(overlay, params);
            }
        } else {
            overlay.setLayoutParams(params);
            if (overlayBehindWebView) {
                if (content.indexOfChild(overlay) != 0) {
                    content.removeView(overlay);
                    content.addView(overlay, 0, params);
                }
            } else {
                overlay.bringToFront();
            }
        }
        overlay.setVisibility(View.VISIBLE);
    }

    /** Aspect ratio for the behind-mode layout, rotation accounted for. */
    private void applyVideoAspect(VideoSize videoSize) {
        if (aspectLayout == null || videoSize == null
            || videoSize.width <= 0 || videoSize.height <= 0) {
            return;
        }
        float ratio = (videoSize.width * videoSize.pixelWidthHeightRatio)
            / videoSize.height;
        if (videoSize.unappliedRotationDegrees == 90
            || videoSize.unappliedRotationDegrees == 270) {
            ratio = 1f / ratio;
        }
        if (ratio > 0 && Float.isFinite(ratio)) {
            aspectLayout.setAspectRatio(ratio);
        }
    }

    /**
     * Behind mode: WebView (+ its container) transparent so the video
     * shows through where the page paints nothing; decor black so any
     * uncovered area (poster loading, narrower stage) is black, not the
     * window theme. Originals are saved for verbatim restore.
     */
    private void makeWebViewTransparent(Activity activity) {
        if (webViewTransparent) {
            return;
        }
        try {
            if (getBridge() == null || getBridge().getWebView() == null) {
                return;
            }
            View webView = getBridge().getWebView();
            savedWebViewBackground = webView.getBackground();
            webView.setBackgroundColor(Color.TRANSPARENT);
            if (webView.getParent() instanceof View) {
                View parent = (View) webView.getParent();
                savedWebViewParentBackground = parent.getBackground();
                parent.setBackgroundColor(Color.TRANSPARENT);
            }
            View decor = activity.getWindow().getDecorView();
            savedDecorBackground = decor.getBackground();
            decor.setBackgroundColor(Color.BLACK);
            webViewTransparent = true;
        } catch (RuntimeException ignored) {
            // Transparency is presentation; never break playback for it.
        }
    }

    private void restoreWebViewBackground() {
        if (!webViewTransparent) {
            return;
        }
        webViewTransparent = false;
        try {
            if (getBridge() != null && getBridge().getWebView() != null) {
                View webView = getBridge().getWebView();
                webView.setBackground(savedWebViewBackground);
                if (webView.getParent() instanceof View) {
                    ((View) webView.getParent())
                        .setBackground(savedWebViewParentBackground);
                }
            }
            Activity activity = getActivity();
            if (activity != null) {
                activity.getWindow().getDecorView()
                    .setBackground(savedDecorBackground);
            }
        } catch (RuntimeException ignored) {
            // See makeWebViewTransparent.
        }
        savedWebViewBackground = null;
        savedWebViewParentBackground = null;
        savedDecorBackground = null;
    }

    private void removeOverlay() {
        if (playerView != null) {
            playerView.setPlayer(null);
        }
        if (videoSizePlayer != null) {
            videoSizePlayer.removeListener(videoSizeListener);
            if (textureView != null) {
                videoSizePlayer.clearVideoTextureView(textureView);
            }
            videoSizePlayer = null;
        }
        if (overlay != null && overlay.getParent() instanceof ViewGroup) {
            ((ViewGroup) overlay.getParent()).removeView(overlay);
        }
        overlay = null;
        playerView = null;
        aspectLayout = null;
        textureView = null;
    }
}
