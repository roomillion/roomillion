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

/** Real Android WebView, SQLite and private blobs; only AI replies are fake. */
@RunWith(AndroidJUnit4::class)
class RefinedAudioTest {
    private val inst get() = InstrumentationRegistry.getInstrumentation()
    private val target get() = inst.targetContext
    private fun eval(view: WebView, source: String): String {
        val done = CountDownLatch(1); var result = ""
        inst.runOnMainSync { view.evaluateJavascript(source) { result = it; done.countDown() } }
        assertTrue(done.await(10, TimeUnit.SECONDS)); return result
    }
    private fun waitFor(view: WebView, source: String) {
        repeat(180) { if (eval(view, source) == "true") return; Thread.sleep(100) }
        fail("音频流程未完成：$source；页面：" + eval(view, "document.body.innerText"))
    }
    @Test fun receivedAudioAndModeSpecificResultsPersistAndExportOnAndroid() {
        val root = File(target.cacheDir, "refined-audio-${UUID.randomUUID()}")
        val installed = inst.context.assets.open("audio-analysis.room").use(RoomPackageStore(root)::install)
        val activity = inst.startActivitySync(Intent(target, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) as MainActivity
        var runtime: RoomRuntime? = null
        try {
            inst.runOnMainSync {
                val surface = FrameLayout(activity); activity.setContentView(surface)
                runtime = RoomRuntime(activity, installed, RoomGrants(pick=true, export=true, ai=true), RoomRuntimeTestOptions(listOf("这段音频包含音乐，听不清的乐器不猜测。", "## 讨论要点\n需要复核文件\n## 待办事项\n负责人待确认"), null, mutableListOf()) {})
                surface.addView(runtime!!.webView, FrameLayout.LayoutParams(-1, -1))
            }
            val view = requireNotNull(runtime).webView
            waitFor(view, "document.documentElement.dataset.roomReady==='true'")
            assertEquals("16777216", eval(view, "state.maxAudioBytes"))
            eval(view, "(()=>{const bytes=new Uint8Array(44);bytes.set([82,73,70,70]);bytes.set([87,65,86,69],8);window.importResult='pending';room.artifacts.put('手机会议.wav',bytes,{mimeType:'audio/wav'}).then(item=>model.importArtifact(item.id)).then(selectSource).then(refresh).then(()=>window.importResult='done').catch(e=>window.importResult=e.message)})()")
            waitFor(view, "window.importResult==='done'&&!document.getElementById('runButton').disabled")
            eval(view, "document.getElementById('runButton').click();document.getElementById('runButton').click()")
            waitFor(view, "state.run?.status==='completed'&&!document.getElementById('runButton').disabled")
            eval(view, "window.musicRun=state.run.id;document.getElementById('modeMeeting').click()")
            assertEquals("\"音乐分析\"", eval(view, "document.getElementById('resultTitle').textContent"))
            eval(view, "document.getElementById('runButton').click()")
            waitFor(view, "state.run?.mode==='meeting'&&state.run.status==='completed'&&!document.getElementById('runButton').disabled")
            eval(view, "window.savedResult='pending';model.publish(state.run.id).then(x=>room.artifacts.read(x.artifacts[0])).then(x=>window.savedResult=new TextDecoder().decode(x.data))")
            waitFor(view, "window.savedResult.includes('# 会议记录')&&window.savedResult.includes('来源音频：手机会议.wav')&&window.savedResult.includes('负责人待确认')")
            eval(view, "document.getElementById('exportButton').click()")
            waitFor(view, "document.getElementById('status').textContent.includes('已导出')&&!document.getElementById('runButton').disabled")
            eval(view, "document.documentElement.dataset.roomReady='reload'"); inst.runOnMainSync { view.reload() }
            waitFor(view, "document.documentElement.dataset.roomReady==='true'")
            assertEquals("\"手机会议.wav\"", eval(view, "state.file.name"))
            assertEquals("\"会议记录\"", eval(view, "document.getElementById('resultTitle').textContent"))
            assertEquals("false", eval(view, "document.documentElement.scrollWidth>innerWidth+2"))
            eval(view, "window.verify='pending';model.listRuns().then(x=>window.verify=x.total)"); waitFor(view, "window.verify===2")
            eval(view, "document.getElementById('removeAudioButton').click();document.getElementById('cancelDeleteAudio').click()")
            assertEquals("\"手机会议.wav\"", eval(view, "state.file.name"))
            eval(view, "document.getElementById('removeAudioButton').click();document.getElementById('confirmDeleteAudio').click()")
            waitFor(view, "state.file===null&&document.getElementById('historyCount').textContent==='0 条记录'")
        } finally {
            inst.runOnMainSync { runtime?.close(); activity.finish() }; inst.waitForIdleSync()
            assertTrue(root.canonicalPath.startsWith(target.cacheDir.canonicalPath + File.separator)); root.deleteRecursively()
        }
    }
}
