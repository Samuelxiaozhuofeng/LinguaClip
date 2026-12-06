// 安卓原生媒体源打开、文件元数据读取、音轨属性解析与无损重封装（remux）辅助工具。
package com.linguaclip.app

import android.content.Context
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaMuxer
import android.net.Uri
import android.os.Build
import android.provider.OpenableColumns
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.nio.ByteBuffer

/**
 * Low-level MediaExtractor / MediaMuxer helpers shared by MediaBridge and MediaWavDecoder.
 */
internal object MediaExtractorHelper {
  val UNSUPPORTED_CODECS = setOf(
    "audio/ac3",
    "audio/eac3",
    "audio/eac3-joc",
    "audio/vnd.dts",
    "audio/vnd.dts.hd",
    "audio/true-hd",
    "audio/ac4",
  )

  fun openExtractor(context: Context, input: String): MediaExtractor {
    val extractor = MediaExtractor()
    if (input.startsWith("content://")) {
      extractor.setDataSource(context, Uri.parse(input), null)
    } else if (input.startsWith("https://", ignoreCase = true)) {
      // Streamed starter / podcast episodes (review clips, AnkiDroid audio): HTTP range reads.
      extractor.setDataSource(input, emptyMap<String, String>())
    } else {
      FileInputStream(input).use { fis ->
        extractor.setDataSource(fis.fd)
      }
    }
    return extractor
  }

  fun queryFileMeta(context: Context, input: String): Triple<String, Long, String> {
    if (input.startsWith("content://")) {
      val uri = Uri.parse(input)
      var name = uri.lastPathSegment?.substringAfterLast('/') ?: "audio"
      var size = 0L
      val mime = runCatching { context.contentResolver.getType(uri) }.getOrNull() ?: ""
      runCatching {
        context.contentResolver.query(
          uri,
          arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE),
          null,
          null,
          null,
        )?.use { cursor ->
          if (cursor.moveToFirst()) {
            val nameIdx = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
            if (nameIdx >= 0 && !cursor.isNull(nameIdx)) {
              val n = cursor.getString(nameIdx)
              if (!n.isNullOrBlank()) name = n
            }
            val sizeIdx = cursor.getColumnIndex(OpenableColumns.SIZE)
            if (sizeIdx >= 0 && !cursor.isNull(sizeIdx)) {
              size = cursor.getLong(sizeIdx).coerceAtLeast(0L)
            }
          }
        }
      }
      return Triple(name, size, mime)
    }
    val f = File(input)
    return Triple(f.name.ifBlank { "audio" }, if (f.isFile) f.length() else 0L, "")
  }

  fun isTrackDefault(fmt: MediaFormat): Boolean {
    if (fmt.containsKey(MediaFormat.KEY_IS_DEFAULT)) {
      if (runCatching { fmt.getInteger(MediaFormat.KEY_IS_DEFAULT) }.getOrDefault(0) != 0) {
        return true
      }
    }
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && fmt.containsKey("selection-flags")) {
      val flags = runCatching { fmt.getInteger("selection-flags") }.getOrDefault(0)
      if ((flags and 1) != 0) return true
    }
    return false
  }

  fun trackToJson(
    index: Int,
    fmt: MediaFormat,
    mime: String,
    isDefault: Boolean,
    supported: Boolean,
  ): JSONObject = JSONObject()
    .put("index", index)
    .put("mime", mime)
    .put("language", if (fmt.containsKey(MediaFormat.KEY_LANGUAGE)) fmt.getString(MediaFormat.KEY_LANGUAGE) ?: "" else "")
    .put("sampleRate", if (fmt.containsKey(MediaFormat.KEY_SAMPLE_RATE)) fmt.getInteger(MediaFormat.KEY_SAMPLE_RATE) else 0)
    .put("channels", if (fmt.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) fmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT) else 0)
    .put("isDefault", isDefault)
    .put("supported", supported)

  fun remuxTrack(
    extractor: MediaExtractor,
    trackIdx: Int,
    fmt: MediaFormat,
    destPath: String,
    muxerFormat: Int,
    startUs: Long = 0L,
    endUs: Long = Long.MAX_VALUE,
    cancelled: (() -> Boolean)? = null,
  ) {
    if (cancelled?.invoke() == true) throw IllegalStateException("cancelled")
    val dest = File(destPath)
    dest.parentFile?.mkdirs()
    val tmp = File("${dest.absolutePath}.${System.nanoTime()}.tmp")  // own name per call: two cuts of one clip must not share it
    val muxer = MediaMuxer(tmp.absolutePath, muxerFormat)
    var started = false
    try {
      extractor.selectTrack(trackIdx)
      if (startUs > 0L) extractor.seekTo(startUs, MediaExtractor.SEEK_TO_PREVIOUS_SYNC)
      val outTrack = muxer.addTrack(fmt)
      muxer.start()
      started = true

      val maxSize = if (fmt.containsKey(MediaFormat.KEY_MAX_INPUT_SIZE)) {
        fmt.getInteger(MediaFormat.KEY_MAX_INPUT_SIZE).coerceAtLeast(256 * 1024)
      } else {
        256 * 1024
      }
      val buf = ByteBuffer.allocate(maxSize)
      val info = MediaCodec.BufferInfo()
      var basePts = Long.MIN_VALUE
      var written = 0

      while (true) {
        if (cancelled?.invoke() == true) throw IllegalStateException("cancelled")
        buf.clear()
        val sampleSize = extractor.readSampleData(buf, 0)
        if (sampleSize < 0) break
        val pts = extractor.sampleTime
        if (endUs != Long.MAX_VALUE && pts > endUs) break
        if (startUs == 0L || pts >= startUs || basePts != Long.MIN_VALUE) {
          if (basePts == Long.MIN_VALUE) basePts = pts
          buf.position(0)
          buf.limit(sampleSize)
          info.offset = 0
          info.size = sampleSize
          info.presentationTimeUs = (pts - basePts).coerceAtLeast(0L)
          info.flags = if ((extractor.sampleFlags and MediaExtractor.SAMPLE_FLAG_SYNC) != 0) {
            MediaCodec.BUFFER_FLAG_KEY_FRAME
          } else {
            0
          }
          muxer.writeSampleData(outTrack, buf, info)
          written++
        }
        extractor.advance()
      }
      if (written == 0) throw IllegalStateException("audio:empty_remux")
      muxer.stop()
      started = false
      MediaFileCommit.replace(tmp, dest, "audio:rename_failed")
    } catch (e: Exception) {
      if (started) runCatching { muxer.stop() }
      tmp.delete()
      throw e
    } finally {
      runCatching { muxer.release() }
    }
  }
}
