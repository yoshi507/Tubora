import Capacitor
import Foundation

/**
 * iOS stub for TuboraNativePlayer.
 *
 * Native playback is Android-only for now (Media3 ExoPlayer); on iOS the
 * WebView player plus the background-audio plugin cover playback. This stub
 * exists so `cap sync` and the iOS CI build keep working: `load()` rejects
 * as unavailable so JS falls back, controls resolve as no-ops, and
 * `getState()` reports idle.
 */
@objc(TuboraNativePlayerPlugin)
public class TuboraNativePlayerPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "TuboraNativePlayerPlugin"
    public let jsName = "TuboraNativePlayer"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "load", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "play", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "pause", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "seekTo", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setRate", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setVolume", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setMuted", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setLoop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setBounds", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getState", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestNotificationPermission", returnType: CAPPluginReturnPromise)
    ]

    @objc func load(_ call: CAPPluginCall) {
        call.reject("TuboraNativePlayer is only available on Android")
    }

    @objc func play(_ call: CAPPluginCall) { call.resolve() }
    @objc func pause(_ call: CAPPluginCall) { call.resolve() }
    @objc func seekTo(_ call: CAPPluginCall) { call.resolve() }
    @objc func setRate(_ call: CAPPluginCall) { call.resolve() }
    @objc func setVolume(_ call: CAPPluginCall) { call.resolve() }
    @objc func setMuted(_ call: CAPPluginCall) { call.resolve() }
    @objc func setLoop(_ call: CAPPluginCall) { call.resolve() }
    @objc func setBounds(_ call: CAPPluginCall) { call.resolve() }
    @objc func stop(_ call: CAPPluginCall) { call.resolve() }

    @objc func getState(_ call: CAPPluginCall) {
        call.resolve([
            "state": "idle",
            "positionMs": 0,
            "durationMs": 0,
            "candidateIndex": -1,
            "muted": false,
            "volume": 1.0,
            "rate": 1.0
        ])
    }

    @objc func requestNotificationPermission(_ call: CAPPluginCall) {
        call.resolve(["granted": false])
    }
}
