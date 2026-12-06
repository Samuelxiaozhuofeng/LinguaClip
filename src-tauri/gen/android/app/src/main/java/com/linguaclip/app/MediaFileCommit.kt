// 安卓媒体管线成品落盘：临时文件在同目录原子替换目标，失败时旧文件原样保留。
package com.linguaclip.app

import java.io.File

internal object MediaFileCommit {
  /**
   * Moves the finished [tmp] onto [dest] in one step. Same directory, so `rename(2)` replaces an
   * existing [dest] atomically: readers see the old file or the new one, never none. Deleting
   * [dest] first (the old way) lost it whenever the rename then failed, e.g. because the temp had
   * been removed meanwhile. On failure this throws [errorCode] and [dest] is left as it was; the
   * caller's catch deletes its own [tmp].
   */
  fun replace(tmp: File, dest: File, errorCode: String) {
    if (!tmp.isFile || !tmp.renameTo(dest)) throw IllegalStateException(errorCode)
  }
}
