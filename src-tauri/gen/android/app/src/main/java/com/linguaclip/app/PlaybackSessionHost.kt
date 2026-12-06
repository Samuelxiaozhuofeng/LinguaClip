// 负责 MediaSession 搭建、受信任控制器鉴权、通知栏自定义按钮与耳机切句映射。
package com.linguaclip.app

import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.view.KeyEvent
import androidx.annotation.OptIn
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.session.CommandButton
import androidx.media3.session.MediaSession
import androidx.media3.session.SessionCommand
import androidx.media3.session.SessionResult
import com.google.common.collect.ImmutableList
import com.google.common.util.concurrent.Futures
import com.google.common.util.concurrent.ListenableFuture

/**
 * Owns MediaSession wiring, trusted-controller enforcement, ForwardingPlayer prev/next sentence
 * mapping, headset/Bluetooth media button interception, and notification custom action layout.
 */
@OptIn(UnstableApi::class)
internal class PlaybackSessionHost(
  private val context: Context,
  mainPlayer: ExoPlayer,
  private val onJumpSentence: (Int) -> Unit,
  private val onMarkMissed: () -> Unit,
  private val onToggleLoop: () -> Unit,
) {
  companion object {
    private val TRUSTED_SYSTEM_PACKAGES = setOf(
      "com.android.systemui",
      "android",
      "com.google.android.projection.gearhead",
      "com.google.android.wearable.app",
    )
  }

  var session: MediaSession? = null
    private set

  init {
    val wrappedPlayer = object : ForwardingPlayer(mainPlayer) {
      override fun getAvailableCommands(): Player.Commands {
        return super.getAvailableCommands().buildUpon()
          .add(COMMAND_SEEK_TO_NEXT)
          .add(COMMAND_SEEK_TO_NEXT_MEDIA_ITEM)
          .add(COMMAND_SEEK_TO_PREVIOUS)
          .add(COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM)
          .build()
      }

      override fun isCommandAvailable(command: Int): Boolean {
        return when (command) {
          COMMAND_SEEK_TO_NEXT, COMMAND_SEEK_TO_NEXT_MEDIA_ITEM,
          COMMAND_SEEK_TO_PREVIOUS, COMMAND_SEEK_TO_PREVIOUS_MEDIA_ITEM -> true
          else -> super.isCommandAvailable(command)
        }
      }

      override fun seekToNext() = onJumpSentence(+1)
      override fun seekToNextMediaItem() = onJumpSentence(+1)
      override fun seekToPrevious() = onJumpSentence(-1)
      override fun seekToPreviousMediaItem() = onJumpSentence(-1)
    }

    val markCmd = SessionCommand(PlaybackService.ACTION_MARK_MISSED, Bundle.EMPTY)
    val loopCmd = SessionCommand(PlaybackService.ACTION_TOGGLE_LOOP, Bundle.EMPTY)

    val launchIntent = context.packageManager.getLaunchIntentForPackage(context.packageName)
    val sessionActivity = launchIntent?.let {
      PendingIntent.getActivity(
        context,
        0,
        it,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
      )
    }

    val sessionBuilder = MediaSession.Builder(context, wrappedPlayer)
      .setCallback(object : MediaSession.Callback {
        override fun onConnect(
          session: MediaSession,
          controller: MediaSession.ControllerInfo,
        ): MediaSession.ConnectionResult {
          val builder = MediaSession.ConnectionResult.DEFAULT_SESSION_COMMANDS.buildUpon()
          if (isTrustedController(session, controller)) {
            builder.add(markCmd).add(loopCmd)
          }
          return MediaSession.ConnectionResult.AcceptedResultBuilder(session)
            .setAvailableSessionCommands(builder.build())
            .build()
        }

        override fun onCustomCommand(
          session: MediaSession,
          controller: MediaSession.ControllerInfo,
          customCommand: SessionCommand,
          args: Bundle,
        ): ListenableFuture<SessionResult> {
          if (!isTrustedController(session, controller)) {
            return Futures.immediateFuture(SessionResult(SessionResult.RESULT_ERROR_PERMISSION_DENIED))
          }
          when (customCommand.customAction) {
            PlaybackService.ACTION_MARK_MISSED -> onMarkMissed()
            PlaybackService.ACTION_TOGGLE_LOOP -> onToggleLoop()
          }
          return Futures.immediateFuture(SessionResult(SessionResult.RESULT_SUCCESS))
        }

        override fun onMediaButtonEvent(
          session: MediaSession,
          controllerInfo: MediaSession.ControllerInfo,
          intent: Intent,
        ): Boolean {
          if (!isTrustedController(session, controllerInfo)) {
            return false
          }
          @Suppress("DEPRECATION")
          val ev = intent.getParcelableExtra<KeyEvent>(Intent.EXTRA_KEY_EVENT)
          if (ev != null) {
            // Preserve Media3 default single/double-tap handling for HEADSETHOOK / MEDIA_PLAY_PAUSE
            // (double-tap routes to ForwardingPlayer.seekToNext() -> jumpSentence(+1)).
            when (ev.keyCode) {
              KeyEvent.KEYCODE_MEDIA_NEXT -> {
                if (ev.action == KeyEvent.ACTION_DOWN && ev.repeatCount == 0) {
                  onJumpSentence(+1)
                }
                return true
              }
              KeyEvent.KEYCODE_MEDIA_PREVIOUS -> {
                if (ev.action == KeyEvent.ACTION_DOWN && ev.repeatCount == 0) {
                  onJumpSentence(-1)
                }
                return true
              }
            }
          }
          return super.onMediaButtonEvent(session, controllerInfo, intent)
        }
      })

    if (sessionActivity != null) sessionBuilder.setSessionActivity(sessionActivity)
    session = sessionBuilder.build()
    updateCustomLayout(loopActive = false)
  }

  private fun isTrustedController(session: MediaSession, controller: MediaSession.ControllerInfo): Boolean {
    return controller.packageName == context.packageName ||
      session.isMediaNotificationController(controller) ||
      controller.isTrusted ||
      controller.packageName in TRUSTED_SYSTEM_PACKAGES
  }

  fun updateCustomLayout(loopActive: Boolean) {
    val activeSession = session ?: return
    val markBtn = CommandButton.Builder()
      .setDisplayName("记难点")
      .setIconResId(R.drawable.ic_mark_missed)
      .setSessionCommand(SessionCommand(PlaybackService.ACTION_MARK_MISSED, Bundle.EMPTY))
      .build()
    val loopBtn = CommandButton.Builder()
      .setDisplayName(if (loopActive) "取消循环" else "单句循环")
      .setIconResId(R.drawable.ic_loop_sentence)
      .setSessionCommand(SessionCommand(PlaybackService.ACTION_TOGGLE_LOOP, Bundle.EMPTY))
      .build()
    activeSession.setCustomLayout(ImmutableList.of(markBtn, loopBtn))
  }

  fun release() {
    session?.release()
    session = null
  }
}
