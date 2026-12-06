package com.linguaclip.app

import android.content.Intent
import android.net.Uri
import android.os.Binder
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * Native Media3 ExoPlayer Foreground Service owning:
 * - Background & lockscreen audio playback with AudioFocus (CONTENT_TYPE_SPEECH) + noisy pause
 * - Edge-triggered 20ms boundary timer for single-sentence loop N times, holdAt replay,
 *   sentence-end autoPause, and multi-section stops
 * - Periodic 150ms playbackTick events & atomic 5s/pause/sectionEnd last-pos persistence
 * - Trusted-only MediaSession custom commands ("记难点", "单句循环") + headset/Bluetooth Prev/Next
 * - Secondary non-focus-stealing ExoPlayer for word pronunciation / Edge TTS
 */
@OptIn(UnstableApi::class)
class PlaybackService : MediaSessionService() {
  companion object {
    const val ACTION_MARK_MISSED = "com.linguaclip.app.ACTION_MARK_MISSED"
    const val ACTION_TOGGLE_LOOP = "com.linguaclip.app.ACTION_TOGGLE_LOOP"
    const val ACTION_NEXT_SENTENCE = "com.linguaclip.app.ACTION_NEXT_SENTENCE"
    const val ACTION_PREV_SENTENCE = "com.linguaclip.app.ACTION_PREV_SENTENCE"

    @Volatile
    var instance: PlaybackService? = null
      private set
  }

  inner class LocalBinder : Binder() {
    fun service(): PlaybackService = this@PlaybackService
  }

  private val binder = LocalBinder()
  private val handler = Handler(Looper.getMainLooper())
  private lateinit var store: PlaybackEventStore

  private lateinit var mainPlayer: ExoPlayer
  private lateinit var auxPlayer: PlaybackAuxPlayer
  private lateinit var tracker: PlaybackBoundaryTracker
  private lateinit var actions: PlaybackNavigationActions
  private var sessionHost: PlaybackSessionHost? = null

  private var currentGen: Int = 0
  private var currentTitle: String = "LinguaClip"
  private var currentArtist: String = ""
  private var currentArtworkUri: String = ""
  private var currentSource: String = ""
  private var currentMediaId: String = ""

  var eventSink: ((String, JSONObject) -> Unit)? = null

  override fun onCreate() {
    super.onCreate()
    instance = this
    store = PlaybackEventStore(filesDir)

    val speechAttrs = AudioAttributes.Builder()
      .setUsage(C.USAGE_MEDIA)
      .setContentType(C.AUDIO_CONTENT_TYPE_SPEECH)
      .build()

    mainPlayer = ExoPlayer.Builder(this)
      .setAudioAttributes(speechAttrs, /* handleAudioFocus = */ true)
      .setHandleAudioBecomingNoisy(true)
      .setWakeMode(C.WAKE_MODE_LOCAL)
      .build()

    auxPlayer = PlaybackAuxPlayer(
      context = this,
      cacheDir = cacheDir,
      speechAttrs = speechAttrs,
      toUri = ::toUri,
      isMainPlaying = { mainPlayer.isPlaying },
      pauseMain = { mainPlayer.playWhenReady = false },
      emitEvent = { name, payload -> emit(name, withMeta(payload)) },
    )

    tracker = PlaybackBoundaryTracker(
      mainPlayer = mainPlayer,
      handler = handler,
      store = store,
      currentMediaId = { currentMediaId },
      currentGen = { currentGen },
      emitEvent = { name, payload -> emit(name, withMeta(payload)) },
      emitRawEvent = ::emit,
      emitState = ::emitState,
      onLoopStateChanged = { loopActive -> sessionHost?.updateCustomLayout(loopActive) },
    )

    actions = PlaybackNavigationActions(
      mainPlayer = mainPlayer,
      store = store,
      tracker = tracker,
      currentSource = { currentSource },
      seekTo = ::seek,
      snapshot = ::snapshot,
      withMeta = ::withMeta,
      emitRawEvent = ::emit,
    )

    mainPlayer.addListener(object : Player.Listener {
      override fun onIsPlayingChanged(isPlaying: Boolean) {
        tracker.onIsPlayingChanged(isPlaying)
      }

      override fun onPlaybackStateChanged(playbackState: Int) {
        tracker.onPlaybackStateChanged(playbackState)
      }

      override fun onPlayerError(error: PlaybackException) {
        tracker.onPlayerError(error)
      }

      override fun onPositionDiscontinuity(
        oldPosition: Player.PositionInfo,
        newPosition: Player.PositionInfo,
        reason: Int,
      ) {
        tracker.onPositionDiscontinuity(newPosition.positionMs, reason)
      }
    })

    sessionHost = PlaybackSessionHost(
      context = this,
      mainPlayer = mainPlayer,
      onJumpSentence = { delta -> actions.jumpSentence(delta) },
      onMarkMissed = { actions.handleMarkMissed() },
      onToggleLoop = { actions.handleToggleLoop() },
    )
  }

  override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? = sessionHost?.session

  override fun onBind(intent: Intent?): IBinder? {
    return if (intent?.action == null) binder else super.onBind(intent)
  }

  override fun onDestroy() {
    if (currentMediaId.isNotBlank() && mainPlayer.currentPosition > 0L) {
      tracker.persistLastPosNow(mainPlayer.currentPosition)
    }
    handler.removeCallbacksAndMessages(null)
    sessionHost?.release()
    sessionHost = null
    auxPlayer.release()
    mainPlayer.release()
    store.shutdown()
    instance = null
    super.onDestroy()
  }

  fun load(
    source: String,
    title: String,
    artist: String,
    startMs: Long = 0L,
    autoPlay: Boolean = false,
    mediaId: String = "",
    cues: List<PlaybackEventStore.Cue>? = null,
    stopsMs: List<Long>? = null,
    rate: Float? = null,
    artworkUri: String = "",
  ) {
    val clampedStart = startMs.coerceAtLeast(0L)
    currentGen++
    tracker.resetForLoad(cues, stopsMs, clampedStart)

    currentSource = source
    currentMediaId = mediaId.ifBlank { source }
    currentTitle = title.ifBlank { "LinguaClip" }
    currentArtist = artist
    currentArtworkUri = artworkUri

    val metaBuilder = MediaMetadata.Builder()
      .setTitle(currentTitle)
      .setArtist(currentArtist)
    if (artworkUri.isNotBlank()) {
      runCatching { Uri.parse(artworkUri) }.getOrNull()?.let { metaBuilder.setArtworkUri(it) }
    }

    val item = MediaItem.Builder()
      .setUri(toUri(source))
      .setMediaMetadata(metaBuilder.build())
      .build()
    mainPlayer.setMediaItem(item)
    mainPlayer.prepare()
    if (rate != null) {
      mainPlayer.setPlaybackSpeed(rate.coerceIn(0.5f, 2.5f))
    }
    if (clampedStart > 0L) mainPlayer.seekTo(clampedStart)
    tracker.finalizeLoad(clampedStart)
    mainPlayer.playWhenReady = autoPlay
    sessionHost?.updateCustomLayout(loopActive = tracker.loopState != null)
    emitState("loaded")
  }

  fun play() {
    tracker.clearLoopWaitGap()
    if (mainPlayer.playbackState == Player.STATE_ENDED) {
      mainPlayer.seekTo(tracker.preparePlayFromEnded())
    }
    mainPlayer.playWhenReady = true
    tracker.schedulePulse()
  }

  fun pause() {
    tracker.clearLoopWaitGap()
    mainPlayer.playWhenReady = false
    tracker.persistLastPosNow(mainPlayer.currentPosition)
  }

  fun seek(positionMs: Long) {
    val clamped = positionMs.coerceAtLeast(0L)
    tracker.prepareSeek(clamped)
    mainPlayer.seekTo(clamped)
    tracker.finishSeek(clamped)
    emitState("seeked")
  }

  fun setRate(rate: Float) {
    mainPlayer.setPlaybackSpeed(rate.coerceIn(0.5f, 2.5f))
    emitState("rate")
  }

  fun setTimeline(cues: List<PlaybackEventStore.Cue>, sectionEnd: Long = -1L) {
    tracker.setTimeline(cues, sectionEnd)
  }

  fun setSectionEnd(endMs: Long) {
    tracker.setSectionEnd(endMs)
  }

  fun setStops(stopsMs: List<Long>) {
    tracker.setStops(stopsMs)
  }

  fun holdAt(endMs: Long?) {
    tracker.holdAt(endMs)
  }

  fun setNav(lineIds: List<Int>?) {
    tracker.setNav(lineIds)
  }

  fun setAutoPause(enabled: Boolean) {
    tracker.setAutoPause(enabled)
  }

  fun setLoop(startMs: Long, endMs: Long, count: Int, gapMs: Long = 300L) {
    tracker.setLoop(startMs, endMs, count, gapMs)
  }

  fun clearLoop() {
    tracker.clearLoop()
  }

  fun getLastPos(): JSONObject? = store.readLastPos()

  fun clearLastPos() {
    store.clearLastPos()
  }

  fun playAux(source: String, pauseMain: Boolean = true) {
    auxPlayer.play(source, pauseMain)
  }

  fun playAuxBytes(bytes: ByteArray, ext: String = "mp3", pauseMain: Boolean = false) {
    auxPlayer.playBytes(bytes, ext, pauseMain)
  }

  fun stopAux() {
    auxPlayer.stop()
  }

  fun triggerCustomAction(action: String): JSONObject = actions.triggerCustomAction(action)

  fun peekBgEvents(): JSONArray = store.peekEvents()

  fun ackBgEvents(ids: Set<String>): Int = store.ackEvents(ids)

  fun snapshot(): JSONObject {
    val lp = tracker.loopState
    val obj = JSONObject()
      .put("playing", mainPlayer.isPlaying)
      .put("playbackState", mainPlayer.playbackState)
      .put("positionMs", mainPlayer.currentPosition.coerceAtLeast(0L))
      .put("durationMs", mainPlayer.duration.coerceAtLeast(0L))
      .put("rate", mainPlayer.playbackParameters.speed.toDouble())
      .put("mediaId", currentMediaId)
      .put("gen", currentGen)
      .put("source", currentSource)
      .put("cueIndex", store.findCueIndex(tracker.timeline, mainPlayer.currentPosition))
      .put("timelineSize", tracker.timeline.size)
      .put("sectionEndMs", tracker.sectionEndMs)
      .put("sectionStopDriftMs", tracker.sectionStopDriftMs)
      .put("holdToMs", tracker.holdToMs)
      .put("autoPause", tracker.autoPause)
      .put("autoPauseCueIdx", tracker.autoPauseCueIdx)
      .put("auxPlaying", auxPlayer.isPlaying)
      .put("hasMediaSession", sessionHost?.session != null)
    if (lp != null) {
      obj.put(
        "loop",
        JSONObject()
          .put("startMs", lp.startMs)
          .put("endMs", lp.endMs)
          .put("remaining", lp.remaining)
          .put("completedLoops", lp.completedLoops)
          .put("maxDriftMs", lp.maxDriftMs)
          .put("lastDriftMs", lp.lastDriftMs)
          .put("waitingGap", lp.waitingGap),
      )
    }
    return obj
  }

  private fun toUri(source: String): Uri =
    if (source.startsWith("http://") || source.startsWith("https://") || source.startsWith("content://") || source.startsWith("file://")) {
      Uri.parse(source)
    } else {
      Uri.fromFile(File(source))
    }

  private fun withMeta(obj: JSONObject): JSONObject =
    obj.put("mediaId", currentMediaId).put("gen", currentGen)

  private fun emitState(reason: String) {
    emit("playbackState", snapshot().put("reason", reason))
  }

  private fun emit(name: String, payload: JSONObject) {
    eventSink?.invoke(name, payload)
  }
}
