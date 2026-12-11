import AVFoundation
import Capacitor
import Foundation
import MediaPlayer
import UserNotifications

/**
 * iOS side of TuboraBackgroundAudio: AVAudioSession playback category,
 * MPNowPlayingInfoCenter metadata and MPRemoteCommandCenter actions.
 *
 * Playback stays in the WebView; this mirrors metadata and forwards
 * lock-screen / Control Centre actions to JS as `mediaAction` events,
 * mirroring the Android foreground-service plugin.
 *
 * NOTE: background playback also needs `audio` in UIBackgroundModes in the
 * generated app's Info.plist (CI must patch it; ios/ is not committed).
 */
@objc(TuboraBackgroundAudioPlugin)
public class TuboraBackgroundAudioPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "TuboraBackgroundAudioPlugin"
    public let jsName = "TuboraBackgroundAudio"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "setNowPlaying", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setPlaybackState", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stop", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestNotificationPermission", returnType: CAPPluginReturnPromise)
    ]

    private var title = ""
    private var artist = ""
    private var durationSec: Double?
    private var positionSec: Double = 0
    private var playing = false
    private var artwork: MPMediaItemArtwork?
    private var artworkUrl: String?

    override public func load() {
        registerRemoteCommands()
    }

    // MARK: - Plugin methods

    @objc func setNowPlaying(_ call: CAPPluginCall) {
        guard let title = call.getString("title") else {
            call.reject("title is required")
            return
        }
        self.title = title
        artist = call.getString("artist") ?? ""
        durationSec = call.getDouble("durationSec") ?? durationSec
        positionSec = call.getDouble("positionSec") ?? positionSec
        playing = call.getBool("playing") ?? false

        if let urlString = call.getString("artworkUrl"), urlString != artworkUrl {
            artworkUrl = urlString
            artwork = nil
            downloadArtwork(urlString)
        }
        activateAudioSession()
        publishNowPlaying()
        call.resolve()
    }

    @objc func setPlaybackState(_ call: CAPPluginCall) {
        playing = call.getBool("playing") ?? playing
        positionSec = call.getDouble("positionSec") ?? positionSec
        durationSec = call.getDouble("durationSec") ?? durationSec
        if playing {
            activateAudioSession()
        }
        publishNowPlaying()
        call.resolve()
    }

    @objc func stop(_ call: CAPPluginCall) {
        playing = false
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
        call.resolve()
    }

    @objc func requestNotificationPermission(_ call: CAPPluginCall) {
        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { granted, _ in
            call.resolve(["granted": granted])
        }
    }

    // MARK: - Now Playing

    private func activateAudioSession() {
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playback, mode: .default)
        try? session.setActive(true)
    }

    private func publishNowPlaying() {
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: title,
            MPMediaItemPropertyArtist: artist,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: positionSec,
            MPNowPlayingInfoPropertyPlaybackRate: playing ? 1.0 : 0.0
        ]
        if let durationSec = durationSec {
            info[MPMediaItemPropertyPlaybackDuration] = durationSec
        }
        if let artwork = artwork {
            info[MPMediaItemPropertyArtwork] = artwork
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }

    private func downloadArtwork(_ urlString: String) {
        guard let url = URL(string: urlString) else { return }
        URLSession.shared.dataTask(with: url) { [weak self] data, _, _ in
            guard let self = self, let data = data, let image = UIImage(data: data) else { return }
            DispatchQueue.main.async {
                guard self.artworkUrl == urlString else { return }
                self.artwork = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
                self.publishNowPlaying()
            }
        }.resume()
    }

    // MARK: - Remote commands

    private func emit(_ action: String, positionSec: Double? = nil) {
        var data: [String: Any] = ["action": action]
        if let positionSec = positionSec {
            data["positionSec"] = positionSec
        }
        notifyListeners("mediaAction", data: data)
    }

    private func registerRemoteCommands() {
        let center = MPRemoteCommandCenter.shared()

        center.playCommand.isEnabled = true
        center.playCommand.addTarget { [weak self] _ in
            self?.playing = true
            self?.publishNowPlaying()
            self?.emit("play")
            return .success
        }
        center.pauseCommand.isEnabled = true
        center.pauseCommand.addTarget { [weak self] _ in
            self?.playing = false
            self?.publishNowPlaying()
            self?.emit("pause")
            return .success
        }
        center.togglePlayPauseCommand.isEnabled = true
        center.togglePlayPauseCommand.addTarget { [weak self] _ in
            guard let self = self else { return .commandFailed }
            self.playing.toggle()
            self.publishNowPlaying()
            self.emit(self.playing ? "play" : "pause")
            return .success
        }
        center.nextTrackCommand.isEnabled = true
        center.nextTrackCommand.addTarget { [weak self] _ in
            self?.emit("next")
            return .success
        }
        center.previousTrackCommand.isEnabled = true
        center.previousTrackCommand.addTarget { [weak self] _ in
            self?.emit("previous")
            return .success
        }
        center.changePlaybackPositionCommand.isEnabled = true
        center.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let event = event as? MPChangePlaybackPositionCommandEvent else {
                return .commandFailed
            }
            self?.positionSec = event.positionTime
            self?.publishNowPlaying()
            self?.emit("seek", positionSec: event.positionTime)
            return .success
        }
        center.stopCommand.isEnabled = true
        center.stopCommand.addTarget { [weak self] _ in
            self?.playing = false
            self?.emit("stop")
            return .success
        }
    }
}
