package io.roomillion.android

import android.content.Intent
import android.widget.FrameLayout
import android.webkit.WebView
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Test
import org.junit.Assert.*
import org.junit.runner.RunWith
import java.io.File
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** Real room bridge + Android SQLite + offline official modules, with only AI
 * and the operating-system picker substituted. No API keys or user files. */
@RunWith(AndroidJUnit4::class)
class RefinedRecordsTest {
    private val inst get() = InstrumentationRegistry.getInstrumentation()
    private val target get() = inst.targetContext
    private fun eval(view: WebView, source: String): String {
        val done = CountDownLatch(1); var result = ""
        inst.runOnMainSync { view.evaluateJavascript(source) { result = it; done.countDown() } }
        assertTrue(done.await(10, TimeUnit.SECONDS)); return result
    }
    private fun waitFor(view: WebView, source: String) {
        repeat(150) { if (eval(view, source) == "true") return; Thread.sleep(100) }
        fail("房间流程未完成：$source；页面：" + eval(view, "document.body.innerText"))
    }
    private fun fixture(name: String, operation: (RoomRuntime) -> Unit) {
        val root = File(target.cacheDir, "refined-records-${UUID.randomUUID()}")
        val store = RoomPackageStore(root)
        val installed = inst.context.assets.open("$name.room").use(store::install)
        val activity = inst.startActivitySync(Intent(target, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) as MainActivity
        var currentRuntime: RoomRuntime? = null
        try {
            val csv = "名称,数量,单位,预警数量,备注\n" + (0 until 205).joinToString("\n") { "安卓导入$it,$it,包,3,库房" }
            inst.runOnMainSync {
                val surface = FrameLayout(activity); activity.setContentView(surface)
                currentRuntime = RoomRuntime(activity, installed, RoomGrants(pick=true, export=true, ai=true),
                    RoomRuntimeTestOptions(listOf("已根据实际记录生成分析，不同单位分别统计。"), JSONObject().put("name", "库存.csv").put("text", csv), mutableListOf()) {})
                surface.addView(currentRuntime!!.webView, FrameLayout.LayoutParams(-1, -1))
            }
            val runtime = requireNotNull(currentRuntime)
            waitFor(runtime.webView, "document.documentElement.dataset.roomReady==='true'")
            operation(runtime)
        } finally {
            inst.runOnMainSync { currentRuntime?.close(); activity.finish() }; inst.waitForIdleSync()
            assertTrue(root.canonicalPath.startsWith(target.cacheDir.canonicalPath + File.separator))
            root.deleteRecursively()
        }
    }
    @Test fun inventoryCsvBatchAndEditingPersistOnAndroidWithoutDuplicateRows() = fixture("inventory") { runtime ->
        val view = runtime.webView
        eval(view, "document.getElementById('pickButton').click()")
        waitFor(view, "document.getElementById('importDialog').open&&!document.getElementById('confirmImportButton').disabled")
        eval(view, "document.getElementById('confirmImportButton').click();document.getElementById('confirmImportButton').click()")
        waitFor(view, "document.getElementById('confirmImportButton').textContent==='已导入'")
        eval(view, "document.getElementById('closeImportButton').click();window.batchResult='pending';model.getImport().then(x=>model.commit(x.batchId)).then(()=>model.list()).then(x=>window.batchResult=x.total)")
        waitFor(view, "window.batchResult===205")
        eval(view, "(()=>{document.getElementById('newItemButton').click();const f=document.getElementById('itemForm');f.elements.name.value='安卓新增';f.elements.quantity.value='7';f.elements.unit.value='盒';f.requestSubmit()})()")
        waitFor(view, "document.getElementById('items').textContent.includes('安卓新增')&&!document.getElementById('saveButton').disabled")
        eval(view, "(()=>{[...document.querySelectorAll('.item')].find(x=>x.textContent.includes('安卓新增')).querySelector('button').click();const f=document.getElementById('itemForm');f.elements.quantity.value='9';f.elements.note.value='修改已保存';f.requestSubmit()})()")
        waitFor(view, "document.getElementById('items').textContent.includes('修改已保存')&&!document.getElementById('saveButton').disabled")
        eval(view, "document.documentElement.dataset.roomReady='reload'"); inst.runOnMainSync { view.reload() }
        waitFor(view, "document.documentElement.dataset.roomReady==='true'")
        eval(view, "window.verify='pending';model.list({query:'安卓新增'}).then(x=>window.verify=x)")
        waitFor(view, "window.verify?.total===1&&window.verify.rows[0].quantity===9&&window.verify.rows[0].note==='修改已保存'")
        assertEquals("false", eval(view, "document.documentElement.scrollWidth>innerWidth+2"))
        assertEquals("false", eval(view, "!document.getElementById('itemForm').hidden&&getComputedStyle(document.getElementById('itemForm')).display!=='none'"))
    }
    @Test fun meetingAllowsUnassignedWorkBulkUpdatesAndRestoresDeletedRowsAfterReload() = fixture("meeting-actions") { runtime ->
        val view = runtime.webView
        eval(view, "document.getElementById('actionForm').elements.title.value='没有明确负责人或期限';document.getElementById('actionForm').requestSubmit()")
        waitFor(view, "document.getElementById('totalCount').textContent==='1'&&!document.getElementById('saveButton').disabled")
        eval(view, "document.getElementById('newActionButton').click();const f=document.getElementById('actionForm');f.elements.title.value='后续复核';f.elements.owner.value='小李';f.elements.dueDate.value='2099-01-01';f.requestSubmit()")
        waitFor(view, "document.getElementById('totalCount').textContent==='2'&&!document.getElementById('saveButton').disabled")
        eval(view, "document.getElementById('selectAll').click();document.getElementById('completeSelected').click()")
        waitFor(view, "document.getElementById('doneCount').textContent==='2'&&!document.getElementById('saveButton').disabled")
        eval(view, "document.getElementById('selectAll').click();document.getElementById('deleteSelected').click()")
        waitFor(view, "document.getElementById('totalCount').textContent==='0'&&!document.getElementById('saveButton').disabled")
        eval(view, "document.documentElement.dataset.roomReady='reload'"); inst.runOnMainSync { view.reload() }
        waitFor(view, "document.documentElement.dataset.roomReady==='true'&&!document.getElementById('undoButton').hidden")
        eval(view, "document.getElementById('undoButton').click()")
        waitFor(view, "document.getElementById('doneCount').textContent==='2'&&!document.getElementById('saveButton').disabled")
        eval(view, "window.verify='pending';model.list({owner:''}).then(x=>window.verify=x)")
        waitFor(view, "window.verify?.total===1&&window.verify.rows[0].owner===''&&window.verify.rows[0].due_date===''")
        assertEquals("false", eval(view, "document.documentElement.scrollWidth>innerWidth+2"))
    }
}
