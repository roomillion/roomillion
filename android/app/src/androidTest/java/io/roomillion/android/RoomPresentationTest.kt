package io.roomillion.android

import android.content.Intent
import android.content.pm.ShortcutManager
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.MotionEvent
import android.os.SystemClock
import android.view.accessibility.AccessibilityNodeInfo
import android.webkit.WebView
import android.widget.Button
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Before
import org.junit.Test
import org.junit.Assert.*
import org.junit.Assume.assumeTrue
import org.junit.runner.RunWith
import java.io.File
import java.io.ByteArrayOutputStream
import java.security.MessageDigest
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

@RunWith(AndroidJUnit4::class)
class RoomPresentationTest {
    private val inst get() = InstrumentationRegistry.getInstrumentation()
    private val context get() = inst.targetContext
    private val store get() = RoomPackageStore(File(context.filesDir, "rooms"))
    private val one = "io.roomillion.test.presentation"
    private val two = "io.roomillion.test.presentation-two"
    private var activity: MainActivity? = null
    private fun fixture(id: String, name: String, permissions: JSONObject = JSONObject().put("database", "private").put("files", JSONArray().put("export"))): ByteArray {
        val files = linkedMapOf(
            "manifest.json" to JSONObject().put("formatVersion", "0.1").put("id", id).put("name", name)
                .put("version", "1.0.0").put("entry", "app/index.html").put("runtime", JSONObject().put("roomSdk", "1"))
                .put("permissions", permissions).toString().toByteArray(),
            "app/index.html" to "<!doctype html><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'><body style='margin:0;background:#e8f0ff'><h1>$name</h1><input id='input' placeholder='测试输入'><p>房间应占满内容区域，菜单可以移动。</p>".toByteArray()
        )
        val index = JSONArray()
        files.forEach { (name, bytes) -> index.put(JSONObject().put("path", name).put("size", bytes.size)
            .put("sha256", MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) })) }
        files["integrity.json"] = JSONObject().put("algorithm", "sha256").put("files", index).toString().toByteArray()
        return ByteArrayOutputStream().also { out -> ZipOutputStream(out).use { zip ->
            files.forEach { (name, bytes) -> zip.putNextEntry(ZipEntry(name)); zip.write(bytes); zip.closeEntry() }
        } }.toByteArray()
    }
    private fun find(view: View, predicate: (View) -> Boolean): View? {
        if (predicate(view)) return view
        if (view is ViewGroup) for (i in 0 until view.childCount) find(view.getChildAt(i), predicate)?.let { return it }
        return null
    }
    private fun waitFor(condition: () -> Boolean) { repeat(150) { if (condition()) return; Thread.sleep(100) }; error("房间显示/桌面流程未达到预期状态") }
    private fun eval(view: WebView, code: String): String {
        val done = CountDownLatch(1); var result = ""
        inst.runOnMainSync { view.evaluateJavascript(code) { result = it; done.countDown() } }
        assertTrue(done.await(10, TimeUnit.SECONDS)); return result
    }
    private fun web(): WebView {
        var view: WebView? = null
        waitFor { inst.runOnMainSync { view = activity?.let { find(it.window.decorView) { v -> v is WebView } as? WebView } }; view != null }
        waitFor { eval(view!!, "typeof room").contains("object") }
        waitFor { eval(view!!, "document.readyState==='complete'&&!!document.getElementById('input')").contains("true") }
        val painted = CountDownLatch(1)
        inst.runOnMainSync { view!!.postVisualStateCallback(SystemClock.uptimeMillis(), object : WebView.VisualStateCallback() {
            override fun onComplete(requestId: Long) { painted.countDown() }
        }) }
        assertTrue("房间内容尚未准备绘制", painted.await(10, TimeUnit.SECONDS))
        inst.waitForIdleSync()
        RoomTestNavigation.dismissFirstFullscreenTip()
        return view!!
    }
    private fun start(id: String = one): MainActivity {
        val intent = RoomShortcuts(context).build(store.readInstalled(id)).intent!!
        return (inst.startActivitySync(intent) as MainActivity).also { activity = it }
    }
    private fun menu(label: String) { inst.runOnMainSync { RoomTestNavigation.click(activity!!, label) }; inst.waitForIdleSync() }
    private fun pointer(down: Long, action: Int, x: Float, y: Float) {
        val event = MotionEvent.obtain(down, SystemClock.uptimeMillis(), action, x, y, 0)
        event.source = android.view.InputDevice.SOURCE_TOUCHSCREEN
        try { assertTrue(inst.uiAutomation.injectInputEvent(event, true)) } finally { event.recycle() }
    }
    private fun barsVisible(): Boolean {
        var visible = true
        inst.runOnMainSync {
            val insets = activity!!.window.decorView.rootWindowInsets
            visible = insets == null || insets.isVisible(WindowInsets.Type.statusBars()) || insets.isVisible(WindowInsets.Type.navigationBars())
        }
        return visible
    }
    @Before fun prepare() {
        for ((id, name) in listOf(one to "全屏直达测试", two to "第二房间测试")) {
            if (store.list().any { it.id == id }) { RoomPermissionStore(context).revoke(store.readInstalled(id)); store.uninstall(id) }
            val room = store.install(fixture(id, name).inputStream())
            val permissions = RoomPermissionStore(context); permissions.save(room, permissions.requested(room))
            context.getSharedPreferences("room-presentation", 0).edit().remove(id).commit()
        }
    }
    @After fun cleanup() {
        activity?.let { inst.runOnMainSync { it.finish() }; inst.waitForIdleSync() }
        for (id in listOf(one, two)) {
            if (store.list().any { it.id == id }) { RoomPermissionStore(context).revoke(store.readInstalled(id)); store.uninstall(id) }
            context.getSharedPreferences("room-presentation", 0).edit().remove(id).commit()
        }
        RoomShortcuts(context).sync(store.list())
    }
    private fun permissionDialog(): android.app.AlertDialog {
        var dialog: android.app.AlertDialog? = null
        waitFor { inst.runOnMainSync {
            val field = MainActivity::class.java.getDeclaredField("roomPermissionDialog").apply { isAccessible = true }
            dialog = field.get(activity) as? android.app.AlertDialog
        }; dialog?.isShowing == true }
        return dialog!!
    }
    @Test fun allowAllGrantsOnlyCurrentDeclarationsAndOpensRoom() {
        val declarations = JSONObject().put("database", "private")
            .put("files", JSONArray().put("pick").put("export"))
            .put("ai", JSONObject().put("roles", JSONArray().put("general")))
            .put("multiplayer", JSONArray().put("host").put("join"))
            .put("media", JSONArray().put("microphone"))
            .put("network", JSONArray().put("https://example.test"))
            .put("credentials", JSONArray().put("test-api"))
            .put("location", JSONArray().put("approximate"))
        val room = store.install(fixture(one, "全部授权测试", declarations).inputStream())
        val permissions = RoomPermissionStore(context); permissions.revoke(room)
        val other = store.readInstalled(two); val previous = permissions.read(other)
        start(); val dialog = permissionDialog()
        inst.runOnMainSync {
            assertEquals(9, dialog.listView.count)
            assertEquals("全部允许", dialog.getButton(android.app.AlertDialog.BUTTON_NEUTRAL).text.toString())
            dialog.getButton(android.app.AlertDialog.BUTTON_NEUTRAL).performClick()
        }
        web()
        assertEquals(permissions.requested(room), permissions.read(room))
        assertEquals(previous, permissions.read(other))
        assertFalse(dialog.isShowing)
    }
    @Test fun individualChoicesAreStillRespected() {
        val room = store.install(fixture(one, "逐项授权测试", JSONObject().put("database", "private")
            .put("files", JSONArray().put("pick").put("export"))).inputStream())
        val permissions = RoomPermissionStore(context); permissions.revoke(room)
        start(); val dialog = permissionDialog()
        inst.runOnMainSync {
            val list = dialog.listView
            list.performItemClick(list.getChildAt(1) ?: View(activity), 1, list.adapter.getItemId(1))
            dialog.getButton(android.app.AlertDialog.BUTTON_POSITIVE).performClick()
        }
        web(); assertEquals(RoomGrants(export=true), permissions.read(room))
    }
    @Test fun decliningAuthorizationDoesNotGrantAnyRequestedCapabilities() {
        val room = store.readInstalled(one); val permissions = RoomPermissionStore(context); permissions.revoke(room)
        start(); val dialog = permissionDialog()
        inst.runOnMainSync { dialog.getButton(android.app.AlertDialog.BUTTON_NEGATIVE).performClick() }
        web(); assertEquals(RoomGrants(), permissions.read(room))
    }
    @Test fun fullscreenMenuPreservesPageAndRestoresWorkbenchBars() {
        val room = store.readInstalled(one); room.data.mkdirs(); File(room.data, "keep.txt").writeText("keep")
        start(); val view = web()
        waitFor { !barsVisible() }
        inst.uiAutomation.takeScreenshot()?.let { image -> File(context.filesDir, "fullscreen-room.png").outputStream().use {
            image.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it)
        } }
        inst.runOnMainSync {
            assertTrue(view.height >= activity!!.window.decorView.height * .9)
            assertNull(find(activity!!.window.decorView) { it is Button && it.text == "返回房间列表" })
            val menu = find(activity!!.window.decorView) { it.contentDescription == "房间菜单" }
            assertNotNull(menu)
        }
        eval(view, "window.pageMarker='retained'")
        menu("退出全屏"); waitFor { barsVisible() }
        assertEquals("\"retained\"", eval(view, "pageMarker"))
        menu("进入全屏"); waitFor { !barsVisible() }
        assertEquals("\"retained\"", eval(view, "pageMarker"))
        menu("返回房间列表"); waitFor { barsVisible() }
        assertEquals("keep", File(room.data, "keep.txt").readText())
    }
    @Test fun warmShortcutSwitchesRoomsAndSameRoomKeepsCurrentPage() {
        val current = start(); val first = web(); eval(first, "window.pageMarker='first'")
        inst.runOnMainSync { current.startActivity(RoomShortcuts(context).build(store.readInstalled(one)).intent) }
        inst.waitForIdleSync(); assertEquals("\"first\"", eval(first, "pageMarker"))
        inst.runOnMainSync { current.startActivity(RoomShortcuts(context).build(store.readInstalled(two)).intent) }
        waitFor { runCatching { eval(web(), "document.body.innerText").contains("第二房间测试") }.getOrDefault(false) }
        assertEquals(Intent.ACTION_MAIN, current.intent.action)
        assertNull(current.intent.getStringExtra(RoomShortcuts.EXTRA_ROOM_ID))
    }
    @Test fun fullscreenChoicePersistsPerRoom() {
        val current = start(); web(); menu("退出全屏"); waitFor { barsVisible() }
        menu("返回房间列表")
        inst.runOnMainSync { current.startActivity(RoomShortcuts(context).build(store.readInstalled(one)).intent) }
        web(); assertTrue(barsVisible()); menu("返回房间列表")
        inst.runOnMainSync { current.startActivity(RoomShortcuts(context).build(store.readInstalled(two)).intent) }
        web(); waitFor { !barsVisible() }
    }
    @Test fun draggableMenuStaysReachableWhenKeyboardResizesRoom() {
        start(); val view = web(); waitFor { !barsVisible() }
        waitFor { var focus = false; inst.runOnMainSync { focus = activity!!.hasWindowFocus() }; focus }
        var trigger: Button? = null
        val point = IntArray(2)
        inst.runOnMainSync {
            trigger = find(activity!!.window.decorView) { it.contentDescription == "房间菜单" } as Button
            trigger!!.getLocationOnScreen(point)
        }
        val x = point[0] + trigger!!.width / 2f; val y = point[1] + trigger!!.height / 2f
        val now = SystemClock.uptimeMillis()
        pointer(now, MotionEvent.ACTION_DOWN, x, y)
        for (step in 1..8) pointer(now, MotionEvent.ACTION_MOVE, x - 50f, y + step * view.height / 10f)
        pointer(now, MotionEvent.ACTION_UP, x - 50f, y + view.height * .8f)
        inst.waitForIdleSync()
        inst.runOnMainSync { assertTrue(trigger!!.translationY > 0) }
        val rect = JSONObject(eval(view, "(()=>{const r=document.getElementById('input').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2,w:innerWidth}})()"))
        inst.runOnMainSync { view.getLocationOnScreen(point) }
        val scale = view.width / rect.getDouble("w")
        val tx = (point[0] + rect.getDouble("x") * scale).toFloat(); val ty = (point[1] + rect.getDouble("y") * scale).toFloat()
        val tap = SystemClock.uptimeMillis()
        pointer(tap, MotionEvent.ACTION_DOWN, tx, ty)
        pointer(tap, MotionEvent.ACTION_UP, tx, ty)
        try {
            var retryInputTap = false
            waitFor {
                // Android 12 shows a delayed, system-owned first-immersive tutorial.
                // Acknowledge it as a user would, then retry the obscured input tap.
                val active = inst.uiAutomation.rootInActiveWindow
                if (active?.packageName?.toString() == "android") {
                    for (label in listOf("Got it", "知道了", "明白了")) {
                        if (active.findAccessibilityNodeInfosByText(label).firstOrNull { it.isClickable }
                            ?.performAction(AccessibilityNodeInfo.ACTION_CLICK) == true) retryInputTap = true
                    }
                }
                var focused = false
                inst.runOnMainSync { focused = activity!!.hasWindowFocus() }
                if (retryInputTap && focused) {
                    val retry = SystemClock.uptimeMillis()
                    pointer(retry, MotionEvent.ACTION_DOWN, tx, ty); pointer(retry, MotionEvent.ACTION_UP, tx, ty)
                    retryInputTap = false
                }
                var shown = false
                inst.runOnMainSync { shown = activity!!.window.decorView.rootWindowInsets?.isVisible(WindowInsets.Type.ime()) == true }
                shown
            }
        } catch (error: Exception) {
            val root = inst.uiAutomation.rootInActiveWindow
            fun texts(node: AccessibilityNodeInfo?): List<String> = if (node == null) emptyList() else
                listOfNotNull(node.text?.toString(), node.contentDescription?.toString()) + (0 until node.childCount).flatMap { texts(node.getChild(it)) }
            File(context.filesDir, "keyboard-failure.txt").writeText("point=$tx,$ty rect=$rect\nwindow=${root?.packageName} texts=${texts(root)}\n" +
                eval(view,"({active:document.activeElement?.id,inner:innerWidth,dpr:devicePixelRatio,visual:visualViewport.scale,input:document.getElementById('input').getBoundingClientRect().toJSON()})"))
            inst.uiAutomation.takeScreenshot()?.let { image -> File(context.filesDir,"keyboard-failure.png").outputStream().use { image.compress(android.graphics.Bitmap.CompressFormat.PNG,100,it) } }
            throw error
        }
        inst.runOnMainSync {
            val menu = trigger!!; val parent = menu.parent as ViewGroup
            assertTrue(menu.top + menu.translationY + menu.height <= parent.height + 1)
            assertTrue(menu.isShown)
            activity!!.window.insetsController!!.hide(WindowInsets.Type.ime())
        }
        menu("返回房间列表"); waitFor { barsVisible() }
    }
    @Test fun shortcutCannotBypassGrantsOrOpenUninstalledPaths() {
        val room = store.readInstalled(one); RoomPermissionStore(context).revoke(room)
        start()
        waitFor { inst.uiAutomation.rootInActiveWindow?.findAccessibilityNodeInfosByText("暂不授权")?.isNotEmpty() == true }
        assertNull(RoomPermissionStore(context).read(room))
        val button = inst.uiAutomation.rootInActiveWindow.findAccessibilityNodeInfosByText("暂不授权").first()
        assertTrue(button.performAction(AccessibilityNodeInfo.ACTION_CLICK)); web()
        assertFalse(RoomPermissionStore(context).read(room)!!.export)
        inst.runOnMainSync {
            val choices = RoomTestNavigation.menu(activity!!)
            assertFalse(choices.contains("切换默认 AI")); assertFalse(choices.contains("联机与手机热点"))
            activity!!.activeRoomMenu!!.dismiss()
        }
        for (id in listOf("../../secrets", "io.roomillion.test.missing")) {
            val invalid = Intent(context, MainActivity::class.java).setAction(RoomShortcuts.ACTION_OPEN).putExtra(RoomShortcuts.EXTRA_ROOM_ID, id)
            inst.runOnMainSync { activity!!.startActivity(invalid) }; inst.waitForIdleSync()
            assertEquals(Intent.ACTION_MAIN, activity!!.intent.action)
            inst.runOnMainSync { assertNull(find(activity!!.window.decorView) { it is WebView }) }
        }
    }
    @Test fun launcherPinsOpensAndDisablesRoomShortcut() {
        val manager = context.getSystemService(ShortcutManager::class.java)
        assumeTrue(manager.isRequestPinShortcutSupported)
        val room = store.readInstalled(one)
        val shortcut = RoomShortcuts(context).build(room)
        assertEquals(one, RoomShortcuts.roomId(shortcut.intent!!))
        assertNull(shortcut.intent!!.data)
        assertEquals(MainActivity::class.java.name, shortcut.intent!!.component!!.className)
        assertEquals(setOf(RoomShortcuts.EXTRA_ROOM_ID), shortcut.intent!!.extras!!.keySet())
        assertEquals(RoomShortcuts.id(one), shortcut.id)
        start(); web()
        inst.runOnMainSync { RoomShortcuts(context).pin(room) }
        assertTrue(manager.dynamicShortcuts.any { it.id == shortcut.id })
        waitFor {
            if (manager.pinnedShortcuts.any { it.id == shortcut.id && it.isEnabled }) true else {
                val root = inst.uiAutomation.rootInActiveWindow
                if (root?.packageName?.toString() != context.packageName) {
                    for (label in listOf("Add to home screen", "Add automatically", "Add", "添加到主屏幕", "自动添加", "添加")) {
                        root?.findAccessibilityNodeInfosByText(label)?.firstOrNull { it.isClickable && it.text?.toString()?.equals(label, true) == true }
                            ?.performAction(AccessibilityNodeInfo.ACTION_CLICK)
                    }
                }
                false
            }
        }
        waitFor { RoomShortcuts(context).status(one).state == RoomShortcutState.CONFIRMED }
        waitFor { context.getSharedPreferences("room-shortcut-requests", 0).getBoolean(shortcut.id + ".confirmed", false) }
        inst.uiAutomation.performGlobalAction(android.accessibilityservice.AccessibilityService.GLOBAL_ACTION_HOME)
        waitFor {
            val node = inst.uiAutomation.rootInActiveWindow?.findAccessibilityNodeInfosByText("全屏直达测试")?.firstOrNull { it.isClickable }
            node?.performAction(AccessibilityNodeInfo.ACTION_CLICK) == true
        }
        val view = web(); assertTrue(eval(view, "document.body.innerText").contains("全屏直达测试"))
        menu("返回房间列表"); store.uninstall(one); RoomShortcuts(context).sync(store.list())
        assertFalse(manager.pinnedShortcuts.first { it.id == shortcut.id }.isEnabled)
        assertFalse(manager.dynamicShortcuts.any { it.id == shortcut.id })
    }

    @Test fun missingLauncherConfirmationShowsPermissionAndRetryHelpWithoutReloadingRoom() {
        start(); val view = web(); eval(view, "window.keepShortcutPage='preserved'")
        inst.runOnMainSync {
            MainActivity::class.java.getDeclaredMethod("showShortcutHelp", InstalledRoom::class.java, RoomShortcutResult::class.java).apply { isAccessible = true }
                .invoke(activity, store.readInstalled(one), RoomShortcutResult(RoomShortcutState.UNCONFIRMED, true))
        }
        waitFor { activity!!.activeShortcutHelp?.isShowing == true }
        waitFor { inst.uiAutomation.rootInActiveWindow?.findAccessibilityNodeInfosByText("应用权限设置")?.isNotEmpty() == true }
        val root = inst.uiAutomation.rootInActiveWindow
        assertTrue(root.findAccessibilityNodeInfosByText("尚未收到手机桌面").isNotEmpty())
        assertTrue(root.findAccessibilityNodeInfosByText("应用权限设置").isNotEmpty())
        assertTrue(root.findAccessibilityNodeInfosByText("重新尝试").isNotEmpty())
        assertTrue(root.findAccessibilityNodeInfosByText("长按").isNotEmpty())
        inst.runOnMainSync { activity!!.activeShortcutHelp!!.getButton(android.app.AlertDialog.BUTTON_NEGATIVE).performClick() }
        assertEquals("\"preserved\"", eval(view, "window.keepShortcutPage"))
    }
}
