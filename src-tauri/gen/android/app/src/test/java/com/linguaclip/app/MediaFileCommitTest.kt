// 安卓媒体成品落盘回归：固定名 MP3、带 nanoTime 的临时文件、已有目标都原子替换；替换失败旧文件不丢。
package com.linguaclip.app

import java.io.File
import java.io.FileOutputStream
import java.nio.file.Files
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class MediaFileCommitTest {
  private fun dir(): File = Files.createTempDirectory("lc-media").toFile()

  @Test
  fun fixedNameMp3ReplacesExistingTarget() {
    val root = dir()
    val dest = File(root, "ep.mp3").apply { writeText("OLD") }
    val tmp = File("${dest.absolutePath}.tmp").apply { writeText("NEW") }
    MediaFileCommit.replace(tmp, dest, "file:rename_failed")
    assertEquals("NEW", dest.readText())
    assertFalse(tmp.exists())
  }

  @Test
  fun nanoTimeTempReplacesExistingTargetAndCreatesMissingOne() {
    val root = dir()
    val dest = File(root, "ep.m4a").apply { writeText("OLD") }
    val tmp = File("${dest.absolutePath}.${System.nanoTime()}.tmp").apply { writeText("NEW") }
    MediaFileCommit.replace(tmp, dest, "audio:rename_failed")
    assertEquals("NEW", dest.readText())
    assertFalse(tmp.exists())

    val fresh = File(root, "other.m4a")
    val freshTmp = File("${fresh.absolutePath}.${System.nanoTime()}.tmp").apply { writeText("ONLY") }
    MediaFileCommit.replace(freshTmp, fresh, "audio:rename_failed")
    assertEquals("ONLY", fresh.readText())
  }

  // The import <id> and repick-<id> share mediaDir/<id>: if the running job's temp vanished while
  // it was still writing through an open handle, the commit fails and the old audio stays.
  @Test
  fun failedReplaceKeepsTheOldTarget() {
    val root = dir()
    val dest = File(root, "ep.mp3").apply { writeText("OLD") }
    val tmp = File("${dest.absolutePath}.tmp")
    FileOutputStream(tmp).use { out ->
      out.write("NEW".toByteArray())
      assertTrue(tmp.delete())
    }
    try {
      MediaFileCommit.replace(tmp, dest, "file:rename_failed")
      fail("a missing temp must not commit")
    } catch (e: IllegalStateException) {
      assertEquals("file:rename_failed", e.message)
    }
    assertTrue("old target must survive a failed commit", dest.isFile)
    assertEquals("OLD", dest.readText())
  }
}
