package io.roomillion.android

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONArray
import org.json.JSONObject
import java.net.URI
import java.security.KeyStore
import java.security.MessageDigest
import java.util.Locale
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Room-owned credentials, separate from workbench models and excluded from room transfers. */
class RoomCredentialStore(context: Context) {
    private val preferences = context.getSharedPreferences("room-owned-credentials", Context.MODE_PRIVATE)
    companion object {
        private const val KEY = "roomillion-room-credentials-v1"
        private val sessionValues = mutableMapOf<String, String>()
        private val lock = Any()
        fun origin(value: String): String {
            val uri = URI(value)
            require(uri.scheme == "https" && !uri.host.isNullOrBlank() && uri.userInfo == null && uri.query == null && uri.fragment == null && uri.rawPath.orEmpty() in setOf("", "/")) { "服务源必须为精确 HTTPS 地址，不能含路径或账号" }
            require(uri.port == -1 || uri.port in 1..65535) { "服务源端口无效" }
            return "https://${uri.host.lowercase(Locale.ROOT)}" + if (uri.port == -1 || uri.port == 443) "" else ":${uri.port}"
        }
        fun urlOrigin(value: String): String {
            val uri = URI(value)
            require(uri.scheme == "https" && !uri.host.isNullOrBlank() && uri.userInfo == null && uri.fragment == null) { "房间联网仅支持 HTTPS，不能含账号或片段" }
            return origin("https://${uri.host}" + if (uri.port == -1) "" else ":${uri.port}")
        }
        fun declared(room: InstalledRoom, field: String): Set<String> = room.manifest.optJSONObject("permissions")?.optJSONArray(field)?.let { a -> (0 until a.length()).map(a::getString).toSet() }.orEmpty()
    }
    private fun identity(room: InstalledRoom, alias: String): String {
        require(alias.matches(Regex("[a-z][a-z0-9-]{0,31}"))) { "凭据别名无效" }
        return MessageDigest.getInstance("SHA-256").digest(room.id.toByteArray()).joinToString("") { "%02x".format(it) } + ":" + alias
    }
    private fun authorize(room: InstalledRoom, grants: RoomGrants, alias: String) {
        require(grants.credentials && alias in declared(room, "credentials")) { "房间没有此凭据权限" }
    }
    private fun key(): SecretKey {
        val store = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
        (store.getKey(KEY, null) as? SecretKey)?.let { return it }
        return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
            init(KeyGenParameterSpec.Builder(KEY, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).setKeySize(256).build())
        }.generateKey()
    }
    private fun value(id: String, metadata: JSONObject): String? {
        sessionValues[id]?.let { return it }
        if (!metadata.optBoolean("persistent")) return null
        return runCatching { val cipher = Cipher.getInstance("AES/GCM/NoPadding"); cipher.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, Base64.decode(metadata.getString("iv"), Base64.NO_WRAP))); cipher.updateAAD(id.toByteArray()); String(cipher.doFinal(Base64.decode(metadata.getString("ciphertext"), Base64.NO_WRAP)), Charsets.UTF_8) }.getOrNull()
    }
    private fun publicItem(id: String, data: JSONObject): JSONObject = JSONObject().apply {
        for (field in listOf("alias", "label", "origin", "headerName", "prefix", "persistent")) put(field, data.get(field))
        put("available", value(id, data) != null); put("secureStorageAvailable", true); put("roomOwned", true)
    }
    fun list(room: InstalledRoom, grants: RoomGrants): JSONArray = synchronized(lock) {
        val result = JSONArray()
        if (grants.credentials) for (alias in declared(room, "credentials")) {
            val id = identity(room, alias)
            preferences.getString(id, null)?.let { runCatching { result.put(publicItem(id, JSONObject(it))) } }
        }
        result
    }
    fun set(room: InstalledRoom, grants: RoomGrants, input: JSONObject): JSONObject = synchronized(lock) {
        val alias = input.getString("alias"); authorize(room, grants, alias)
        val endpoint = origin(input.getString("origin"))
        require(grants.network && endpoint in declared(room, "network").map(::origin)) { "凭据只能绑定已授权的房间服务源" }
        val secret = input.getString("value")
        require(secret.length in 1..32768 && !secret.contains(Regex("[\\r\\n\\x00]"))) { "凭据内容无效" }
        val header = input.optString("headerName", "authorization").lowercase(Locale.ROOT)
        require(header.matches(Regex("[a-z0-9!#$%&'*+.^_`|~-]{1,80}")) && header !in setOf("connection", "content-length", "cookie", "host", "origin", "proxy-authorization", "set-cookie", "transfer-encoding") && !header.startsWith("sec-") && !header.startsWith("proxy-")) { "凭据请求头无效" }
        val prefix = input.optString("prefix", "Bearer ")
        require(prefix.length <= 100 && prefix.all { it == '\t' || it.code in 32..126 }) { "凭据前缀无效" }
        val id = identity(room, alias); val persistent = input.optBoolean("remember")
        val data = JSONObject().put("alias", alias).put("label", input.optString("label", alias).take(100)).put("origin", endpoint)
            .put("headerName", header).put("prefix", prefix).put("persistent", persistent)
        if (persistent) { val cipher = Cipher.getInstance("AES/GCM/NoPadding"); cipher.init(Cipher.ENCRYPT_MODE, key()); cipher.updateAAD(id.toByteArray()); data.put("ciphertext", Base64.encodeToString(cipher.doFinal(secret.toByteArray()), Base64.NO_WRAP)).put("iv", Base64.encodeToString(cipher.iv, Base64.NO_WRAP)) }
        check(preferences.edit().putString(id, data.toString()).commit()) { "凭据保存失败" }
        if (persistent) sessionValues.remove(id) else sessionValues[id] = secret
        publicItem(id, data)
    }
    fun remove(room: InstalledRoom, grants: RoomGrants, alias: String): Boolean = synchronized(lock) {
        authorize(room, grants, alias); val id = identity(room, alias); val existed = preferences.contains(id)
        check(preferences.edit().remove(id).commit()) { "凭据删除失败" }; sessionValues.remove(id); existed
    }
    fun removeRoom(room: InstalledRoom) = synchronized(lock) {
        val prefix = identity(room, "placeholder").substringBefore(':') + ":"
        val edit = preferences.edit(); preferences.all.keys.filter { it.startsWith(prefix) }.forEach { edit.remove(it); sessionValues.remove(it) }; check(edit.commit())
    }
    internal fun resolve(room: InstalledRoom, grants: RoomGrants, alias: String, url: String): Pair<String, String> = synchronized(lock) {
        authorize(room, grants, alias); val id = identity(room, alias)
        val data = preferences.getString(id, null)?.let(::JSONObject) ?: error("凭据尚未配置")
        require(urlOrigin(url) == data.getString("origin")) { "凭据不能用于其他服务源" }
        val secret = value(id, data) ?: error("凭据不可用，请重新输入 Key")
        data.getString("headerName") to data.getString("prefix") + secret
    }
}
