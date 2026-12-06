// 负责 20ms 边界轮询（单句循环、holdAt、段末停、句尾停）、周期 tick 与播放进度落盘。
package com.linguaclip.app

import android.os.Handler
import android.os.SystemClock
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import org.json.JSONObject
import kotlin.math.abs

/**
 * Edge-triggered playback boundary engine driven by a 20ms pulse timer and STATE_ENDED fallback.
 * Manages single-sentence loops, one-shot holdAt, multi-section stops, sentence-end autoPause,
 * 150ms playbackTick events, and 5s/pause/sectionEnd last-position persistence.
 */
internal class PlaybackBoundaryTracker(
  private val mainPlayer: ExoPlayer,
  private val handler: Handler,
  private val store: PlaybackEventStore,
  private val currentMediaId: () -> String,
  private val currentGen: () -> Int,
  private val emitEvent: (String, JSONObject) -> Unit,
  private val emitRawEvent: (String, JSONObject) -> Unit,
  private val emitState: (String) -> Unit,
  private val onLoopStateChanged: (Boolean) -> Unit,
) {
  companion object {
    private const val TICK_INTERVAL_MS = 150L
    private const val LAST_POS_INTERVAL_MS = 5000L
    private const val PULLBACK_MS = 20L
  }

  var timeline: List<PlaybackEventStore.Cue> = emptyList()
    private set
  var stops: List<Long> = emptyList()
    private set
  var sectionEndMs: Long = -1L
    private set
  var sectionStopDriftMs: Long = -1L
    private set
  private var lastFiredStopMs: Long = -1L
  var holdToMs: Long = -1L
    private set
  var autoPause: Boolean = false
    private set
  var autoPauseCueIdx: Int = -1
    private set
  var loopState: PlaybackEventStore.LoopState? = null
    private set
  var navIds: List<Int>? = null
    private set
  private var prevPosMs: Long = 0L
  private var pullbackTargetMs: Long = -1L
  private var lastTickEmitAtMs: Long = 0L
  private var lastPosWriteAtMs: Long = 0L

  private val gapResumeRunnable = Runnable {
    val lp = loopState ?: return@Runnable
    if (!lp.waitingGap) return@Runnable
    lp.waitingGap = false
    restartFrom(lp.startMs)
    emitState("loop_restart")
  }

  private val pulse = object : Runnable {
    override fun run() {
      checkBoundaries(forceEnded = false)
      if (mainPlayer.isPlaying || (loopState?.waitingGap == true)) {
        handler.postDelayed(this, 20L)
      }
    }
  }

  fun schedulePulse() {
    handler.removeCallbacks(pulse)
    handler.post(pulse)
  }

  fun clearLoopWaitGap() {
    handler.removeCallbacks(gapResumeRunnable)
    loopState?.waitingGap = false
  }

  fun onIsPlayingChanged(isPlaying: Boolean) {
    handler.removeCallbacks(pulse)
    if (isPlaying) {
      handler.post(pulse)
    } else if (currentMediaId().isNotBlank() && mainPlayer.currentPosition > 0L) {
      persistLastPosNow(mainPlayer.currentPosition)
    }
    emitState(if (isPlaying) "playing" else "paused")
  }

  fun onPlaybackStateChanged(playbackState: Int) {
    if (playbackState == Player.STATE_ENDED) {
      val handled = checkBoundaries(forceEnded = true)
      if (!handled) {
        emitState("ended")
      }
    } else if (playbackState == Player.STATE_READY) {
      emitState("ready")
    }
  }

  fun onPlayerError(error: androidx.media3.common.PlaybackException) {
    handler.removeCallbacks(pulse)
    handler.removeCallbacks(gapResumeRunnable)
    loopState = null
    emitEvent(
      "playbackError",
      JSONObject()
        .put("errorCode", error.errorCode)
        .put("message", error.message ?: "playback_error"),
    )
  }

  fun onPositionDiscontinuity(newPositionMs: Long, reason: Int) {
    if (reason == Player.DISCONTINUITY_REASON_SEEK || reason == Player.DISCONTINUITY_REASON_SEEK_ADJUSTMENT) {
      val pos = newPositionMs.coerceAtLeast(0L)
      if (pullbackTargetMs >= 0L && abs(pos - pullbackTargetMs) < 500L) {
        pullbackTargetMs = -1L
      } else {
        pullbackTargetMs = -1L
        autoPauseCueIdx = store.findNextPauseCueIndex(timeline, pos)
      }
      prevPosMs = pos
    }
  }

  fun resetForLoad(
    cues: List<PlaybackEventStore.Cue>?,
    stopsMs: List<Long>?,
    clampedStart: Long,
  ) {
    handler.removeCallbacks(gapResumeRunnable)
    handler.removeCallbacks(pulse)

    // Atomically clear all per-episode playback state to prevent cross-episode bleed.
    timeline = cues ?: emptyList()
    loopState = null
    stops = stopsMs?.filter { it > 0L }?.distinct()?.sorted() ?: emptyList()
    sectionEndMs = stops.firstOrNull { it > clampedStart } ?: stops.lastOrNull() ?: -1L
    sectionStopDriftMs = -1L
    lastFiredStopMs = -1L
    holdToMs = -1L
    autoPause = false
    navIds = null
    pullbackTargetMs = -1L
    lastTickEmitAtMs = 0L
    lastPosWriteAtMs = 0L
  }

  fun finalizeLoad(clampedStart: Long) {
    prevPosMs = clampedStart
    autoPauseCueIdx = store.findNextPauseCueIndex(timeline, clampedStart)
  }

  fun preparePlayFromEnded(): Long {
    val restart = (loopState?.startMs ?: 0L).coerceAtLeast(0L)
    pullbackTargetMs = -1L
    prevPosMs = restart
    return restart
  }

  fun prepareSeek(clampedMs: Long) {
    handler.removeCallbacks(gapResumeRunnable)
    loopState?.waitingGap = false
    holdToMs = -1L
    lastFiredStopMs = -1L
    pullbackTargetMs = -1L
    prevPosMs = clampedMs
  }

  fun finishSeek(clampedMs: Long) {
    autoPauseCueIdx = store.findNextPauseCueIndex(timeline, clampedMs)
  }

  fun persistLastPosNow(posMs: Long) {
    val mediaId = currentMediaId()
    if (mediaId.isBlank() || posMs < 0L) return
    lastPosWriteAtMs = SystemClock.elapsedRealtime()
    store.writeLastPos(mediaId, posMs)
  }

  fun setTimeline(cues: List<PlaybackEventStore.Cue>, sectionEnd: Long = -1L) {
    timeline = cues
    sectionEndMs = sectionEnd
    stops = if (sectionEnd > 0L) listOf(sectionEnd) else emptyList()
    sectionStopDriftMs = -1L
    lastFiredStopMs = -1L
    autoPauseCueIdx = store.findNextPauseCueIndex(timeline, mainPlayer.currentPosition)
  }

  fun setSectionEnd(endMs: Long) {
    sectionEndMs = endMs
    stops = if (endMs > 0L) listOf(endMs) else emptyList()
    sectionStopDriftMs = -1L
    lastFiredStopMs = -1L
  }

  fun setStops(stopsMs: List<Long>) {
    stops = stopsMs.filter { it > 0L }.distinct().sorted()
    val pos = mainPlayer.currentPosition
    sectionEndMs = stops.firstOrNull { it > pos } ?: stops.lastOrNull() ?: -1L
    sectionStopDriftMs = -1L
    lastFiredStopMs = -1L
  }

  fun holdAt(endMs: Long?) {
    holdToMs = if (endMs != null && endMs > 0L) endMs else -1L
  }

  fun setNav(lineIds: List<Int>?) {
    navIds = lineIds?.takeIf { it.isNotEmpty() }
  }

  fun setAutoPause(enabled: Boolean) {
    autoPause = enabled
    pullbackTargetMs = -1L
    autoPauseCueIdx = store.findNextPauseCueIndex(timeline, mainPlayer.currentPosition)
  }

  fun setLoop(startMs: Long, endMs: Long, count: Int, gapMs: Long = 300L) {
    handler.removeCallbacks(gapResumeRunnable)
    holdToMs = -1L
    lastFiredStopMs = -1L
    pullbackTargetMs = -1L
    if (endMs <= startMs) {
      loopState = null
      onLoopStateChanged(false)
      emitState("loop_cleared")
      return
    }
    val clampedStart = startMs.coerceAtLeast(0L)
    loopState = PlaybackEventStore.LoopState(
      startMs = clampedStart,
      endMs = endMs,
      remaining = if (count <= 0) -1 else (count - 1).coerceAtLeast(0),
      gapMs = gapMs.coerceIn(0L, 5000L),
      initialCount = if (count <= 0) 0 else count,
    )
    prevPosMs = clampedStart
    mainPlayer.seekTo(clampedStart)
    onLoopStateChanged(true)
    emitState("loop_set")
  }

  fun clearLoop() {
    handler.removeCallbacks(gapResumeRunnable)
    loopState = null
    onLoopStateChanged(false)
    emitState("loop_cleared")
  }

  private fun restartFrom(positionMs: Long) {
    val target = positionMs.coerceAtLeast(0L)
    if (mainPlayer.playbackState == Player.STATE_IDLE) mainPlayer.prepare()
    pullbackTargetMs = -1L
    prevPosMs = target
    mainPlayer.seekTo(target)
    mainPlayer.playWhenReady = true
    schedulePulse()
  }

  private fun pullBackAndPause(targetMs: Long): Long {
    val clamped = targetMs.coerceAtLeast(0L)
    mainPlayer.playWhenReady = false
    pullbackTargetMs = clamped
    prevPosMs = clamped
    mainPlayer.seekTo(clamped)
    return clamped
  }

  fun checkBoundaries(forceEnded: Boolean): Boolean {
    if (!forceEnded && !mainPlayer.isPlaying) return false
    val pos = mainPlayer.currentPosition.coerceAtLeast(0L)
    val dur = mainPlayer.duration.takeIf { it > 0L } ?: pos
    val prev = prevPosMs

    // Reset lastFiredStopMs once playback has clearly moved away from the previous stop point.
    if (lastFiredStopMs > 0L && (pos > lastFiredStopMs + 100L || pos < lastFiredStopMs - 250L)) {
      lastFiredStopMs = -1L
    }

    // 1. One-shot holdAt ("listen again" inside "see this line")
    if (holdToMs > 0L) {
      val target = holdToMs
      val crossed = (prev < target && pos >= target) || (forceEnded && prev < target)
      if (crossed) {
        val effectiveEnd = if (forceEnded && target > dur) dur else target
        val drift = abs(pos - effectiveEnd)
        holdToMs = -1L
        val back = pullBackAndPause(effectiveEnd - PULLBACK_MS)
        emitEvent(
          "holdEnded",
          JSONObject()
            .put("positionMs", back)
            .put("holdToMs", target)
            .put("driftMs", drift),
        )
        return true
      }
    }

    // 2. Active single-sentence loop (drill or free-mode loop)
    val lp = loopState
    if (lp != null && !lp.waitingGap) {
      val crossed = (prev < lp.endMs && pos >= lp.endMs) || (forceEnded && dur >= lp.startMs && prev < lp.endMs)
      if (crossed) {
        val effectiveEnd = if (forceEnded && lp.endMs > dur) dur else lp.endMs
        val drift = abs(pos - effectiveEnd)
        lp.lastDriftMs = drift
        if (drift > lp.maxDriftMs) lp.maxDriftMs = drift
        lp.completedLoops++
        val back = (effectiveEnd - PULLBACK_MS).coerceAtLeast(lp.startMs)
        if (lp.remaining == 0) {
          pullBackAndPause(back)
          loopState = null
          onLoopStateChanged(false)
          emitEvent(
            "loopCompleted",
            JSONObject()
              .put("completedLoops", lp.completedLoops)
              .put("maxDriftMs", lp.maxDriftMs)
              .put("lastDriftMs", lp.lastDriftMs)
              .put("positionMs", back),
          )
          return true
        }
        if (lp.remaining > 0) lp.remaining--
        if (lp.gapMs > 0L) {
          lp.waitingGap = true
          pullBackAndPause(back)
          handler.removeCallbacks(gapResumeRunnable)
          handler.postDelayed(gapResumeRunnable, lp.gapMs)
          emitEvent(
            "loopTick",
            JSONObject()
              .put("completedLoops", lp.completedLoops)
              .put("remaining", lp.remaining)
              .put("driftMs", drift)
              .put("maxDriftMs", lp.maxDriftMs)
              .put("positionMs", back),
          )
        } else {
          emitEvent(
            "loopTick",
            JSONObject()
              .put("completedLoops", lp.completedLoops)
              .put("remaining", lp.remaining)
              .put("driftMs", drift)
              .put("maxDriftMs", lp.maxDriftMs)
              .put("positionMs", back),
          )
          restartFrom(lp.startMs)
        }
        return true
      }
    }

    // 3. Section-end stops (edge-triggered; supports multiple section boundaries)
    if (stops.isNotEmpty()) {
      val hitStop = stops.firstOrNull { stop ->
        stop != lastFiredStopMs && (
          (prev < stop && pos >= stop) ||
            (forceEnded && prev < stop && stop <= dur + 500L)
          )
      }
      if (hitStop != null) {
        val effectiveEnd = if (forceEnded && hitStop > dur) dur else hitStop
        sectionEndMs = hitStop
        sectionStopDriftMs = abs(pos - effectiveEnd)
        lastFiredStopMs = hitStop
        val back = pullBackAndPause(effectiveEnd - PULLBACK_MS)
        persistLastPosNow(back)
        emitEvent(
          "sectionEnded",
          JSONObject()
            .put("positionMs", back)
            .put("sectionEndMs", hitStop)
            .put("driftMs", sectionStopDriftMs),
        )
        return true
      }
    }

    // 4. Sentence-end autoPause (edge-triggered)
    if (autoPause && timeline.isNotEmpty() && autoPauseCueIdx in timeline.indices) {
      val cue = timeline[autoPauseCueIdx]
      val crossed = (prev < cue.endMs && pos >= cue.endMs) || (forceEnded && prev < cue.endMs)
      if (crossed) {
        val pausedIdx = autoPauseCueIdx
        val effectiveEnd = if (forceEnded && cue.endMs > dur) dur else cue.endMs
        val drift = abs(pos - effectiveEnd)
        autoPauseCueIdx = if (pausedIdx + 1 < timeline.size) pausedIdx + 1 else -1
        val back = pullBackAndPause((effectiveEnd - PULLBACK_MS).coerceAtLeast(cue.startMs))
        emitEvent(
          "sentencePaused",
          JSONObject()
            .put("index", pausedIdx)
            .put("lineId", cue.id)
            .put("positionMs", back)
            .put("driftMs", drift),
        )
        return true
      }
    }

    prevPosMs = pos

    if (!forceEnded) {
      val nowElapsed = SystemClock.elapsedRealtime()
      if (nowElapsed - lastTickEmitAtMs >= TICK_INTERVAL_MS) {
        lastTickEmitAtMs = nowElapsed
        emitRawEvent(
          "playbackTick",
          JSONObject()
            .put("mediaId", currentMediaId())
            .put("gen", currentGen())
            .put("positionMs", pos)
            .put("durationMs", dur.coerceAtLeast(0L))
            .put("playing", mainPlayer.isPlaying)
            .put("cueIndex", store.findCueIndex(timeline, pos)),
        )
      }
      if (nowElapsed - lastPosWriteAtMs >= LAST_POS_INTERVAL_MS && currentMediaId().isNotBlank() && pos > 0L) {
        persistLastPosNow(pos)
      }
    }
    return false
  }
}
