package io.roomillion.android

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.widget.Toast

/** Only a one-shot explicit PendingIntent is given to the current launcher. */
class RoomShortcutPinnedReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (RoomShortcuts(context).confirm(intent)) Toast.makeText(context, "房间快捷方式已添加到手机桌面。", Toast.LENGTH_LONG).show()
    }
}
