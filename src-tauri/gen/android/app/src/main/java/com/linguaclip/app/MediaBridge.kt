// 安卓原生媒体管线门面：音轨探测、SAF 流式拷贝、抽音轨、16kHz WAV 解码、AAC 压片与片段裁剪。
package com.linguaclip.app

import android.content.Context
import android.media.MediaFormat
import android.media.MediaMuxer
import android.net.Uri
import android.os.Build
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream

/**
 * Native Android media pipeline using MediaExtractor / MediaMuxer / MediaCodec:
 * - Track probing with display name, size, default-track flag, and codec support detection
 * - Lossless audio-track extraction (AAC -> .m4a; Opus/Vorbis -> .webm on API 29+, AAC fallback on API 24-28; MP3 -> .mp3)
 * - Transcoding lossless audiobooks (FLAC/WAV) to compact 96kbps stereo AAC .m4a
 * - Unified 16kHz mono PCM WAV decoding (handles both downsampling >16kHz and linear upsampling <16kHz)
 * - Lossless/transcoded audio clip cutting for review cards (replaces desktop ffmpeg clips.rs)
 */
object MediaBridge {
  fun probeTracks(context: Context, input: String): JSONObject {
    val (displayName, sizeBytes, resolverMime) = MediaExtractorHelper.queryFileMeta(context, input)
    val extractor = MediaExtractorHelper.openExtractor(context, input)
    try {
      val trackArr = JSONArray()
      var firstDefaultSupported = -1
      var firstSupported = -1
      var firstMime = ""
      var audioIdx = 0
      for (i in 0 until extractor.trackCount) {
        val fmt = extractor.getTrackFormat(i)
        val mime = fmt.getString(MediaFormat.KEY_MIME) ?: continue
        if (!mime.startsWith("audio/")) continue
        if (firstMime.isEmpty()) firstMime = mime
        val isDef = MediaExtractorHelper.isTrackDefault(fmt)
        val supported = mime !in MediaExtractorHelper.UNSUPPORTED_CODECS
        if (supported && firstSupported < 0) firstSupported = audioIdx
        if (isDef && supported && firstDefaultSupported < 0) firstDefaultSupported = audioIdx
        trackArr.put(MediaExtractorHelper.trackToJson(audioIdx, fmt, mime, isDef, supported))
        audioIdx++
      }
      val defaultTrackIndex = if (firstDefaultSupported >= 0) firstDefaultSupported else firstSupported
      return JSONObject()
        .put("displayName", displayName)
        .put("sizeBytes", sizeBytes)
        .put("mime", resolverMime.ifBlank { firstMime })
        .put("tracks", trackArr)
        .put("defaultTrackIndex", defaultTrackIndex)
    } finally {
      extractor.release()
    }
  }

  fun copyUriToPath(
    context: Context,
    uriStr: String,
    destPath: String,
    cancelled: (() -> Boolean)? = null,
  ): JSONObject {
    if (cancelled?.invoke() == true) throw IllegalStateException("cancelled")
    val dest = File(destPath)
    dest.parentFile?.mkdirs()
    val tmp = File("${dest.absolutePath}.tmp")
    val stream = if (uriStr.startsWith("content://")) {
      context.contentResolver.openInputStream(Uri.parse(uriStr))
        ?: throw IllegalStateException("file:unreadable")
    } else {
      FileInputStream(uriStr)
    }
    var total = 0L
    try {
      stream.use { input ->
        BufferedOutputStream(FileOutputStream(tmp)).use { out ->
          val buf = ByteArray(64 * 1024)
          while (true) {
            if (cancelled?.invoke() == true) throw IllegalStateException("cancelled")
            val n = input.read(buf)
            if (n <= 0) break
            out.write(buf, 0, n)
            total += n
          }
          out.flush()
        }
      }
      MediaFileCommit.replace(tmp, dest, "file:rename_failed")
    } catch (e: Exception) {
      tmp.delete()
      throw e
    }
    return JSONObject().put("path", dest.absolutePath).put("sizeBytes", total)
  }

  fun extractAudio(
    context: Context,
    input: String,
    outStemPath: String,
    requestedTrack: Int = -1,
    cancelled: (() -> Boolean)? = null,
  ): JSONObject {
    if (cancelled?.invoke() == true) throw IllegalStateException("cancelled")
    val (displayName, _, _) = MediaExtractorHelper.queryFileMeta(context, input)
    val extractor = MediaExtractorHelper.openExtractor(context, input)
    try {
      val tracks = mutableListOf<Pair<Int, MediaFormat>>()
      var hasVideoTrack = false
      for (i in 0 until extractor.trackCount) {
        val fmt = extractor.getTrackFormat(i)
        val mime = fmt.getString(MediaFormat.KEY_MIME) ?: continue
        if (mime.startsWith("video/")) {
          hasVideoTrack = true
        } else if (mime.startsWith("audio/")) {
          tracks.add(i to fmt)
        }
      }
      if (tracks.isEmpty()) throw IllegalStateException("audio:no_track")

      val trackArr = JSONArray()
      var firstDefaultSupported = -1
      var firstSupported = -1
      tracks.forEachIndexed { idx, (_, fmt) ->
        val m = fmt.getString(MediaFormat.KEY_MIME) ?: ""
        val isDef = MediaExtractorHelper.isTrackDefault(fmt)
        val supported = m !in MediaExtractorHelper.UNSUPPORTED_CODECS
        if (supported && firstSupported < 0) firstSupported = idx
        if (isDef && supported && firstDefaultSupported < 0) firstDefaultSupported = idx
        trackArr.put(MediaExtractorHelper.trackToJson(idx, fmt, m, isDef, supported))
      }

      val chosenIdx = when {
        requestedTrack in tracks.indices -> requestedTrack
        firstDefaultSupported >= 0 -> firstDefaultSupported
        firstSupported >= 0 -> firstSupported
        else -> 0
      }
      val chosenPair = tracks[chosenIdx]
      val trackIdx = chosenPair.first
      val fmt = chosenPair.second
      val mime = fmt.getString(MediaFormat.KEY_MIME) ?: ""
      if (mime in MediaExtractorHelper.UNSUPPORTED_CODECS) {
        throw IllegalStateException("audio:unsupported_codec:$mime")
      }
      val durationUs = if (fmt.containsKey(MediaFormat.KEY_DURATION)) fmt.getLong(MediaFormat.KEY_DURATION) else 0L

      val canWebmMux = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
      val isStandaloneMp3 = mime == MediaFormat.MIMETYPE_AUDIO_MPEG && (
        input.lowercase().endsWith(".mp3") ||
          displayName.lowercase().endsWith(".mp3") ||
          (!hasVideoTrack && tracks.size == 1)
        )
      val (outPath, lossless) = when {
        mime == MediaFormat.MIMETYPE_AUDIO_AAC -> {
          val dest = "$outStemPath.m4a"
          MediaExtractorHelper.remuxTrack(
            extractor,
            trackIdx,
            fmt,
            dest,
            MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4,
            cancelled = cancelled,
          )
          dest to true
        }
        (mime == MediaFormat.MIMETYPE_AUDIO_OPUS || mime == MediaFormat.MIMETYPE_AUDIO_VORBIS) && canWebmMux -> {
          val dest = "$outStemPath.webm"
          MediaExtractorHelper.remuxTrack(
            extractor,
            trackIdx,
            fmt,
            dest,
            MediaMuxer.OutputFormat.MUXER_OUTPUT_WEBM,
            cancelled = cancelled,
          )
          dest to true
        }
        isStandaloneMp3 -> {
          val dest = "$outStemPath.mp3"
          copyUriToPath(context, input, dest, cancelled)
          dest to true
        }
        else -> {
          // Lossless audiobooks (FLAC/WAV), API 24-28 Opus/Vorbis, or non-remuxable tracks -> 96kbps stereo AAC (~43MB/hr)
          val dest = "$outStemPath.m4a"
          AudioEncodeUtil.transcodeTrackToAac(
            extractor,
            trackIdx,
            fmt,
            dest,
            bitrate = 96_000,
            forceMono16k = false,
            cancelled = cancelled,
          )
          dest to false
        }
      }

      val outFile = File(outPath)
      return JSONObject()
        .put("path", outFile.absolutePath)
        .put("mime", mime)
        .put("lossless", lossless)
        .put("durationMs", durationUs / 1000L)
        .put("sizeBytes", outFile.length())
        .put("tracks", trackArr)
    } finally {
      extractor.release()
    }
  }

  fun decodeToWav16k(
    context: Context,
    input: String,
    outWavPath: String,
    cancelled: (() -> Boolean)? = null,
  ): JSONObject = MediaWavDecoder.decodeToWav16k(context, input, outWavPath, cancelled)

  fun compressPieceAac(
    wavPath: String,
    fromSample: Long,
    toSample: Long,
    outM4aPath: String,
    bitrate: Int = 32_000,
    cancelled: (() -> Boolean)? = null,
  ): JSONObject = AudioEncodeUtil.compressPieceAac(wavPath, fromSample, toSample, outM4aPath, bitrate, cancelled)

  fun cutAudioClip(context: Context, input: String, startMs: Long, endMs: Long, outM4aPath: String): JSONObject {
    val extractor = MediaExtractorHelper.openExtractor(context, input)
    try {
      var trackIdx = -1
      var fmt: MediaFormat? = null
      for (i in 0 until extractor.trackCount) {
        val f = extractor.getTrackFormat(i)
        val mime = f.getString(MediaFormat.KEY_MIME) ?: continue
        if (mime.startsWith("audio/")) {
          trackIdx = i
          fmt = f
          break
        }
      }
      if (trackIdx < 0 || fmt == null) throw IllegalStateException("audio:no_track")
      val mime = fmt.getString(MediaFormat.KEY_MIME) ?: ""
      val sUs = (startMs * 1000L).coerceAtLeast(0L)
      val eUs = (endMs * 1000L).coerceAtLeast(sUs + 100_000L)
      if (mime == MediaFormat.MIMETYPE_AUDIO_AAC) {
        MediaExtractorHelper.remuxTrack(
          extractor,
          trackIdx,
          fmt,
          outM4aPath,
          MediaMuxer.OutputFormat.MUXER_OUTPUT_MPEG_4,
          sUs,
          eUs,
        )
      } else {
        AudioEncodeUtil.transcodeTrackToAac(
          extractor,
          trackIdx,
          fmt,
          outM4aPath,
          bitrate = 96_000,
          forceMono16k = false,
          startUs = sUs,
          endUs = eUs,
        )
      }
      val outFile = File(outM4aPath)
      return JSONObject()
        .put("path", outFile.absolutePath)
        .put("sizeBytes", outFile.length())
        .put("durationMs", (eUs - sUs) / 1000L)
    } finally {
      extractor.release()
    }
  }
}
