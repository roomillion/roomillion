package io.roomillion.android

import android.content.Context
import org.json.JSONObject
import java.io.File
import java.security.MessageDigest

data class RoomGrants(val pick: Boolean = false, val export: Boolean = false, val ai: Boolean = false,
    val host: Boolean = false, val join: Boolean = false, val microphone: Boolean = false,
    val network: Boolean = false, val credentials: Boolean = false, val location: Boolean = false, val schedules: Boolean = false)

/** User grants are bound to the installed program's exact manifest bytes. */
class RoomPermissionStore(context: Context) {
    private val preferences = context.getSharedPreferences("room-permissions", Context.MODE_PRIVATE)

    fun requested(room: InstalledRoom): RoomGrants {
        val permissions = room.manifest.optJSONObject("permissions") ?: return RoomGrants()
        val files = permissions.optJSONArray("files")
        val names = files?.let { array -> (0 until array.length()).map(array::optString).toSet() }.orEmpty()
        val multiplayer = permissions.optJSONArray("multiplayer")?.let { (0 until it.length()).map(it::optString).toSet() }.orEmpty()
        val media = permissions.optJSONArray("media")
        return RoomGrants("pick" in names, "export" in names, permissions.optJSONObject("ai") != null, "host" in multiplayer, "join" in multiplayer,
            media?.let { (0 until it.length()).any { i -> it.optString(i) == "microphone" } } == true,
            (permissions.optJSONArray("network")?.length() ?: 0) > 0, (permissions.optJSONArray("credentials")?.length() ?: 0) > 0,
            permissions.optJSONArray("location")?.let { (0 until it.length()).any { i -> it.optString(i) == "approximate" } } == true,
            permissions.optJSONArray("schedules")?.let { (0 until it.length()).any { i -> it.optString(i) == "manage" } } == true)
    }

    fun read(room: InstalledRoom): RoomGrants? {
        val raw = preferences.getString(room.id, null) ?: return null
        return runCatching {
            val value = JSONObject(raw)
            if (value.getString("manifestSha256") != manifestHash(room)) return null
            val available = requested(room)
            RoomGrants(value.optBoolean("pick") && available.pick,
                value.optBoolean("export") && available.export,
                value.optBoolean("ai") && available.ai,
                value.optBoolean("host") && available.host, value.optBoolean("join") && available.join,
                value.optBoolean("microphone") && available.microphone, value.optBoolean("network") && available.network,
                value.optBoolean("credentials") && available.credentials, value.optBoolean("location") && available.location, value.optBoolean("schedules") && available.schedules)
        }.getOrNull()
    }

    fun save(room: InstalledRoom, grants: RoomGrants) {
        val available = requested(room)
        require((!grants.pick || available.pick) && (!grants.export || available.export) && (!grants.ai || available.ai) &&
            (!grants.host || available.host) && (!grants.join || available.join) && (!grants.microphone || available.microphone) &&
            (!grants.network || available.network) && (!grants.credentials || available.credentials) && (!grants.location || available.location) && (!grants.schedules || available.schedules)) {
            "房间不能申请未声明的能力"
        }
        val record = JSONObject().put("manifestSha256", manifestHash(room))
            .put("pick", grants.pick).put("export", grants.export).put("ai", grants.ai).put("host", grants.host).put("join", grants.join)
            .put("microphone", grants.microphone).put("network", grants.network).put("credentials", grants.credentials).put("location", grants.location).put("schedules", grants.schedules)
        check(preferences.edit().putString(room.id, record.toString()).commit()) { "房间授权保存失败" }
    }

    fun revoke(room: InstalledRoom) {
        check(preferences.edit().remove(room.id).commit()) { "房间授权清除失败" }
    }

    private fun manifestHash(room: InstalledRoom): String {
        val file = File(room.program, "manifest.json")
        require(file.isFile && file.length() <= 1_000_000) { "房间清单不可用" }
        val hash = MessageDigest.getInstance("SHA-256").digest(file.readBytes())
        return hash.joinToString("") { "%02x".format(it) }
    }
}
