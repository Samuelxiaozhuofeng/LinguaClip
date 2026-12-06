// 使用 MediaCodec 将音频轨统一解码并重采样为 16kHz 单声道 PCM WAV（供云端转录静音切段）。
package com.linguaclip.app

import android.content.Context
import android.media.MediaCodec
import android.media.MediaFormat
import org.json.JSONObject
import java.io.BufferedOutputStream
import java.io.File
import java.io.FileOutputStream
import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * Decodes an arbitrary supported audio track to 16kHz mono PCM16 WAV,
 * handling both averaging downsampling (>16kHz) and linear interpolation upsampling (<16kHz).
 */
internal object MediaWavDecoder {
  fun decodeToWav16k(
    context: Context,
    input: String,
    outWavPath: String,
    cancelled: (() -> Boolean)? = null,
  ): JSONObject {
    if (cancelled?.invoke() == true) throw IllegalStateException("cancelled")
    val extractor = MediaExtractorHelper.openExtractor(context, input)
    try {
      var trackIdx = -1
      var fmt: MediaFormat? = null
      for (i in 0 until extractor.trackCount) {
        val f = extractor.getTrackFormat(i)
        val mime = f.getString(MediaFormat.KEY_MIME) ?: continue
        if (mime.startsWith("audio/")) {
          if (mime in MediaExtractorHelper.UNSUPPORTED_CODECS) {
            throw IllegalStateException("audio:unsupported_codec:$mime")
          }
          trackIdx = i
          fmt = f
          break
        }
      }
      if (trackIdx < 0 || fmt == null) throw IllegalStateException("audio:no_track")
      val mime = fmt.getString(MediaFormat.KEY_MIME)!!
      extractor.selectTrack(trackIdx)

      val dest = File(outWavPath)
      dest.parentFile?.mkdirs()
      val tmp = File("${dest.absolutePath}.tmp")
      val codec = MediaCodec.createDecoderByType(mime)
      var totalOutSamples = 0L
      var outStream: BufferedOutputStream? = null
      try {
        codec.configure(fmt, null, null, 0)
        codec.start()

        var srcRate = fmt.getInteger(MediaFormat.KEY_SAMPLE_RATE)
        var srcCh = fmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT).coerceAtLeast(1)
        outStream = BufferedOutputStream(FileOutputStream(tmp))
        outStream.write(ByteArray(44))

        val info = MediaCodec.BufferInfo()
        var inputDone = false
        var outputDone = false
        var acc = 0.0
        var accCount = 0
        var stepPos = 0.0
        var hasPrev = false
        var prevMono = 0.0
        var upPhase = 0.0
        var ratio = srcRate.toDouble() / 16000.0
        val shortBuf = ByteBuffer.allocate(8192).order(ByteOrder.LITTLE_ENDIAN)

        fun emitSample(v: Double) {
          shortBuf.putShort(v.toInt().coerceIn(-32768, 32767).toShort())
          totalOutSamples++
          if (shortBuf.remaining() < 2) {
            outStream!!.write(shortBuf.array(), 0, shortBuf.position())
            shortBuf.clear()
          }
        }

        while (!outputDone) {
          if (cancelled?.invoke() == true) throw IllegalStateException("cancelled")
          var progressed = false
          if (!inputDone) {
            val inIdx = codec.dequeueInputBuffer(0)
            if (inIdx >= 0) {
              progressed = true
              val inBuf = codec.getInputBuffer(inIdx)!!
              val n = extractor.readSampleData(inBuf, 0)
              if (n < 0) {
                codec.queueInputBuffer(inIdx, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                inputDone = true
              } else {
                codec.queueInputBuffer(inIdx, 0, n, extractor.sampleTime.coerceAtLeast(0L), 0)
                extractor.advance()
              }
            }
          }
          while (!outputDone) {
            val outIdx = codec.dequeueOutputBuffer(info, if (progressed) 0L else 2_000L)
            when {
              outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
                progressed = true
                val of = codec.outputFormat
                if (of.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
                  srcRate = of.getInteger(MediaFormat.KEY_SAMPLE_RATE)
                  ratio = srcRate.toDouble() / 16000.0
                }
                if (of.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
                  srcCh = of.getInteger(MediaFormat.KEY_CHANNEL_COUNT).coerceAtLeast(1)
                }
              }
              outIdx >= 0 -> {
                progressed = true
                val outBuf = codec.getOutputBuffer(outIdx)
                if (outBuf != null && info.size > 0) {
                  outBuf.position(info.offset)
                  outBuf.limit(info.offset + info.size)
                  val shorts = outBuf.slice().order(ByteOrder.LITTLE_ENDIAN).asShortBuffer()
                  val frames = shorts.remaining() / srcCh
                  for (f in 0 until frames) {
                    var sum = 0
                    for (c in 0 until srcCh) sum += shorts.get().toInt()
                    val mono = sum.toDouble() / srcCh
                    when {
                      srcRate == 16000 -> emitSample(mono)
                      ratio < 1.0 -> {
                        // Linear interpolation upsampling (e.g. 8kHz / 11.025kHz -> 16kHz)
                        if (!hasPrev) {
                          prevMono = mono
                          hasPrev = true
                        } else {
                          while (upPhase < 1.0) {
                            emitSample(prevMono + (mono - prevMono) * upPhase)
                            upPhase += ratio
                          }
                          upPhase -= 1.0
                          prevMono = mono
                        }
                      }
                      else -> {
                        // Averaging downsampler (>16kHz -> 16kHz)
                        acc += mono
                        accCount++
                        stepPos += 1.0
                        if (stepPos >= ratio) {
                          stepPos -= ratio
                          emitSample(acc / accCount)
                          acc = 0.0
                          accCount = 0
                        }
                      }
                    }
                  }
                }
                codec.releaseOutputBuffer(outIdx, false)
                if ((info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) outputDone = true
              }
              else -> break
            }
          }
        }
        if (ratio < 1.0 && hasPrev) {
          emitSample(prevMono)
        }
        if (shortBuf.position() > 0) {
          outStream.write(shortBuf.array(), 0, shortBuf.position())
        }
        outStream.flush()
        outStream.close()
        outStream = null
        AudioEncodeUtil.patchWavHeader(tmp, totalOutSamples, 16000, 1)
        MediaFileCommit.replace(tmp, dest, "audio:rename_failed")
      } catch (e: Exception) {
        runCatching { outStream?.close() }
        tmp.delete()
        throw e
      } finally {
        runCatching { codec.stop() }
        runCatching { codec.release() }
      }
      return JSONObject()
        .put("wavPath", dest.absolutePath)
        .put("samples", totalOutSamples)
        .put("durationMs", totalOutSamples * 1000L / 16000L)
        .put("sizeBytes", dest.length())
    } finally {
      extractor.release()
    }
  }
}
