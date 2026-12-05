package io.roomillion.android

import android.view.View
import android.view.ViewGroup
import android.widget.Button
import org.junit.Assert.*
import androidx.test.platform.app.InstrumentationRegistry
import android.view.accessibility.AccessibilityNodeInfo

/** Call on the UI thread; exercises the native floating menu and its real actions. */
internal object RoomTestNavigation {
    /** Run on the instrumentation thread; first immersive mode can display a delayed OS tutorial. */
    fun dismissFirstFullscreenTip() {
        val inst = InstrumentationRegistry.getInstrumentation()
        repeat(20) {
            val root = inst.uiAutomation.rootInActiveWindow
            if (root?.packageName?.toString() in setOf("android", "com.android.systemui") &&
                (root?.findAccessibilityNodeInfosByText("Viewing full screen")?.isNotEmpty() == true ||
                    root?.findAccessibilityNodeInfosByText("全屏")?.isNotEmpty() == true)) {
                for (label in listOf("Got it", "知道了", "明白了")) {
                    if (root!!.findAccessibilityNodeInfosByText(label).firstOrNull { it.isClickable }
                        ?.performAction(AccessibilityNodeInfo.ACTION_CLICK) == true) {
                        inst.waitForIdleSync(); return
                    }
                }
            }
            Thread.sleep(100)
        }
    }
    private fun findMenu(view: View): Button? {
        if (view is Button && view.contentDescription == "房间菜单") return view
        if (view is ViewGroup) for (i in 0 until view.childCount) findMenu(view.getChildAt(i))?.let { return it }
        return null
    }
    fun menu(activity: MainActivity): List<String> {
        val trigger = findMenu(activity.window.decorView)
        assertNotNull("房间应保留可访问的悬浮菜单", trigger)
        trigger!!.performClick()
        val list = activity.activeRoomMenu!!.listView
        return (0 until list.adapter.count).map { list.adapter.getItem(it).toString() }
    }
    fun click(activity: MainActivity, label: String) {
        val options = menu(activity)
        val index = options.indexOf(label)
        assertTrue("菜单缺少 $label：$options", index >= 0)
        val list = activity.activeRoomMenu!!.listView
        list.performItemClick(list.getChildAt(index) ?: View(activity), index, list.adapter.getItemId(index))
    }
}
