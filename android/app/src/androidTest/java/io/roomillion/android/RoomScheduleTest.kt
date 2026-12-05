package io.roomillion.android

import android.content.Intent
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Before
import org.junit.Test
import org.junit.Assert.*
import org.junit.runner.RunWith
import java.io.File
import java.io.ByteArrayOutputStream
import java.security.MessageDigest
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

@RunWith(AndroidJUnit4::class)
class RoomScheduleTest {
    private val inst get() = InstrumentationRegistry.getInstrumentation()
    private val context get() = inst.targetContext
    private val store get() = RoomPackageStore(File(context.filesDir, "rooms"))
    private val one = "io.roomillion.test.schedule-one"
    private val two = "io.roomillion.test.schedule-two"
    private var activity: MainActivity? = null
    private val created = mutableListOf<String>()
    private fun bytes(id: String): ByteArray {
        val action = JSONObject().put("id", "add").put("name", "登记").put("description", "测试定时登记").put("effect", "write")
            .put("inputSchema", JSONObject().put("type", "object").put("properties", JSONObject().put("quantity", JSONObject().put("type", "integer")))
                .put("required", JSONArray().put("quantity")).put("additionalProperties", false))
        val files = linkedMapOf(
            "manifest.json" to JSONObject().put("formatVersion", "0.1").put("id", id).put("name", "定时测试").put("version", "1.0.0")
                .put("entry", "app/index.html").put("runtime", JSONObject().put("roomSdk", "1"))
                .put("permissions", JSONObject().put("database", "private").put("schedules", JSONArray().put("manage")))
                .put("actions", JSONArray().put(action)).toString().toByteArray(),
            "app/index.html" to "<!doctype html><meta charset='utf-8'><body><h1>定时任务测试</h1><script src='app.js'></script></body>".toByteArray(),
            "app/app.js" to "room.actions.register('add',async input=>{const n=Number(await room.storage.get('count')||0)+input.quantity;await room.storage.set('count',n);return {count:n};}).then(()=>window.actionReady=true);".toByteArray()
        )
        files["integrity.json"] = JSONObject().put("algorithm", "sha256").put("files", JSONArray(files.map { (name, data) -> JSONObject().put("path", name).put("size", data.size).put("sha256", MessageDigest.getInstance("SHA-256").digest(data).joinToString("") { "%02x".format(it) }) })).toString().toByteArray()
        return ByteArrayOutputStream().also { out -> ZipOutputStream(out).use { zip -> files.forEach { (name, data) -> zip.putNextEntry(ZipEntry(name)); zip.write(data); zip.closeEntry() } } }.toByteArray()
    }
    private fun waitFor(condition: () -> Boolean) { repeat(240) { if (condition()) return; Thread.sleep(100) }; error("定时任务流程超时") }
    private fun eval(view: WebView, code: String): String { val done = CountDownLatch(1); var value = ""; inst.runOnMainSync { view.evaluateJavascript(code) { value = it; done.countDown() } }; assertTrue(done.await(10, TimeUnit.SECONDS)); return value }
    private fun start(): MainActivity = (inst.startActivitySync(Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) as MainActivity).also { activity = it; inst.waitForIdleSync() }
    private fun request(method: String, args: JSONArray = JSONArray(), owner: String = "workbench"): Any = activity!!.scheduleHost!!.request(owner, method, args).get(35, TimeUnit.SECONDS)
    private fun jobs() = request("list") as JSONArray
    private fun job(id: String): JSONObject { val list = jobs(); return (0 until list.length()).map { list.getJSONObject(it) }.first { it.getString("id") == id } }
    private fun plan(quantity: Int, at: Long = System.currentTimeMillis() + 3600000): JSONObject = JSONObject().put("title", "测试定时任务")
        .put("rule", JSONObject().put("kind", "once").put("at", java.time.Instant.ofEpochMilli(at).toString()))
        .put("target", JSONObject().put("type", "room").put("roomId", one).put("actionId", "add").put("input", JSONObject().put("quantity", quantity)))
    private fun create(input: JSONObject = plan(2), owner: String = "workbench"): String = (request("create", JSONArray().put(input), owner) as JSONObject).getString("id").also { created.add(it) }
    private fun done(id: String) { waitFor { val j = job(id); j.optJSONArray("history")?.optJSONObject(0)?.let { it.optString("status") == "completed" } == true } }
    @Before fun prepare() {
        for (id in listOf(one, two)) {
            if (store.list().any { it.id == id }) { RoomPermissionStore(context).revoke(store.readInstalled(id)); store.uninstall(id) }
            val room = store.install(bytes(id).inputStream()); val permissions = RoomPermissionStore(context); permissions.save(room, permissions.requested(room))
        }
    }
    @After fun cleanup() {
        if (activity != null) for (id in created) runCatching { request("cancel", JSONArray().put(id)); request("remove", JSONArray().put(id)) }
        activity?.let { inst.runOnMainSync { it.finish() }; inst.waitForIdleSync() }; activity = null
        for (id in listOf(one, two)) if (store.list().any { it.id == id }) { RoomPermissionStore(context).revoke(store.readInstalled(id)); store.uninstall(id) }
    }
    @Test fun unopenedRoomRunsAtDueTimeAndKeepsPersistentResult() {
        start(); val id = create(plan(2, System.currentTimeMillis() + 1500), "room:$one"); done(id)
        val run = job(id).getJSONArray("history").getJSONObject(0); assertTrue(run.has("reference")); assertFalse(job(id).getBoolean("enabled"))
        val field = MainActivity::class.java.getDeclaredField("assistantActions\$delegate").apply { isAccessible = true }
        val actions = (field.get(activity) as Lazy<*>).value as AndroidRoomActions
        val ref = run.getJSONObject("reference")
        assertEquals(2, actions.get(ref.getString("sessionId"), ref.getString("taskId")).getJSONObject("result").getInt("count"))
        assertEquals(1, job(id).getJSONArray("history").length())
    }
    @Test fun taskScreenCreatesEditsAndPausesPlanWithoutHorizontalOverflow() {
        val current = start(); inst.runOnMainSync { MainActivity::class.java.getDeclaredMethod("showSchedules").apply { isAccessible = true }.invoke(current) }
        val view = current.scheduleHost!!.webView
        waitFor { eval(view, "document.documentElement.dataset.schedulerReady==='true'&&document.getElementById('scheduleNotice').textContent.includes('安卓')").contains("true") }
        eval(view, "document.getElementById('scheduleNew').click();document.getElementById('scheduleTitle').value='界面测试';document.getElementById('scheduleType').value='room';document.getElementById('scheduleType').dispatchEvent(new Event('change'));document.getElementById('scheduleRoom').value='$one';document.getElementById('scheduleRoom').dispatchEvent(new Event('change'));document.getElementById('scheduleAction').value='add';document.getElementById('scheduleKind').value='daily';document.getElementById('scheduleKind').dispatchEvent(new Event('change'));document.getElementById('scheduleTimezone').value='Asia/Shanghai';document.getElementById('scheduleInput').value=JSON.stringify({quantity:1});document.getElementById('scheduleEnabled').checked=false;document.getElementById('scheduleForm').requestSubmit();")
        var id = ""
        waitFor { val list = jobs(); val found = (0 until list.length()).map { list.getJSONObject(it) }.firstOrNull { it.getString("title") == "界面测试" }; if (found != null) { id = found.getString("id"); true } else false }; created.add(id)
        waitFor { eval(view, "document.getElementById('schedulesDialog').getAttribute('aria-busy')==='false'&&[...document.querySelectorAll('#scheduleList button')].some(b=>b.textContent==='修改')").contains("true") }
        eval(view, "[...document.querySelectorAll('#scheduleList button')].find(b=>b.textContent==='修改').click();document.getElementById('scheduleTime').value='10:30';document.getElementById('scheduleForm').requestSubmit();")
        waitFor { job(id).getJSONObject("rule").getString("time") == "10:30" }
        waitFor { eval(view, "document.getElementById('schedulesDialog').getAttribute('aria-busy')==='false'").contains("true") }
        eval(view, "[...document.querySelectorAll('#scheduleList button')].find(b=>b.textContent==='启用').click()")
        waitFor { job(id).getBoolean("enabled") }; waitFor { eval(view, "document.getElementById('schedulesDialog').getAttribute('aria-busy')==='false'&&[...document.querySelectorAll('#scheduleList button')].some(b=>b.textContent==='暂停')").contains("true") }
        eval(view, "[...document.querySelectorAll('#scheduleList button')].find(b=>b.textContent==='暂停').click()")
        waitFor { !job(id).getBoolean("enabled") }
        waitFor { eval(view, "document.getElementById('schedulesDialog').getAttribute('aria-busy')==='false'&&document.querySelector('#scheduleList').textContent.includes('已暂停')").contains("true") }
        assertEquals("false", eval(view, "document.documentElement.scrollWidth>innerWidth+2"))
        inst.uiAutomation.takeScreenshot()?.let { image -> File(context.filesDir, "schedule-screen.png").outputStream().use { image.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it) } }
    }
    @Test fun roomApiUsesOwnIdentityAndCannotManageOtherRooms() {
        val current = start(); inst.runOnMainSync { current.startActivity(RoomShortcuts(context).build(store.readInstalled(one)).intent) }
        var runtime: RoomRuntime? = null; val field = MainActivity::class.java.getDeclaredField("runtime").apply { isAccessible = true }
        waitFor { inst.runOnMainSync { runtime = field.get(current) as? RoomRuntime }; runtime != null }
        waitFor { eval(runtime!!.webView, "window.actionReady===true").contains("true") }
        val input = plan(1)
        eval(runtime!!.webView, "window.scheduleResult='pending';room.schedules.create($input).then(x=>window.scheduleResult=x.id).catch(e=>window.scheduleResult=e.message)")
        waitFor { eval(runtime!!.webView, "window.scheduleResult").contains("schedule_") }
        val id = JSONArray("[${eval(runtime!!.webView, "window.scheduleResult")}]").getString(0); created.add(id)
        assertEquals(0, (request("list", owner = "room:$two") as JSONArray).length())
        assertTrue(runCatching { request("update", JSONArray().put(id).put(JSONObject().put("enabled", false)), "room:$two") }.isFailure)
        val bad = plan(1).put("target", JSONObject().put("type", "assistant").put("prompt", "bad"))
        assertTrue(runCatching { request("create", JSONArray().put(bad), "room:$one") }.isFailure)
        RoomPermissionStore(context).save(store.readInstalled(one), RoomGrants())
        assertTrue(runCatching { request("list", owner = "room:$one") }.isFailure)
    }
    @Test fun restartCatchesUpUnclaimedTaskExactlyOnce() {
        start(); val id = create(plan(1, System.currentTimeMillis() + 4000))
        inst.runOnMainSync { activity!!.finish() }; inst.waitForIdleSync(); activity = null
        Thread.sleep(4200); start(); done(id); assertEquals(1, job(id).getJSONArray("history").length())
    }
    @Test fun assistantToolCreatesScheduleAndMockModelExecutesRoomFromIndependentSession() {
        val current = start(); val temp = File(context.cacheDir, "schedule-assistant-${System.nanoTime()}")
        val models = AiModelStore(context); val profile = models.saveProfile(null, "定时测试模型", "https://example.invalid/v1", "mock", "")
        val field = MainActivity::class.java.getDeclaredField("assistantActions\$delegate").apply { isAccessible = true }
        val actions = (field.get(current) as Lazy<*>).value as AndroidRoomActions
        val sessions = WorkbenchAssistantStore(File(temp, "sessions"), actions, {})
        lateinit var host: RoomScheduleHost; lateinit var surface: FrameLayout
        inst.runOnMainSync {
            surface = FrameLayout(current); current.addContentView(surface, ViewGroup.LayoutParams(1, 1))
            host = RoomScheduleHost(current, store, RoomPermissionStore(context), models, actions, sessions, { surface.addView(it, FrameLayout.LayoutParams(1, 1)) }, {}, {},
                modelRequest = { input, _ ->
                    val messages = input.getJSONArray("messages"); val last = messages.getJSONObject(messages.length() - 1)
                    if (last.getString("role") == "user") JSONObject().put("text", "").put("toolCalls", JSONArray().put(JSONObject().put("id", "add_once").put("name", "call_room_action").put("arguments", JSONObject().put("roomId", one).put("actionId", "add").put("input", JSONObject().put("quantity", 4)).toString())))
                    else JSONObject().put("text", "登记完成并已核实").put("toolCalls", JSONArray())
                }, storageFile = File(temp, "tasks.json"))
            surface.addView(host.webView, FrameLayout.LayoutParams(1, 1))
        }
        try {
            val source = sessions.create().getString("id"); sessions.scheduleCall = host::tool
            val input = plan(1, System.currentTimeMillis()).put("target", JSONObject().put("type", "assistant").put("profileId", profile).put("prompt", "登记四件物资并核实"))
            val created = sessions.tool(source, "make_schedule", "create_schedule", input) as JSONObject
            assertEquals(created.getString("id"), (sessions.tool(source, "make_schedule", "create_schedule", input) as JSONObject).getString("id"))
            var finished: JSONObject? = null
            waitFor {
                val list = host.request("workbench", "list").get(35, TimeUnit.SECONDS) as JSONArray
                finished = list.optJSONObject(0)?.optJSONArray("history")?.optJSONObject(0)
                finished?.optString("status") in setOf("completed", "failed")
            }
            assertEquals(finished.toString(), "completed", finished!!.getString("status"))
            val session = finished!!.getJSONObject("reference").getString("sessionId"); assertNotEquals(source, session)
            val tasks = actions.list(session); assertEquals(1, tasks.length()); assertEquals(4, tasks.getJSONObject(0).getJSONObject("result").getInt("count"))
        } finally { inst.runOnMainSync { host.close(); (surface.parent as? ViewGroup)?.removeView(surface) }; models.remove(profile); temp.deleteRecursively() }
    }
}
