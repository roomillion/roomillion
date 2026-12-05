package io.roomillion.android

import android.content.Context
import android.util.Base64
import org.json.JSONObject
import org.json.JSONArray
import java.io.File
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/** Host-only network transport. A runtime owns all upload, request and response tokens. */
class RoomNetworkBroker(private val context: Context, private val room: InstalledRoom, private val grants: RoomGrants,
    private val connect: (URL) -> HttpURLConnection = { it.openConnection() as HttpURLConnection }) {
    companion object {
        const val CHUNK = 256 * 1024
        fun enabled(context: Context) = context.getSharedPreferences("room-network", Context.MODE_PRIVATE).getBoolean("enabled", true)
        fun setEnabled(context: Context, enabled: Boolean) { check(context.getSharedPreferences("room-network", Context.MODE_PRIVATE).edit().putBoolean("enabled", enabled).commit()) }
    }
    class Request(val id: String, val options: JSONObject) {
        val cancelled = AtomicBoolean(false)
        @Volatile var connection: HttpURLConnection? = null
        @Volatile var timer: ScheduledFuture<*>? = null
    }
    private class Stream(val request: Request, val input: InputStream)
    private val requests = ConcurrentHashMap<String, Request>()
    private val streams = ConcurrentHashMap<String, Stream>()
    private val timer = Executors.newSingleThreadScheduledExecutor()
    private val cancellationWorker = Executors.newFixedThreadPool(2)
    private val bodies = BinaryFileBroker(File(context.cacheDir, "room-network-${UUID.randomUUID()}"))
    private val credentials = RoomCredentialStore(context)
    private val bodySizes = linkedMapOf<String, Long>()
    private val reservedBodies = mutableSetOf<String>()
    @Volatile private var closed = false
    private val origins get() = RoomCredentialStore.declared(room, "network").map(RoomCredentialStore::origin).toSet()
    fun status() = JSONObject().put("workbenchAllowed", enabled(context)).put("roomAllowed", grants.network && origins.isNotEmpty())
        .put("available", !closed && enabled(context) && grants.network && origins.isNotEmpty()).put("origins", JSONArray(if (grants.network) origins else emptySet<String>())).put("streaming", true)
    private fun authorized() { check(!closed) { "房间已关闭" }; require(enabled(context)) { "请在工作台开启房间联网" }; require(grants.network && origins.isNotEmpty()) { "房间没有联网授权" } }
    private fun allowed(url: String) { require(RoomCredentialStore.urlOrigin(url) in origins) { "房间未获准连接此服务源" } }
    @Synchronized fun beginBody(): JSONObject { authorized(); require(bodySizes.size < 16) { "请先完成已有的网络上传" }; return bodies.beginExport("network-body").let { bodySizes[it.token] = 0; JSONObject().put("token", it.token) } }
    @Synchronized fun writeBody(token: String, base64: String): Long {
        authorized(); require(bodySizes.containsKey(token) && token !in reservedBodies) { "网络上传令牌不可写入" }
        require(base64.length <= CHUNK * 4 / 3 + 8) { "网络上传分块过大" }; val bytes = Base64.decode(base64, Base64.NO_WRAP)
        require(bodySizes.values.sum() + bytes.size <= 128L * 1024 * 1024) { "网络上传暂存已达 128 MiB，请先完成已有请求" }
        return bodies.writeExport(token, bytes).also { bodySizes[token] = it }
    }
    @Synchronized fun abortBody(token: String): Boolean { bodySizes.remove(token); reservedBodies.remove(token); return bodies.abortExport(token) }
    @Synchronized fun prepare(input: JSONObject): Request {
        authorized(); require(input.opt("url") is String) { "网络地址无效" }; allowed(input.getString("url"))
        val id = if (input.has("requestId")) input.getString("requestId") else UUID.randomUUID().toString()
        require(id.matches(Regex("[A-Za-z0-9_-]{1,100}"))) { "网络请求 ID 无效" }
        val timeout = input.optLong("timeoutMs", 120000)
        require(timeout in 1..120000) { "网络请求超时必须为 1–120000 毫秒" }
        val request = Request(id, JSONObject(input.toString()))
        require(requests.size < 8) { "同时进行的网络请求过多，请先完成已有请求" }
        require(requests.putIfAbsent(id, request) == null) { "网络请求 ID 正在使用" }
        if (input.has("bodyToken")) {
            val token = input.getString("bodyToken")
            if (!bodySizes.containsKey(token) || !reservedBodies.add(token)) { requests.remove(id, request); error("网络正文令牌不存在或已在使用") }
        }
        request.timer = timer.schedule({ cancel(id) }, timeout, TimeUnit.MILLISECONDS)
        return request
    }
    fun open(request: Request): JSONObject {
        val input = request.options
        var connection: HttpURLConnection? = null
        try {
            authorized(); check(!request.cancelled.get()) { "网络请求已取消" }
            val url = input.getString("url"); allowed(url)
            val method = input.optString("method", "GET").uppercase()
            require(method in setOf("GET", "HEAD", "POST", "PUT", "PATCH", "DELETE")) { "网络方法无效" }
            require(!(input.has("body") && input.has("bodyToken"))) { "网络正文参数重复" }
            val headers = input.optJSONObject("headers") ?: JSONObject()
            val safeHeaders = linkedMapOf<String, String>()
            for (name in headers.keys()) {
                val key = name.lowercase(); val value = headers.getString(name)
                require(key.matches(Regex("[a-z0-9!#$%&'*+.^_`|~-]{1,80}")) && key !in setOf("connection", "content-length", "cookie", "host", "origin", "proxy-authenticate", "proxy-authorization", "referer", "set-cookie", "te", "trailer", "transfer-encoding", "upgrade") && !key.startsWith("sec-") && !key.startsWith("proxy-")) { "房间不能设置此请求头" }
                require(value.all { it == '\t' || it.code in 32..255 }) { "请求头内容无效" }; safeHeaders[key] = value
            }
            if (input.has("credentialAlias")) {
                val pair = credentials.resolve(room, grants, input.getString("credentialAlias"), url)
                require(!safeHeaders.containsKey(pair.first)) { "请求头与凭据重复" }; safeHeaders[pair.first] = pair.second
            }
            val upload = input.optString("bodyToken").takeIf { it.isNotEmpty() }?.let(bodies::export)
            val body = if (input.has("body") && !input.isNull("body")) input.getString("body").toByteArray(Charsets.UTF_8) else null
            require((upload == null && body == null) || method !in setOf("GET", "HEAD")) { "此方法不能携带正文" }
            connection = connect(URL(url)); request.connection = connection
            check(!request.cancelled.get()) { "网络请求已取消" }
            connection.instanceFollowRedirects = false; connection.requestMethod = method
            val timeout = input.optLong("timeoutMs", 120000).toInt(); connection.connectTimeout = timeout; connection.readTimeout = timeout
            for ((key, value) in safeHeaders) connection.setRequestProperty(key, value)
            if (upload != null || body != null) {
                connection.doOutput = true; connection.setFixedLengthStreamingMode(upload?.size ?: body!!.size.toLong())
                connection.outputStream.use { output -> if (upload != null) upload.file.inputStream().use { source -> val buffer = ByteArray(65536); while (true) { check(!request.cancelled.get()) { "网络请求已取消" }; val size = source.read(buffer); if (size < 0) break; output.write(buffer, 0, size) } } else output.write(body!!) }
            }
            val code = connection.responseCode
            check(!request.cancelled.get()) { "网络请求已取消" }
            val responseHeaders = JSONObject()
            for ((name, values) in connection.headerFields) if (name != null && !name.equals("set-cookie", true)) responseHeaders.put(name.lowercase(), values.joinToString(", "))
            // Do not follow redirects: neither plaintext credentials nor bodies can reach another origin.
            val stream = if (code >= 400) connection.errorStream else connection.inputStream
            val token = UUID.randomUUID().toString()
            synchronized(request) { check(!request.cancelled.get()) { "网络请求已取消" }; streams[token] = Stream(request, stream ?: java.io.ByteArrayInputStream(byteArrayOf())) }
            return JSONObject().put("token", token).put("ok", code in 200..299).put("status", code).put("statusText", connection.responseMessage.orEmpty()).put("url", url).put("headers", responseHeaders)
        } catch (error: Exception) {
            finish(request)
            // Never reflect server errors, headers, URLs or keys in transport exceptions.
            throw IllegalStateException(if (request.cancelled.get()) "网络请求已取消或超时" else "网络连接失败，请检查网络、权限和服务设置")
        } finally { input.optString("bodyToken").takeIf { it.isNotEmpty() }?.let(::abortBody) }
    }
    fun read(token: String, options: JSONObject): JSONObject {
        authorized(); val stream = streams[token] ?: error("网络响应流不存在或已关闭")
        val length = options.optInt("maxBytes", CHUNK); require(length in 1..CHUNK) { "读取块必须为 1–256 KiB" }
        synchronized(stream) {
            try {
                check(!stream.request.cancelled.get()) { "网络请求已取消" }
                val data = ByteArray(length); val count = stream.input.read(data)
                val done = count < 0; if (done) close(token)
                return JSONObject().put("base64", Base64.encodeToString(if (done) byteArrayOf() else data.copyOf(count), Base64.NO_WRAP)).put("bytes", maxOf(0, count)).put("done", done)
            } catch (error: Exception) { close(token); throw IllegalStateException("网络响应读取失败或已取消") }
        }
    }
    private fun finish(request: Request) {
        requests.remove(request.id, request); request.timer?.cancel(false)
        request.options.optString("bodyToken").takeIf { it.isNotEmpty() }?.let(::abortBody)
        val connection = request.connection; request.connection = null
        if (connection != null && !cancellationWorker.isShutdown) cancellationWorker.execute { runCatching { connection.disconnect() } }
    }
    fun close(token: String): Boolean { val stream = streams.remove(token) ?: return false; stream.request.cancelled.set(true); finish(stream.request); return true }
    fun cancel(id: String): Boolean {
        require(id.matches(Regex("[A-Za-z0-9_-]{1,100}"))) { "网络请求 ID 无效" }
        val request = requests.remove(id) ?: return false
        synchronized(request) { request.cancelled.set(true); streams.entries.removeIf { it.value.request === request } }
        finish(request); return true
    }
    fun cancelAll() { requests.keys.toList().forEach(::cancel); synchronized(this) { bodySizes.keys.toList().forEach(::abortBody) } }
    fun destroy() { closed = true; cancelAll(); timer.shutdownNow(); bodies.clear(); cancellationWorker.shutdown() }
}
