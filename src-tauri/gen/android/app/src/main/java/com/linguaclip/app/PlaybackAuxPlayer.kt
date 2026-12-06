// 负责副声道 ExoPlayer（词典发音 / Edge TTS），不抢音频焦点、不掉通知栏。
package com.linguaclip.app

import android.content.Context
import android.net.Uri
import androidx.media3.common.AudioAttributes
import androidx.media3.common.MediaItem
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import org.json.JSONObject
import java.io.File

/**
 * Secondary non-focus-stealing ExoPlayer for dictionary pronunciation and Edge TTS.
 * Optionally pauses main playback before speaking and notifies JS when playback finishes.
 */
internal class PlaybackAuxPlayer(
  context: Context,
  private val cacheDir: File,
  speechAttrs: AudioAttributes,
  private val toUri: (String) -> Uri,
  private val isMainPlaying: () -> Boolean,
  private val pauseMain: () -> Unit,
  private val emitEvent: (String, JSONObject) -> Unit,
) {
  private val player: ExoPlayer = ExoPlayer.Builder(context)
    .setAudioAttributes(speechAttrs, /* handleAudioFocus = */ false)
    .build()

  private var resumeMainAfterAux: Boolean = false

  val isPlaying: Boolean
    get() = player.isPlaying

  init {
    player.addListener(object : Player.Listener {
      override fun onPlaybackStateChanged(playbackState: Int) {
        if (playbackState == Player.STATE_ENDED || playbackState == Player.STATE_IDLE) {
          val shouldResume = resumeMainAfterAux
          resumeMainAfterAux = false
          emitEvent("auxEnded", JSONObject().put("resumeMain", shouldResume))
        }
      }
    })
  }

  fun play(source: String, pauseMainPlayback: Boolean = true) {
    if (!player.isPlaying) {
      if (pauseMainPlayback && isMainPlaying()) {
        resumeMainAfterAux = true
        pauseMain()
      } else {
        resumeMainAfterAux = false
      }
    }
    player.setMediaItem(MediaItem.fromUri(toUri(source)))
    player.prepare()
    player.playWhenReady = true
    emitEvent("auxStarted", JSONObject().put("source", source))
  }

  fun playBytes(bytes: ByteArray, ext: String = "mp3", pauseMainPlayback: Boolean = false) {
    if (bytes.isEmpty() || bytes.size > 2 * 1024 * 1024) {
      throw IllegalArgumentException("aux:bad_size")
    }
    val safeExt = ext.lowercase().filter { it in 'a'..'z' || it in '0'..'9' }.ifEmpty { "mp3" }
    player.stop()
    val tmp = File(cacheDir, "aux_word.tmp")
    val dst = File(cacheDir, "aux_word.$safeExt")
    tmp.writeBytes(bytes)
    if (!tmp.renameTo(dst)) {
      tmp.delete()
      throw IllegalStateException("aux:rename_failed")
    }
    play(dst.absolutePath, pauseMainPlayback)
  }

  fun stop() {
    resumeMainAfterAux = false
    player.stop()
  }

  fun release() {
    player.release()
  }
}
