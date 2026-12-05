package io.roomillion.android

import android.content.Intent
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

@RunWith(AndroidJUnit4::class)
class AiDebateAssistantTest {
    private val inst get() = InstrumentationRegistry.getInstrumentation()
    private val context get() = inst.targetContext
    private fun eval(view: WebView, code: String): String {
        val latch = CountDownLatch(1); var result = ""
        inst.runOnMainSync { view.evaluateJavascript(code) { result = it; latch.countDown() } }
        check(latch.await(10, TimeUnit.SECONDS)); return result
    }
    private fun wait(view: WebView, code: String) {
        repeat(160) { if (eval(view, code) == "true") return; Thread.sleep(100) }
        error("等待房间失败：$code；${eval(view, "document.body.innerText")}")
    }
    private inner class Fixture(val responses: MutableList<String>) : AutoCloseable {
        val root = File(context.cacheDir, "debate-assistant-${System.nanoTime()}").apply { mkdirs() }
        val store = RoomPackageStore(File(root, "rooms"))
        val room = inst.context.assets.open("ai-debate.room").use { store.install(it) }
        val activity = inst.startActivitySync(Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) as MainActivity
        var runtime: RoomRuntime? = null
        val errors = mutableListOf<String>()
        lateinit var surface: FrameLayout
        val actions: AndroidRoomActions = AndroidRoomActions(File(root, "tasks"), store, { installed ->
            inst.runOnMainSync {
                if (runtime == null) runtime = RoomRuntime(activity, installed, RoomGrants(ai = true, export = true), RoomRuntimeTestOptions(responses, null, errors, {}), actionHost = actionHost()).also { surface.addView(it.webView, FrameLayout.LayoutParams(-1, -1)) }
            }
            runtime!!
        }, {}, {})
        val sessions = WorkbenchAssistantStore(File(root, "sessions"), actions, {})
        val session = sessions.create().getString("id")
        init { inst.runOnMainSync { surface = FrameLayout(activity); activity.setContentView(surface) } }
        private fun actionHost(): AndroidRoomActions = actions
        fun invoke(action: String, input: JSONObject = JSONObject(), expected: String = "completed"): JSONObject {
            val task = sessions.tool(session, "call_${System.nanoTime()}", "call_room_action", JSONObject().put("roomId", room.id).put("actionId", action).put("input", input)) as JSONObject
            val result = actions.waitTask(session, task.getString("id"), 10000)
            assertEquals(result.toString(), expected, result.getString("status")); return result
        }
        fun config(topic: String = "学校是否应该增加户外课程") = JSONObject().put("topic", topic).put("maxTurns", 2).put("speechLength", 200)
        override fun close() { actions.close(); inst.runOnMainSync { runtime?.close(); activity.finish() }; root.deleteRecursively() }
    }
    @Test fun assistantRunsDebateAndPublishesActualMarkdownWithoutSaveDialog() { Fixture(mutableListOf("正方支持户外课程", "反方提出课程安排问题", "【获胜方】平局")).use { f ->
        val models = f.invoke("list-models").getJSONObject("result").getJSONArray("models"); assertEquals("test-model", models.getJSONObject(0).getString("id"))
        val task = f.invoke("run-debate", f.config()); assertEquals("finished", task.getJSONObject("result").getString("status"))
        val artifact = task.getJSONArray("artifacts").getJSONObject(0).getString("id")
        val file = f.actions.publishedFile(f.session, task.getString("id"), artifact).second
        val text = file.readText(); assertTrue(text.contains("正方支持户外课程")); assertTrue(text.contains("反方提出课程安排问题")); assertTrue(text.contains("【获胜方】平局")); assertTrue(text.contains("test-model"))
        assertTrue(runCatching { f.actions.publishedFile("another-session", task.getString("id"), artifact) }.isFailure)
        assertTrue(runCatching { f.invoke("run-debate", f.config().put("maxTurns", 3)) }.isFailure)
        f.invoke("configure", f.config("新主题只更新配置"))
        assertEquals("学校是否应该增加户外课程", f.invoke("export", JSONObject().put("debateId", 1)).getJSONObject("result").getString("topic"))
        val resumed = f.invoke("resume-debate", JSONObject().put("debateId", 1)); assertEquals("finished", resumed.getJSONObject("result").getString("status")); assertEquals(3, f.runtime!!.let { eval(it.webView, "state.messages.filter(m=>m.role!=='system').length").toInt() })
        val web = f.runtime!!.webView
        eval(web, "window.cancelCheck='pending';Promise.all([room.ai.cancel('absent').then(r=>r.cancelled===false),room.ai.cancel('../other').then(()=>false,()=>true)]).then(x=>window.cancelCheck=x.every(Boolean)?'ok':'bad')")
        wait(web, "window.cancelCheck==='ok'")
        lateinit var denied: RoomRuntime
        inst.runOnMainSync { denied = RoomRuntime(f.activity, f.room, RoomGrants()); f.surface.addView(denied.webView, FrameLayout.LayoutParams(1, 1)) }
        try {
            wait(denied.webView, "typeof window.room?.ai?.cancel==='function'")
            eval(denied.webView, "window.cancelDenied='pending';room.ai.cancel('owned').then(()=>window.cancelDenied='bad',e=>window.cancelDenied=e.message)")
            wait(denied.webView, "window.cancelDenied.includes('没有 AI 权限')")
        } finally { inst.runOnMainSync { denied.close() } }
    } }
    @Test fun interruptedDebateContinuesAfterReloadWithoutRepeatingSavedSpeeches() { Fixture(mutableListOf("已经保存的正方发言")).use { f ->
        f.invoke("run-debate", f.config(), "uncertain")
        val before = f.invoke("get-debate").getJSONObject("result").getJSONObject("debate"); assertEquals("paused", before.getString("status")); assertEquals(1, before.getInt("turnCount"))
        f.responses.addAll(listOf("恢复后的反方发言", "恢复后的裁判结论"))
        val web = f.runtime!!.webView; eval(web, "delete document.documentElement.dataset.roomReady"); inst.runOnMainSync { web.reload() }; wait(web, "document.documentElement.dataset.roomReady==='true'")
        val result = f.invoke("resume-debate", JSONObject().put("debateId", 1)); assertEquals("finished", result.getJSONObject("result").getString("status"))
        val after = f.invoke("get-debate").getJSONObject("result").getJSONObject("debate"); assertEquals(2, after.getInt("turnCount"))
        val messages = after.getJSONArray("messages"); assertEquals(1, (0 until messages.length()).count { messages.getJSONObject(it).getString("role") == "positive" }); assertEquals(4, messages.length())
        assertEquals("true", eval(web, "document.documentElement.scrollWidth<=innerWidth+2"))
    } }
    @Test fun humanTurnsAreAtomicAndLongMessagesRemainReadableAfterReload() { Fixture(mutableListOf("人类辩论的裁判结论")).use { f ->
        val waiting = f.invoke("run-debate", f.config().put("positiveType", "human").put("negativeType", "human"))
        assertEquals("waiting", waiting.getJSONObject("result").getString("status"))
        val id = waiting.getJSONObject("result").getInt("debateId")
        val initialWeb = f.runtime!!.webView
        eval(initialWeb, "document.getElementById('humanMessage').value='尚未提交的手机草稿';document.getElementById('humanMessage').dispatchEvent(new Event('input'));window.savedDraft=false;setTimeout(()=>room.storage.get('debate-human-draft').then(x=>window.savedDraft=x?.text==='尚未提交的手机草稿'),350)")
        wait(initialWeb, "window.savedDraft===true")
        eval(initialWeb, "document.documentElement.dataset.roomReady='reload'"); inst.runOnMainSync { initialWeb.reload() }
        wait(initialWeb, "document.documentElement?.dataset.roomReady==='true'&&state.status==='waiting'")
        assertEquals("\"尚未提交的手机草稿\"", eval(initialWeb, "document.getElementById('humanMessage').value"))
        val step = f.invoke("submit-human", JSONObject().put("debateId", id).put("text", "这是用户的正方意见"))
        assertEquals("negative", step.getJSONObject("result").getJSONObject("needsHuman").getString("role"))
        val web = f.runtime!!.webView
        eval(web, "document.getElementById('humanMessage').value='用户的反方意见';document.getElementById('submitHumanButton').click();document.getElementById('submitHumanButton').click()")
        wait(web, "state.status==='finished'&&execution===null")
        val first = f.invoke("get-debate", JSONObject().put("debateId", id)).getJSONObject("result").getJSONObject("debate")
        assertEquals(2, first.getInt("turnCount")); assertEquals(4, first.getJSONArray("messages").length())
        val long = "完整观点".repeat(6000)
        f.responses.addAll(listOf(long, "反方回应", "长记录裁判结论"))
        val full = f.invoke("run-debate", f.config().put("positiveType", "ai").put("negativeType", "ai"))
        val longId = full.getJSONObject("result").getInt("debateId")
        val summary = f.invoke("get-debate", JSONObject().put("debateId", longId)).getJSONObject("result").getJSONObject("debate")
        assertEquals(long.length, summary.getJSONArray("messages").getJSONObject(1).getInt("characters"))
        assertEquals(1000, summary.getJSONArray("messages").getJSONObject(1).getString("content").length)
        val read = f.invoke("read-message", JSONObject().put("debateId", longId).put("sequence", 2).put("offset", 16000)).getJSONObject("result")
        assertEquals(long.substring(16000), read.getString("content"))
        val artifact = full.getJSONArray("artifacts").getJSONObject(0).getString("id")
        assertTrue(f.actions.publishedFile(f.session, full.getString("id"), artifact).second.readText().contains(long))
        eval(web, "document.documentElement.dataset.roomReady='reload'"); inst.runOnMainSync { web.reload() }
        wait(web, "document.documentElement?.dataset.roomReady==='true'&&state.status==='finished'")
        assertEquals(longId.toString(), eval(web, "state.sessionId"))
        assertEquals("true", eval(web, "document.documentElement.scrollWidth<=innerWidth+2"))
        f.invoke("new-debate"); assertEquals(2, f.invoke("list-debates").getJSONObject("result").getInt("total"))
    } }
}
