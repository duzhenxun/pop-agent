package cn.xs25.popagent.voice

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.drawable.BitmapDrawable
import android.os.Build
import android.os.IBinder
import androidx.core.content.ContextCompat
import java.io.File

/**
 * Android 锁屏语音通话前台服务：
 *   - 声明 `microphone|mediaPlayback` 前台服务类型，熄屏后维持音频与网络不中断；
 *   - 在锁屏/下拉通知栏提供「打断说话」与「挂断」两个原生操作按钮，无需解锁即可操控通话。
 */
class PopVoiceCallService : Service() {
  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    when (intent?.action) {
      ACTION_HANGUP -> {
        onNotificationAction?.invoke("hangup")
        stopForeground(STOP_FOREGROUND_REMOVE)
        stopSelf()
        return START_NOT_STICKY
      }
      ACTION_INTERRUPT -> {
        onNotificationAction?.invoke("toggle")
        return START_NOT_STICKY
      }
    }

    val title = intent?.getStringExtra(EXTRA_TITLE) ?: "PopAgent 语音通话"
    val subtitle = intent?.getStringExtra(EXTRA_SUBTITLE) ?: "锁屏语音通话进行中"
    val appName = intent?.getStringExtra(EXTRA_APP_NAME) ?: "PopAgent"
    val artworkUri = intent?.getStringExtra(EXTRA_ARTWORK_URI)
    ensureChannel()
    val notification = buildNotification(title, subtitle, appName, artworkUri)
    val hasMicPermission = ContextCompat.checkSelfPermission(
      this,
      Manifest.permission.RECORD_AUDIO
    ) == PackageManager.PERMISSION_GRANTED
    try {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
        val fgTypes = if (hasMicPermission) {
          ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE or ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
        } else {
          ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
        }
        startForeground(NOTIFICATION_ID, notification, fgTypes)
      } else {
        startForeground(NOTIFICATION_ID, notification)
      }
    } catch (_: SecurityException) {
      // Android 14+ 在后台或未授权状态启动 microphone FGS 可能抛 SecurityException：安全停止而非崩溃循环
      stopSelf()
      return START_NOT_STICKY
    } catch (_: IllegalStateException) {
      stopSelf()
      return START_NOT_STICKY
    }
    return START_NOT_STICKY
  }

  private fun ensureChannel() {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
      if (manager.getNotificationChannel(CHANNEL_ID) == null) {
        val channel = NotificationChannel(
          CHANNEL_ID,
          "PopAgent 锁屏语音通话",
          NotificationManager.IMPORTANCE_LOW
        )
        channel.lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        manager.createNotificationChannel(channel)
      }
    }
  }

  private fun serviceActionIntent(action: String, requestCode: Int): PendingIntent {
    val intent = Intent(this, PopVoiceCallService::class.java).apply { this.action = action }
    val flags = PendingIntent.FLAG_UPDATE_CURRENT or
      (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0)
    return PendingIntent.getService(this, requestCode, intent, flags)
  }

  private fun loadLargeIconBitmap(artworkUri: String?): Bitmap? {
    if (!artworkUri.isNullOrBlank()) {
      val path = if (artworkUri.startsWith("file://")) artworkUri.removePrefix("file://") else artworkUri
      val file = File(path)
      if (file.exists()) {
        val decoded = BitmapFactory.decodeFile(file.absolutePath)
        if (decoded != null) return decoded
      }
    }
    return try {
      val drawable = packageManager.getApplicationIcon(packageName)
      if (drawable is BitmapDrawable && drawable.bitmap != null) {
        drawable.bitmap
      } else {
        val w = drawable.intrinsicWidth.takeIf { it > 0 } ?: 192
        val h = drawable.intrinsicHeight.takeIf { it > 0 } ?: 192
        val bmp = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bmp)
        drawable.setBounds(0, 0, canvas.width, canvas.height)
        drawable.draw(canvas)
        bmp
      }
    } catch (_: Exception) {
      null
    }
  }

  private fun buildNotification(
    title: String,
    subtitle: String,
    appName: String,
    artworkUri: String?
  ): Notification {
    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Notification.Builder(this, CHANNEL_ID)
    } else {
      @Suppress("DEPRECATION")
      Notification.Builder(this)
    }

    val interruptAction = Notification.Action.Builder(
      android.R.drawable.ic_btn_speak_now,
      "打断说话",
      serviceActionIntent(ACTION_INTERRUPT, 101)
    ).build()

    val hangupAction = Notification.Action.Builder(
      android.R.drawable.ic_menu_close_clear_cancel,
      "挂断",
      serviceActionIntent(ACTION_HANGUP, 102)
    ).build()

    val smallIcon = applicationInfo.icon.takeIf { it != 0 } ?: android.R.drawable.ic_btn_speak_now
    val largeIcon = loadLargeIconBitmap(artworkUri)

    builder
      .setSubText(appName)
      .setContentTitle(title)
      .setContentText(subtitle)
      .setSmallIcon(smallIcon)
      .setColor(0xFF2563EB.toInt())
      .setCategory(Notification.CATEGORY_CALL)
      .setOngoing(true)
      .setVisibility(Notification.VISIBILITY_PUBLIC)
      .addAction(interruptAction)
      .addAction(hangupAction)

    if (largeIcon != null) {
      builder.setLargeIcon(largeIcon)
    }
    return builder.build()
  }

  companion object {
    const val CHANNEL_ID = "pop_agent_voice_call"
    const val NOTIFICATION_ID = 9091
    const val EXTRA_TITLE = "title"
    const val EXTRA_SUBTITLE = "subtitle"
    const val EXTRA_APP_NAME = "app_name"
    const val EXTRA_ARTWORK_URI = "artwork_uri"
    const val ACTION_HANGUP = "cn.xs25.popagent.voice.ACTION_HANGUP"
    const val ACTION_INTERRUPT = "cn.xs25.popagent.voice.ACTION_INTERRUPT"

    @Volatile
    var onNotificationAction: ((String) -> Unit)? = null

    fun start(
      context: Context,
      title: String,
      subtitle: String,
      appName: String = "PopAgent",
      artworkUri: String? = null
    ) {
      val intent = Intent(context, PopVoiceCallService::class.java).apply {
        putExtra(EXTRA_TITLE, title)
        putExtra(EXTRA_SUBTITLE, subtitle)
        putExtra(EXTRA_APP_NAME, appName)
        if (!artworkUri.isNullOrBlank()) putExtra(EXTRA_ARTWORK_URI, artworkUri)
      }
      try {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
          context.startForegroundService(intent)
        } else {
          context.startService(intent)
        }
      } catch (_: Exception) {
        // 后台拉起受限机型降级忽略，不中断当前语音会话
      }
    }

    fun stop(context: Context) {
      context.stopService(Intent(context, PopVoiceCallService::class.java))
    }
  }
}
