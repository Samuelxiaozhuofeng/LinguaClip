package com.linguaclip.app

import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.drawable.ColorDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.view.View
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import org.json.JSONObject
import java.io.File

class MainActivity : TauriActivity() {
  private var linguaBridge: LinguaBridge? = null
  private var queuedShare: JSONObject? = null
  private var queuedLaunch: String? = null
  private var queuedVerifyVideo: String? = null
  private var appliedTheme: Pair<Boolean, String?>? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
    val contentView = findViewById<View>(android.R.id.content)
    val sysDark = (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES
    applySystemTheme(sysDark, null, record = false)
    // The content view already pads away the system bars, cutout and keyboard. Hand the WebView insets with
    // the bars / cutout zeroed, or it reports them again as CSS env(safe-area-inset-*) and the page
    // pads the status bar twice (≈10% blank strip on top). The IME inset passes through unchanged.
    ViewCompat.setOnApplyWindowInsetsListener(contentView) { view, insets ->
      val bars = insets.getInsets(
        WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime(),
      )
      view.setPadding(bars.left, bars.top, bars.right, bars.bottom)
      WindowInsetsCompat.Builder(insets)
        .setInsets(WindowInsetsCompat.Type.systemBars(), Insets.NONE)
        .setInsets(WindowInsetsCompat.Type.displayCutout(), Insets.NONE)
        .setDisplayCutout(null)
        .build()
    }
    persistDeviceIdentity()
    captureShareIntent(intent)
    captureLaunchIntent(intent)
    captureVerifyIntent(intent)
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    captureShareIntent(intent)
    captureLaunchIntent(intent)
    captureVerifyIntent(intent)
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    appliedTheme?.let { (dark, colorHex) -> applySystemTheme(dark, colorHex, record = false) }
  }

  fun applySystemTheme(dark: Boolean, colorHex: String? = null, record: Boolean = true) {
    if (record) appliedTheme = dark to colorHex
    val fallback = if (dark) Color.parseColor("#171615") else Color.parseColor("#FAFAFA")
    val bg = colorHex
      ?.takeIf { HEX_COLOR_RE.matches(it) }
      ?.let { runCatching { Color.parseColor(it) }.getOrNull() }
      ?: fallback
    window.setBackgroundDrawable(ColorDrawable(bg))
    window.decorView.setBackgroundColor(bg)
    findViewById<View>(android.R.id.content)?.setBackgroundColor(bg)
    @Suppress("DEPRECATION")
    window.statusBarColor = Color.TRANSPARENT
    // API 24/25 can't draw dark nav-bar buttons, so in light mode keep enableEdgeToEdge's dark scrim
    // (re-set explicitly: after a dark→light switch the bar would otherwise stay transparent).
    @Suppress("DEPRECATION")
    window.navigationBarColor =
      if (dark || Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) Color.TRANSPARENT else LEGACY_NAV_SCRIM
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      window.isNavigationBarContrastEnforced = false
    }
    val controller = WindowCompat.getInsetsController(window, window.decorView)
    controller.isAppearanceLightStatusBars = !dark
    controller.isAppearanceLightNavigationBars = !dark
  }

  override fun onWebViewCreate(webView: WebView) {
    super.onWebViewCreate(webView)
    if (isDebuggable()) WebView.setWebContentsDebuggingEnabled(true)
    val bridge = LinguaBridge(this, webView)
    linguaBridge = bridge
    webView.addJavascriptInterface(bridge, "LinguaAndroid")
    bridge.attach()
    installBackNavigation(webView)
    queuedShare?.let {
      bridge.setPendingShare(it)
      queuedShare = null
    }
    queuedLaunch?.let {
      bridge.setPendingLaunch(it)
      queuedLaunch = null
    }
    if (isDebuggable()) {
      queuedVerifyVideo?.let { path ->
        queuedVerifyVideo = null
        webView.postDelayed({ bridge.emit("runPhase0Verify", JSONObject().put("videoPath", path)) }, 1500L)
      }
    }
  }

  // System back = the page's own history (mobile/App.tsx pushes one entry per page: study page,
  // non-home tab, episodes); with nothing left to go back to, the system default (leave the app).
  // TauriActivity turns WryActivity's own handling off, so without this every back press quit the app.
  private fun installBackNavigation(webView: WebView) {
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        if (webView.canGoBack()) {
          webView.goBack()
        } else {
          isEnabled = false
          onBackPressedDispatcher.onBackPressed()
          isEnabled = true
        }
      }
    })
  }

  private fun isDebuggable(): Boolean =
    (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0

  private fun captureVerifyIntent(intent: Intent?) {
    if (!isDebuggable()) return
    val path = intent?.getStringExtra("verify_video") ?: return
    val bridge = linguaBridge
    if (bridge != null) {
      bridge.emit("runPhase0Verify", JSONObject().put("videoPath", path))
    } else {
      queuedVerifyVideo = path
    }
  }

  override fun onDestroy() {
    linguaBridge?.detach()
    linguaBridge = null
    super.onDestroy()
  }

  override fun onRequestPermissionsResult(
    requestCode: Int,
    permissions: Array<out String>,
    grantResults: IntArray,
  ) {
    super.onRequestPermissionsResult(requestCode, permissions, grantResults)
    AnkiDroidBridge.onRequestPermissionsResult(requestCode, permissions, grantResults)
  }

  // Stable device id & model written into app_local_data_dir (filesDir) for Rust device.rs.
  private fun persistDeviceIdentity() {
    runCatching {
      val androidId = Settings.Secure.getString(contentResolver, Settings.Secure.ANDROID_ID) ?: ""
      if (androidId.length >= 8) {
        File(filesDir, ".android_device_id").writeText(androidId)
      }
      val name = "${Build.MANUFACTURER} ${Build.MODEL}".trim()
      if (name.isNotEmpty()) {
        File(filesDir, ".android_device_name").writeText(name)
      }
    }
  }

  private fun captureShareIntent(intent: Intent?) {
    if (intent?.action != Intent.ACTION_SEND) return
    val mime = intent.type ?: ""
    val payload = JSONObject().put("mime", mime)
    if (mime.startsWith("text/", ignoreCase = true)) {
      val text = intent.getStringExtra(Intent.EXTRA_TEXT) ?: return
      payload.put("kind", "text").put("text", text)
    } else {
      @Suppress("DEPRECATION")
      val uri = intent.getParcelableExtra<Uri>(Intent.EXTRA_STREAM) ?: return
      payload.put("kind", "uri").put("uri", uri.toString())
    }
    val bridge = linguaBridge
    if (bridge != null) bridge.setPendingShare(payload) else queuedShare = payload
  }

  private fun captureLaunchIntent(intent: Intent?) {
    if (intent == null) return
    // Reopening from Recents replays the original launch intent with this flag set.
    if ((intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return
    // Opaque URIs (e.g. mailto:) throw on getQueryParameter, so only hierarchical ones are read.
    val raw = intent.getStringExtra("go")
      ?: intent.data?.takeIf { it.isHierarchical }?.getQueryParameter("go")
      ?: return
    val go = raw.trim().lowercase()
    if (go != "continue" && go != "review") return
    val bridge = linguaBridge
    if (bridge != null) bridge.setPendingLaunch(go) else queuedLaunch = go
  }

  companion object {
    private val HEX_COLOR_RE = Regex("^#[0-9a-fA-F]{6}$")
    // Same as androidx enableEdgeToEdge's default dark scrim (what API < 26 shows behind the nav bar).
    private val LEGACY_NAV_SCRIM = Color.argb(0x80, 0x1b, 0x1b, 0x1b)
  }
}
