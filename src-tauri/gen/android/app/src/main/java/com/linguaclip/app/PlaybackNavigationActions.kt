// 负责切句、锁屏记难点与单句循环切换等播控动作。
package com.linguaclip.app

import androidx.media3.exoplayer.ExoPlayer
import org.json.JSONObject
import java.util.UUID

/**
 * Handles sentence navigation (next/prev cue or 5s fallback), lockscreen "记难点" persistence,
 * and single-sentence loop toggling triggered from MediaSession or bridge custom actions.
 */
internal class PlaybackNavigationActions(
  private val mainPlayer: ExoPlayer,
  private val store: PlaybackEventStore,
  private val tracker: PlaybackBoundaryTracker,
  private val currentSource: () -> String,
  private val seekTo: (Long) -> Unit,
  private val snapshot: () -> JSONObject,
  private val withMeta: (JSONObject) -> JSONObject,
  private val emitRawEvent: (String, JSONObject) -> Unit,
) {
  fun triggerCustomAction(action: String): JSONObject {
    return when (action) {
      PlaybackService.ACTION_MARK_MISSED, "mark_missed" -> handleMarkMissed()
      PlaybackService.ACTION_TOGGLE_LOOP, "toggle_loop" -> {
        handleToggleLoop()
        snapshot()
      }
      PlaybackService.ACTION_NEXT_SENTENCE, "next" -> {
        jumpSentence(+1)
        snapshot()
      }
      PlaybackService.ACTION_PREV_SENTENCE, "prev" -> {
        jumpSentence(-1)
        snapshot()
      }
      else -> throw IllegalArgumentException("unknown action: $action")
    }
  }

  fun jumpSentence(delta: Int) {
    val timeline = tracker.timeline
    if (timeline.isEmpty()) {
      seekTo((mainPlayer.currentPosition + delta * 5000L).coerceAtLeast(0L))
      return
    }
    val lp = tracker.loopState
    val wasActive = mainPlayer.isPlaying || mainPlayer.playWhenReady || (lp?.waitingGap == true)
    val next = store.findJumpIndex(timeline, mainPlayer.currentPosition, lp, tracker.navIds, delta)
    if (next !in timeline.indices) return
    val cue = timeline[next]
    if (lp != null) {
      tracker.setLoop(cue.startMs, cue.endMs, count = lp.initialCount, gapMs = lp.gapMs)
      if (wasActive) {
        mainPlayer.playWhenReady = true
        tracker.schedulePulse()
      }
    } else {
      seekTo(cue.startMs)
      if (wasActive) {
        mainPlayer.playWhenReady = true
        tracker.schedulePulse()
      }
    }
    emitRawEvent(
      "sentenceJumped",
      withMeta(
        JSONObject()
          .put("index", next)
          .put("lineId", cue.id)
          .put("startMs", cue.startMs)
          .put("delta", delta),
      ),
    )
  }

  fun handleMarkMissed(): JSONObject {
    val timeline = tracker.timeline
    val pos = mainPlayer.currentPosition.coerceAtLeast(0L)
    val idx = store.findMarkCueIndex(timeline, pos, tracker.loopState, mainPlayer.isPlaying)
    val cue = if (idx in timeline.indices) timeline[idx] else null
    val ev = withMeta(
      JSONObject()
        .put("id", UUID.randomUUID().toString())
        .put("type", "mark_missed")
        .put("source", currentSource())
        .put("index", idx)
        .put("lineId", cue?.id ?: -1)
        .put("startMs", cue?.startMs ?: pos)
        .put("endMs", cue?.endMs ?: (pos + 2000L))
        .put("positionMs", pos)
        .put("text", cue?.text ?: "")
        .put("ts", System.currentTimeMillis()),
    )
    store.appendEvent(ev)
    emitRawEvent("bgEvent", ev)
    return ev
  }

  fun handleToggleLoop() {
    if (tracker.loopState != null) {
      tracker.clearLoop()
      return
    }
    val timeline = tracker.timeline
    val idx = store.findCueIndex(timeline, mainPlayer.currentPosition)
    if (idx in timeline.indices) {
      val cue = timeline[idx]
      tracker.setLoop(cue.startMs, cue.endMs, count = 0, gapMs = 300L)
    }
  }
}
