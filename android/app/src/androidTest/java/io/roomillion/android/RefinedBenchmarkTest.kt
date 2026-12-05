package io.roomillion.android

import android.content.Intent
import android.webkit.WebView
import android.widget.FrameLayout
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** The public room's real UI/SQLite/history on the oldest supported WebView. */
@RunWith(AndroidJUnit4::class)
class RefinedBenchmarkTest {
    private val inst get() = InstrumentationRegistry.getInstrumentation()
    private val target get() = inst.targetContext
    private fun eval(view: WebView, code: String): String {
        val done = CountDownLatch(1); var value = ""
        inst.runOnMainSync { view.evaluateJavascript(code) { value = it; done.countDown() } }
        assertTrue(done.await(10, TimeUnit.SECONDS)); return value
    }
    private fun waitFor(view: WebView, code: String) {
        repeat(180) { if (eval(view, code) == "true") return; Thread.sleep(100) }
        fail("评测流程未完成：$code；页面：" + eval(view, "document.body.innerText"))
    }
    @Test fun customScoringHistoryResumeComparisonAndExportWorkOnAndroid() {
        val root = File(target.cacheDir, "refined-benchmark-${UUID.randomUUID()}")
        val installed = inst.context.assets.open("ai-model-benchmark.room").use(RoomPackageStore(root)::install)
        val activity = inst.startActivitySync(Intent(target, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) as MainActivity
        var runtime: RoomRuntime? = null
        val options = RoomRuntimeTestOptions(List(30) { "OK" }, null, mutableListOf()) {}
        try {
            inst.runOnMainSync {
                val surface = FrameLayout(activity); activity.setContentView(surface)
                runtime = RoomRuntime(activity, installed, RoomGrants(pick=true, export=true, ai=true), options)
                surface.addView(runtime!!.webView, FrameLayout.LayoutParams(-1, -1))
            }
            val view = requireNotNull(runtime).webView
            waitFor(view, "document.documentElement.dataset.roomReady==='true'")
            val assertions = JSONArray().put(JSONObject().put("path", "$" + "text").put("operator", "equals").put("expected", "OK").put("weight", 100))
            eval(view, "document.getElementById('manageCustomCases').click();document.getElementById('customTitle').value='手机固定断言';document.getElementById('customPrompt').value='这是固定断言验证，请只回复大写OK，不要附加其他文字。';document.getElementById('customResponseFormat').value='text';document.getElementById('customLevel').value='quick';document.getElementById('customAssertions').value=${JSONObject.quote(assertions.toString())};document.getElementById('customCaseForm').requestSubmit();document.getElementById('customCaseForm').requestSubmit()")
            waitFor(view, "state.customRecords.length===1")
            eval(view, "document.getElementById('closeCustomCases').click();document.getElementById('benchmarkCategory').value='chat';document.getElementById('benchmarkLevel').value='quick';document.getElementById('startBenchmark').click();document.getElementById('startBenchmark').click()")
            waitFor(view, "!state.running&&document.getElementById('runCount').textContent==='1'")
            val count = options.aiIndex; assertTrue(count >= 2)
            eval(view, "window.verify='pending';benchmark.get(state.currentRunId).then(row=>window.verify=row)")
            waitFor(view, "window.verify?.status==='completed'&&window.verify.cases.find(x=>x.custom).score===100")
            eval(view, "window.prepared=false;benchmark.get(state.currentRunId).then(async row=>{row.cases.forEach((x,i)=>{if(i>0){x.status='pending';x.score=null;x.output=''}});await room.db.run('UPDATE benchmark_runs SET status=?,results_json=? WHERE id=?',['running',JSON.stringify(row.cases),row.id]);window.prepared=true})")
            waitFor(view, "window.prepared===true")
            eval(view, "document.documentElement.dataset.roomReady='reload'"); inst.runOnMainSync { view.reload() }
            waitFor(view, "document.documentElement.dataset.roomReady==='true'&&document.querySelector('#historyList').textContent.includes('已中断')")
            eval(view, "[...document.querySelectorAll('#historyList button')].find(b=>b.textContent==='继续').click()")
            waitFor(view, "!state.running&&document.getElementById('benchmarkStatus').textContent==='已完成'")
            assertEquals(count + count - 1, options.aiIndex)
            eval(view, "document.getElementById('startBenchmark').click()")
            waitFor(view, "!state.running&&document.getElementById('runCount').textContent==='2'")
            eval(view, "document.querySelector('#historyList input').click()")
            waitFor(view, "document.getElementById('comparisonCount').textContent.includes('1')")
            eval(view, "document.querySelectorAll('#historyList input')[1].click()")
            waitFor(view, "!document.getElementById('compareSelected').disabled")
            eval(view, "document.getElementById('compareSelected').click()")
            waitFor(view, "document.getElementById('comparisonResult').textContent.includes('同一题集比较')")
            eval(view, "[...document.querySelectorAll('#historyList button')].find(b=>b.textContent==='导出报告').click()")
            waitFor(view, "document.getElementById('toast').textContent.includes('报告已导出')")
            assertEquals("false", eval(view, "document.documentElement.scrollWidth>innerWidth+2"))
        } finally {
            inst.runOnMainSync { runtime?.close(); activity.finish() }; inst.waitForIdleSync()
            assertTrue(root.canonicalPath.startsWith(target.cacheDir.canonicalPath + File.separator)); root.deleteRecursively()
        }
    }
}
