package io.roomillion.android

import android.content.Context
import android.content.Intent
import android.content.IntentSender
import android.content.pm.ShortcutInfo
import android.content.pm.ShortcutManager
import android.app.PendingIntent
import android.net.Uri
import android.provider.Settings
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Typeface
import android.graphics.drawable.Icon
import java.security.MessageDigest
import java.util.UUID
import java.io.File

internal interface RoomShortcutLauncher {
    fun supported(): Boolean
    fun pinnedIds(): Set<String>
    fun request(shortcut: ShortcutInfo, callback: IntentSender): Boolean
    fun publish(shortcut: ShortcutInfo): Boolean
}

private class AndroidShortcutLauncher(context: Context) : RoomShortcutLauncher {
    private val manager = context.getSystemService(ShortcutManager::class.java)
    override fun supported() = manager?.isRequestPinShortcutSupported == true
    override fun pinnedIds() = manager?.pinnedShortcuts.orEmpty().filter { it.isEnabled }.map { it.id }.toSet()
    override fun request(shortcut: ShortcutInfo, callback: IntentSender) = manager?.requestPinShortcut(shortcut, callback) == true
    override fun publish(shortcut: ShortcutInfo): Boolean = runCatching { manager?.let { it.pushDynamicShortcut(shortcut); true } ?: false }.getOrDefault(false)
}

internal enum class RoomShortcutState { REQUESTED, CONFIRMED, UNCONFIRMED, UNSUPPORTED, REJECTED }
internal data class RoomShortcutResult(val state: RoomShortcutState, val manualAvailable: Boolean)

/** Launcher entries identify an installed room, never a source path, grant or credential. */
internal class RoomShortcuts(private val context: Context,
    private val launcher: RoomShortcutLauncher = AndroidShortcutLauncher(context),
    private val installed: (String) -> Boolean = { runCatching { RoomPackageStore(File(context.filesDir, "rooms")).readInstalled(it) }.isSuccess },
    private val now: () -> Long = System::currentTimeMillis) {
    companion object {
        const val ACTION_OPEN = "io.roomillion.android.OPEN_ROOM"
        const val EXTRA_ROOM_ID = "roomId"
        const val ACTION_PINNED = "io.roomillion.android.ROOM_PINNED"
        const val EXTRA_TOKEN = "requestToken"
        const val CONFIRM_WAIT_MS = 12000L
        private val VALID_ID = Regex("[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?")
        fun roomId(intent: Intent): String? = if (intent.action == ACTION_OPEN)
            runCatching { intent.getStringExtra(EXTRA_ROOM_ID)?.takeIf(VALID_ID::matches) }.getOrNull() else null
        fun id(roomId: String): String {
            require(VALID_ID.matches(roomId)) { "房间 ID 无效" }
            return "room-" + MessageDigest.getInstance("SHA-256").digest(roomId.toByteArray())
                .joinToString("") { "%02x".format(it) }
        }
        private fun label(name: String, count: Long): String = name.codePoints().limit(count).toArray().let { String(it, 0, it.size) }
    }
    private val manager get() = context.getSystemService(ShortcutManager::class.java)
    private val requests = context.getSharedPreferences("room-shortcut-requests", Context.MODE_PRIVATE)
    internal fun token(roomId: String): String? = requests.getString(id(roomId) + ".token", null)
    fun build(room: InstalledRoom): ShortcutInfo {
        val bitmap = Bitmap.createBitmap(192, 192, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bitmap)
        val colors = intArrayOf(Color.rgb(31,86,68),Color.rgb(99,78,161),Color.rgb(38,92,148),Color.rgb(163,89,39))
        canvas.drawColor(colors[(room.id.hashCode() and Int.MAX_VALUE) % colors.size])
        val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            color = Color.WHITE; textSize = 54f; textAlign = Paint.Align.CENTER
            typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)
        }
        val metrics = paint.fontMetrics
        canvas.drawText(label(room.name.trim().ifBlank { "房间" }, 2), 96f, 96f - (metrics.ascent + metrics.descent) / 2, paint)
        return ShortcutInfo.Builder(context, id(room.id))
            .setShortLabel(label(room.name, 10)).setLongLabel(label(room.name, 40))
            .setRank(0)
            .setIcon(Icon.createWithAdaptiveBitmap(bitmap))
            .setIntent(Intent(context, MainActivity::class.java).setAction(ACTION_OPEN)
                .putExtra(EXTRA_ROOM_ID, room.id)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP))
            .build()
    }
    fun pin(room: InstalledRoom): RoomShortcutResult {
        require(installed(room.id)) { "房间尚未安装" }
        val shortcut = build(room)
        val manual = launcher.publish(shortcut)
        if (!launcher.supported()) return RoomShortcutResult(RoomShortcutState.UNSUPPORTED, manual)
        // Several launchers silently accept requests. A true return is never success.
        val key = shortcut.id
        if (token(room.id) != null && status(room.id).state == RoomShortcutState.REQUESTED) return status(room.id)
        val token = UUID.randomUUID().toString()
        val callback = Intent(context, RoomShortcutPinnedReceiver::class.java).setAction(ACTION_PINNED)
            .setData(Uri.parse("roomillion-pin://result/$token"))
            .putExtra(EXTRA_ROOM_ID, room.id).putExtra(EXTRA_TOKEN, token)
        val pending = PendingIntent.getBroadcast(context, 0, callback,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_ONE_SHOT or PendingIntent.FLAG_CANCEL_CURRENT)
        requests.edit().putString("$key.token", token).putLong("$key.at", now())
            .putBoolean("$key.before", key in launcher.pinnedIds()).putBoolean("$key.confirmed", false)
            .putBoolean("$key.manual", manual).apply()
        // Do not skip the request merely because a different launcher pinned it before.
        val accepted = try { launcher.request(shortcut, pending.intentSender) }
        catch (_: Exception) { pending.cancel(); requests.edit().remove("$key.token").apply(); return RoomShortcutResult(RoomShortcutState.REJECTED, manual) }
        if (!accepted) { pending.cancel(); requests.edit().remove("$key.token").apply(); return RoomShortcutResult(RoomShortcutState.REJECTED, manual) }
        return status(room.id)
    }
    fun status(roomId: String): RoomShortcutResult {
        val key = id(roomId); val manual = requests.getBoolean("$key.manual", false)
        if (token(roomId) == null) return RoomShortcutResult(RoomShortcutState.UNCONFIRMED, manual)
        val pinned = key in runCatching { launcher.pinnedIds() }.getOrDefault(emptySet())
        val confirmed = pinned && (requests.getBoolean("$key.confirmed", false) || !requests.getBoolean("$key.before", false))
        if (confirmed) return RoomShortcutResult(RoomShortcutState.CONFIRMED, manual)
        val elapsed = now() - requests.getLong("$key.at", 0)
        return RoomShortcutResult(if (elapsed in 0 until CONFIRM_WAIT_MS) RoomShortcutState.REQUESTED else RoomShortcutState.UNCONFIRMED, manual)
    }
    fun confirm(intent: Intent): Boolean = runCatching {
        if (intent.action != ACTION_PINNED) return false
        val roomId = intent.getStringExtra(EXTRA_ROOM_ID) ?: return false
        val expected = token(roomId) ?: return false
        if (intent.getStringExtra(EXTRA_TOKEN) != expected || !installed(roomId) || id(roomId) !in launcher.pinnedIds()) return false
        requests.edit().putBoolean(id(roomId) + ".confirmed", true).apply(); true
    }.getOrDefault(false)
    fun settingsIntent(): Intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:${context.packageName}"))
    fun used(roomId: String) { runCatching { manager?.reportShortcutUsed(id(roomId)) } }
    fun sync(rooms: List<InstalledRoom>) {
        val service = manager ?: return
        val pinned = service.pinnedShortcuts.filter { it.id.startsWith("room-") }
        val dynamic = service.dynamicShortcuts.filter { it.id.startsWith("room-") }
        if (pinned.isEmpty() && dynamic.isEmpty()) return
        val installed = rooms.associateBy { it.id }
        val live = mutableListOf<ShortcutInfo>()
        val missing = mutableListOf<String>()
        for (shortcut in (pinned + dynamic).distinctBy { it.id }) {
            val room = shortcut.intent?.let(::roomId)?.let(installed::get)
            if (room == null) {
                missing.add(shortcut.id)
                requests.edit().remove(shortcut.id + ".token").remove(shortcut.id + ".confirmed").apply()
            } else live.add(build(room))
        }
        if (missing.isNotEmpty()) {
            service.removeDynamicShortcuts(missing)
            service.disableShortcuts(missing, "这个房间已卸载，请先在千万间中重新导入。")
        }
        if (live.isNotEmpty()) { service.enableShortcuts(live.map { it.id }); service.updateShortcuts(live) }
    }
}
