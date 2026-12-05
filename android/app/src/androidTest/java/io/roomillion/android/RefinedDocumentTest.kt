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
import java.util.UUID
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** Real public room, native action dispatch, SQLite, blobs and Android WebView. */
@RunWith(AndroidJUnit4::class)
class RefinedDocumentTest {
    private val inst get() = InstrumentationRegistry.getInstrumentation()
    private val target get() = inst.targetContext
    private fun eval(view: WebView, source: String): String {
        val done = CountDownLatch(1); var result = ""
        inst.runOnMainSync { view.evaluateJavascript(source) { result = it; done.countDown() } }
        assertTrue(done.await(10, TimeUnit.SECONDS)); return result
    }
    private fun waitFor(view: WebView, source: String) {
        repeat(180) { if (eval(view, source) == "true") return; Thread.sleep(100) }
        fail("文档流程未完成：$source；页面：" + eval(view, "document.body.innerText"))
    }
    @Test fun libraryAndAssistantReadConvertSearchAndReopenOnAndroid() {
        val root = File(target.cacheDir, "refined-document-${UUID.randomUUID()}")
        val store = RoomPackageStore(File(root, "rooms"))
        val installed = inst.context.assets.open("document-workbench.room").use(store::install)
        val activity = inst.startActivitySync(Intent(target, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) as MainActivity
        var runtime: RoomRuntime? = null
        val options = RoomRuntimeTestOptions(emptyList(), null, mutableListOf()) {}
        val actions = AndroidRoomActions(File(root, "tasks"), store, { requireNotNull(runtime) }, {})
        fun call(name: String, input: JSONObject = JSONObject()): JSONObject {
            val created = actions.start("documents", installed.id, name, input, UUID.randomUUID().toString())
            repeat(200) {
                val task = actions.get("documents", created.getString("id"))
                if (task.getString("status") in setOf("completed", "failed", "uncertain")) {
                    assertEquals(task.toString(), "completed", task.getString("status")); return task
                }
                Thread.sleep(100)
            }
            error("文档操作超时：$name")
        }
        try {
            inst.runOnMainSync {
                val surface = FrameLayout(activity); activity.setContentView(surface)
                runtime = RoomRuntime(activity, installed, RoomGrants(pick=true, export=true), options, actions)
                surface.addView(runtime!!.webView, FrameLayout.LayoutParams(-1, -1))
            }
            val view = requireNotNull(runtime).webView
            waitFor(view, "Boolean(document.documentElement)&&document.documentElement.dataset.roomReady==='true'")
            eval(view, "window.received='pending';room.artifacts.put('手机书稿.md','# 手机文档\\n\\n'+('待核对的段落。\\n').repeat(2500),{mimeType:'text/markdown'}).then(x=>window.received=x.id).catch(e=>window.received=e.message)")
            waitFor(view, "window.received.length===32")
            val artifact = JSONObject("{\"id\":" + eval(view, "window.received") + "}").getString("id")
            val opened = call("open-document", JSONObject().put("artifactId", artifact)).getJSONObject("result")
            val id = opened.getString("id")
            assertEquals(8000, call("read-document", JSONObject().put("documentId", id)).getJSONObject("result").getInt("nextOffset"))
            assertEquals(1, call("list-documents").getJSONObject("result").getInt("total"))
            assertEquals(id, call("open-document", JSONObject().put("artifactId", artifact)).getJSONObject("result").getString("id"))
            eval(view, "document.getElementById('findInput').value='待核对';document.getElementById('findButton').click()")
            waitFor(view, "document.querySelector('.findMatch')!==null&&!document.getElementById('openFile').disabled")
            eval(view, "document.querySelector('.findMatch').click()")
            waitFor(view, "document.querySelector('mark.searchHighlight')!==null&&!document.getElementById('openFile').disabled")
            val converted = call("convert-document", JSONObject().put("documentId", id).put("format", "docx"))
            val output = converted.getJSONArray("artifacts").getJSONObject(0).getString("id")
            call("open-document", JSONObject().put("artifactId", output))
            assertEquals("\"reading\"", eval(view, "document.getElementById('wordView').value"))
            assertTrue(call("read-document", JSONObject().put("documentId", output)).getJSONObject("result").getString("output").contains("手机文档"))
            eval(view, "document.documentElement.dataset.roomReady='reload'"); inst.runOnMainSync { view.reload() }
            waitFor(view, "document.documentElement.dataset.roomReady==='true'")
            assertTrue(eval(view, "document.getElementById('fileName').textContent").contains("docx"))
            call("close-document", JSONObject().put("documentId", id))
            assertEquals(1, call("list-documents", JSONObject().put("scope", "closed")).getJSONObject("result").getInt("total"))
            call("open-document", JSONObject().put("documentId", id))
            val original = call("export-original", JSONObject().put("documentId", id))
            assertEquals(id, original.getJSONArray("artifacts").getJSONObject(0).getString("id"))
            eval(view, "window.received='pending';(()=>{const wb=XLSX.utils.book_new(),values=[Array.from({length:45},(_,i)=>i===0?'长'.repeat(20000):i===44?'安卓末列':String(i))];XLSX.utils.book_append_sheet(wb,XLSX.utils.aoa_to_sheet(values),'宽表');return room.artifacts.put('手机宽表.xlsx',new Uint8Array(XLSX.write(wb,{type:'array',bookType:'xlsx'})))} )().then(x=>window.received=x.id).catch(e=>window.received=e.message)")
            waitFor(view, "window.received.length===32")
            val sheetId = JSONObject("{\"id\":" + eval(view, "window.received") + "}").getString("id")
            call("open-document", JSONObject().put("artifactId", sheetId))
            eval(view, "document.querySelector('[data-cell=A1]').click()")
            assertEquals("20000", eval(view, "document.getElementById('cellValue').value.length"))
            eval(view, "document.getElementById('closeCell').click();document.getElementById('nextColumns').click()")
            waitFor(view, "document.getElementById('preview').textContent.includes('安卓末列')&&!document.getElementById('openFile').disabled")
            assertEquals(45, call("read-sheet", JSONObject().put("documentId", sheetId).put("columnOffset", 40)).getJSONObject("result").getInt("totalColumns"))
            assertEquals("false", eval(view, "document.documentElement.scrollWidth>innerWidth+2"))
            assertTrue(options.errors.toString(), options.errors.isEmpty())
        } finally {
            actions.close(); inst.runOnMainSync { runtime?.close(); activity.finish() }; inst.waitForIdleSync()
            assertTrue(root.canonicalPath.startsWith(target.cacheDir.canonicalPath + File.separator)); root.deleteRecursively()
        }
    }
}
