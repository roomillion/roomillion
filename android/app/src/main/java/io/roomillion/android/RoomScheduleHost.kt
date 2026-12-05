package io.roomillion.android

import android.annotation.SuppressLint
import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import android.webkit.WebViewClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import org.json.JSONArray
import java.io.ByteArrayInputStream
import java.io.File
import java.util.UUID
import java.util.concurrent.CompletableFuture
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit

/** A trusted page hosts the SAME scheduler as desktop; rooms cannot reach this
 * origin, storage bridge, assistant configuration, or another room's timers. */
class RoomScheduleHost(private val activity: MainActivity, private val rooms: RoomPackageStore,
    private val permissions: RoomPermissionStore, private val models: AiModelStore,
    private val actions: AndroidRoomActions, private val sessions: WorkbenchAssistantStore,
    private val park: (WebView) -> Unit, private val closePage: () -> Unit,
    private val openResult: (String) -> Unit,
    private val modelRequest: ((JSONObject, AiRequestCancellation) -> JSONObject)? = null,
    storageFile: File? = null) {
    val webView = WebView(activity)
    private val origin = "https://schedules.roomillion.invalid"
    private val worker = Executors.newSingleThreadExecutor()
    private val handler = Handler(Looper.getMainLooper())
    private val pending = ConcurrentHashMap<String, CompletableFuture<Any>>()
    private class Running(val view: WorkbenchAssistantView) { @Volatile var done = false; @Volatile var error = "" }
    private val running = ConcurrentHashMap<String, Running>()
    private val file = storageFile ?: File(activity.filesDir, "schedules/tasks.json")
    @Volatile private var closed = false
    private var loaded = false
    private val waiting = mutableListOf<String>()
    private val pulse = object : Runnable {
        override fun run() { if (!closed) { if (loaded) webView.evaluateJavascript("window.schedulePulse && window.schedulePulse();", null); handler.postDelayed(this, 15000) } }
    }
    init { configure(); handler.post(pulse) }
    private fun denied() = WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden", emptyMap(), ByteArrayInputStream(byteArrayOf()))
    @SuppressLint("SetJavaScriptEnabled", "RequiresFeature") private fun configure() {
        require(WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) { "系统 WebView 缺少安全消息桥，请更新系统 WebView" }
        webView.settings.apply { javaScriptEnabled = true; domStorageEnabled = false; allowFileAccess = false; allowContentAccess = false; javaScriptCanOpenWindowsAutomatically = false; setSupportMultipleWindows(false) }
        val loader = WebViewAssetLoader.Builder().setDomain("schedules.roomillion.invalid").addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(activity)).build()
        webView.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
                if (request.url.scheme != "https" || request.url.host != "schedules.roomillion.invalid" || request.url.port != -1 || !request.url.path.orEmpty().startsWith("/assets/schedules/")) return denied()
                return (loader.shouldInterceptRequest(request.url) ?: return denied()).apply {
                    responseHeaders = mapOf("Content-Security-Policy" to "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'none'; connect-src 'none'; frame-src 'none'; base-uri 'none'; form-action 'none'", "X-Content-Type-Options" to "nosniff")
                }
            }
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true
            override fun onPageFinished(view: WebView, url: String) {
                if (closed || url != "$origin/assets/schedules/index.html") return
                loaded = true; waiting.toList().forEach { view.evaluateJavascript(it, null) }; waiting.clear()
            }
        }
        WebViewCompat.addWebMessageListener(webView, "ScheduleNative", setOf(origin)) { view, message, source, main, reply ->
            if (closed || view !== webView || !main || source.toString() != origin) return@addWebMessageListener
            try {
                val raw = message.data ?: return@addWebMessageListener; require(raw.length <= 12_000_000)
                val request = JSONObject(raw); val id = request.getString("id"); require(id.matches(Regex("[0-9]{1,12}")))
                val method = request.getString("method"); val args = request.optJSONObject("args") ?: JSONObject()
                worker.execute {
                    val result = runCatching { check(!closed); dispatch(method, args) }
                    activity.runOnUiThread { if (!closed) reply.postMessage(result.fold(
                        { JSONObject().put("id", id).put("ok", true).put("result", it) },
                        { JSONObject().put("id", id).put("ok", false).put("error", it.message ?: "定时任务失败") }).toString()) }
                }
            } catch (_: Exception) { /* Only trusted main-frame requests are accepted. */ }
        }
        webView.loadUrl("$origin/assets/schedules/index.html")
    }
    private fun <T> ui(operation: () -> T): T {
        val task = FutureTask(operation); activity.runOnUiThread(task); return task.get(15, TimeUnit.SECONDS)
    }
    private fun authorize(owner: String, target: JSONObject) {
        val type = target.getString("type")
        require(type in setOf("room", "assistant"))
        if (type == "assistant") require(owner == "workbench") { "房间不能创建助手任务" }
        if (type == "room") {
            val id = target.getString("roomId"); val room = rooms.readInstalled(id)
            if (owner != "workbench") require(owner == "room:$id" && permissions.read(room)?.schedules == true) { "房间没有定时任务权限，或只能操作自己的任务" }
            actions.assertAccess(id)
        }
    }
    private fun validate(owner: String, target: JSONObject): String {
        authorize(owner, target)
        if (target.getString("type") == "assistant") {
            if (target.has("profileId")) require((0 until models.listPublic().length()).any { models.listPublic().getJSONObject(it).getString("id") == target.getString("profileId") }) { "定时任务所选模型已不存在" }
            return "assistant"
        }
        val definitions = actions.definitions(target.getString("roomId")).getJSONArray("actions")
        val action = (0 until definitions.length()).map { definitions.getJSONObject(it) }.firstOrNull { it.getString("id") == target.getString("actionId") } ?: error("房间尚未开放此操作")
        RoomActionSchema.validate(action.getJSONObject("inputSchema"), target.getJSONObject("input"))
        return action.toString()
    }
    private fun status(ref: JSONObject): JSONObject {
        val session = ref.getString("sessionId")
        if (ref.getString("type") == "room") {
            try { authorize(ref.getString("owner"), JSONObject().put("type", "room").put("roomId", ref.getString("roomId"))) }
            catch (error: Exception) { actions.cancel(session, ref.getString("taskId")); return JSONObject().put("status", "failed").put("error", error.message) }
            val task = actions.get(session, ref.getString("taskId"))
            return JSONObject().put("status", task.getString("status")).put("error", task.optString("error"))
        }
        val run = running[session] ?: return JSONObject().put("status", "uncertain").put("error", "助手执行曾中断，请查看记录")
        if (!run.done) return JSONObject().put("status", "running")
        if (run.error.isNotBlank()) { release(session); return JSONObject().put("status", "failed").put("error", run.error) }
        val tasks = actions.list(session); val states = (0 until tasks.length()).map { tasks.getJSONObject(it) }
        if (states.any { it.getString("status") == "confirmation" }) return JSONObject().put("status", "confirmation")
        if (states.any { it.getString("status") in setOf("running", "queued") }) return JSONObject().put("status", "running")
        val failed = states.firstOrNull { it.getString("status") in setOf("failed", "uncertain", "cancelled") }
        release(session)
        return if (failed == null) JSONObject().put("status", "completed") else JSONObject().put("status", failed.getString("status")).put("error", failed.optString("error"))
    }
    private fun release(session: String) { running.remove(session)?.let { ui { it.view.close() } } }
    private fun dispatch(method: String, args: JSONObject): Any = when (method) {
        "read" -> if (file.isFile) JSONObject(RoomAgentWorkspace.readAtomic(file)) else JSONObject.NULL
        "write" -> { RoomAgentWorkspace.atomic(file, args.getJSONObject("value").toString()); JSONObject().put("saved", true) }
        "validate" -> validate(args.getString("owner"), args.getJSONObject("target"))
        "start" -> {
            val job = args.getJSONObject("job"); val target = job.getJSONObject("target")
            validate(job.getString("owner"), target)
            val created = sessions.create(); val session = created.getString("id")
            val ref = JSONObject().put("sessionId", session).put("type", target.getString("type")).put("owner", job.getString("owner"))
            if (target.getString("type") == "room") {
                val task = actions.start(session, target.getString("roomId"), target.getString("actionId"), target.getJSONObject("input"), "schedule:${job.getString("id")}:${args.getString("runId")}")
                ref.put("taskId", task.getString("id")).put("roomId", target.getString("roomId"))
            } else {
                ui {
                    val view = WorkbenchAssistantView(activity, models, sessions, actions, modelRequest,
                        initialSessionId = session, scheduledPrompt = "这是定时任务“${job.getString("title")}”的一次执行，按完整需求执行并核实，不要创建新的定时任务。\n${target.getString("prompt")}",
                        scheduledProfileId = target.optString("profileId"), onScheduledDone = { error -> running[session]?.apply { this.error = error; done = true } })
                    running[session] = Running(view); park(view.webView)
                }
                ref
            }
        }
        "status" -> status(args.getJSONObject("reference"))
        "cancel" -> {
            val ref = args.getJSONObject("reference"); val session = ref.getString("sessionId")
            if (ref.has("taskId")) actions.cancel(session, ref.getString("taskId"))
            else { val tasks = actions.list(session); for (i in 0 until tasks.length()) { val task = tasks.getJSONObject(i); if (task.getString("status") in setOf("running", "queued", "confirmation")) actions.cancel(session, task.getString("id")) }; release(session) }
            JSONObject().put("stopped", true)
        }
        "reply" -> { pending.remove(args.getString("id"))?.let { if (args.optBoolean("ok")) it.complete(args.opt("result") ?: JSONObject.NULL) else it.completeExceptionally(IllegalStateException(args.optString("error"))) }; JSONObject() }
        "meta" -> {
            val catalog = actions.catalog()
            for (i in 0 until catalog.length()) { val room = catalog.getJSONObject(i); room.put("actions", actions.definitions(room.getString("id")).getJSONArray("actions")) }
            JSONObject().put("rooms", catalog).put("profiles", models.listPublic()).put("timezone", java.util.TimeZone.getDefault().id)
                .put("notice", "工作台需保持运行；安卓省电、锁屏或系统清理可能导致延迟。完全退出后不执行，下次打开时合并补跑一次。失败后暂停；不会同时重复执行同一个任务。")
        }
        "openResult" -> {
            val session = args.getString("sessionId"); sessions.read(session)
            check(running[session]?.done != false) { "助手仍在处理，本次完成后即可查看完整记录；任务状态会自动更新。" }
            ui { openResult(session) }; JSONObject()
        }
        "close" -> { ui(closePage); JSONObject() }
        else -> error("不支持的定时任务操作")
    }
    fun request(owner: String, method: String, args: JSONArray = JSONArray()): CompletableFuture<Any> {
        val future = CompletableFuture<Any>()
        try {
            check(!closed); require(method in setOf("list", "create", "update", "remove", "runNow", "cancel"))
            if (owner != "workbench") { require(owner.startsWith("room:")); val room = rooms.readInstalled(owner.removePrefix("room:")); require(permissions.read(room)?.schedules == true) { "房间没有定时任务权限" } }
            val id = UUID.randomUUID().toString(); pending[id] = future
            val script = "window.scheduleCommand(${JSONObject.quote(id)},${JSONObject.quote(owner)},${JSONObject.quote(method)},$args);"
            activity.runOnUiThread { if (!closed) { if (loaded) webView.evaluateJavascript(script, null) else waiting.add(script) } }
            handler.postDelayed({ pending.remove(id)?.completeExceptionally(IllegalStateException("定时任务处理超时，请刷新查看是否已保存")) }, 30000)
        } catch (error: Exception) { future.completeExceptionally(error) }
        return future
    }
    fun tool(name: String, args: JSONObject, key: String): Any {
        val method = when (name) { "list_schedules" -> "list"; "create_schedule" -> "create"; "update_schedule" -> "update"; "remove_schedule" -> "remove"; "run_schedule_now" -> "runNow"; "cancel_schedule" -> "cancel"; else -> error("未知定时工具") }
        val values = when (method) { "list" -> JSONArray(); "create" -> JSONArray().put(args).put(key); "update" -> JSONArray().put(args.getString("id")).put(args.getJSONObject("changes")); else -> JSONArray().put(args.getString("id")) }
        return request("workbench", method, values).get(35, TimeUnit.SECONDS)
    }
    fun visible() { if (!closed) webView.evaluateJavascript("window.openSchedules && window.openSchedules();", null) }
    fun close() {
        if (closed) return; closed = true; handler.removeCallbacks(pulse)
        pending.values.forEach { it.completeExceptionally(IllegalStateException("工作台正在关闭")) }; pending.clear()
        running.values.forEach { it.view.close() }; running.clear()
        worker.shutdownNow(); webView.stopLoading(); (webView.parent as? android.view.ViewGroup)?.removeView(webView); webView.destroy()
    }
}
