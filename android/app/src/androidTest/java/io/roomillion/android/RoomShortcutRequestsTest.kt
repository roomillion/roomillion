package io.roomillion.android

import android.content.Intent
import android.content.IntentSender
import android.content.pm.ShortcutInfo
import android.provider.Settings
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

@RunWith(AndroidJUnit4::class)
class RoomShortcutRequestsTest {
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private val room = InstalledRoom("io.roomillion.test.shortcut-request", "快捷方式测试", "1.0.0", "app/index.html", JSONObject(), File("unused-program"), File("unused-data"))
    private class Launcher : RoomShortcutLauncher {
        var support = true; var accepted = true; var available = true; var fail = false; var calls = 0
        val pinned = mutableSetOf<String>(); val published = mutableListOf<ShortcutInfo>()
        override fun supported() = support
        override fun pinnedIds(): Set<String> = pinned.toSet()
        override fun request(shortcut: ShortcutInfo, callback: IntentSender): Boolean { calls++; if (fail) error("模拟桌面拒绝权限"); return accepted }
        override fun publish(shortcut: ShortcutInfo): Boolean { published.add(shortcut); return available }
    }
    @Before fun reset() { context.getSharedPreferences("room-shortcut-requests", 0).edit().clear().commit() }
    private fun callback(token: String?, id: String = room.id) = Intent().setAction(RoomShortcuts.ACTION_PINNED).putExtra(RoomShortcuts.EXTRA_ROOM_ID, id).putExtra(RoomShortcuts.EXTRA_TOKEN, token)

    @Test fun acceptedRequestNeverClaimsSuccessWithoutPinAndTimeoutRemainsUnconfirmed() {
        val launcher = Launcher(); var now = 1000L
        val shortcuts = RoomShortcuts(context, launcher, { true }, { now })
        assertEquals(RoomShortcutState.REQUESTED, shortcuts.pin(room).state)
        assertEquals(RoomShortcutState.REQUESTED, shortcuts.pin(room).state); assertEquals(1, launcher.calls)
        val first = shortcuts.token(room.id)
        assertFalse(shortcuts.confirm(callback(first)))
        now += RoomShortcuts.CONFIRM_WAIT_MS
        assertEquals(RoomShortcutState.UNCONFIRMED, shortcuts.status(room.id).state)
        assertEquals(RoomShortcutState.REQUESTED, shortcuts.pin(room).state); assertEquals(2, launcher.calls)
        launcher.pinned.add(RoomShortcuts.id(room.id))
        assertFalse(shortcuts.confirm(callback(first)))
        assertTrue(shortcuts.confirm(callback(shortcuts.token(room.id))))
        assertEquals(RoomShortcutState.CONFIRMED, shortcuts.status(room.id).state)
        assertEquals(room.id, RoomShortcuts.roomId(launcher.published.last().intent!!))
    }
    @Test fun anOldPinFromAnotherLauncherDoesNotPreventNewRequestOrCountAsNewSuccess() {
        val launcher = Launcher(); launcher.pinned.add(RoomShortcuts.id(room.id)); var now = 1000L
        val shortcuts = RoomShortcuts(context, launcher, { true }, { now })
        assertEquals(RoomShortcutState.REQUESTED, shortcuts.pin(room).state); assertEquals(1, launcher.calls)
        now += RoomShortcuts.CONFIRM_WAIT_MS
        assertEquals(RoomShortcutState.UNCONFIRMED, shortcuts.status(room.id).state)
        assertTrue(shortcuts.confirm(callback(shortcuts.token(room.id))))
        assertEquals(RoomShortcutState.CONFIRMED, shortcuts.status(room.id).state)
    }
    @Test fun deniedUnsupportedAndThrowingLaunchersStillOfferDynamicFallback() {
        for (kind in listOf("unsupported", "denied", "throws")) {
            val launcher = Launcher().apply { support = kind != "unsupported"; accepted = kind != "denied"; fail = kind == "throws" }
            val shortcuts = RoomShortcuts(context, launcher, { true })
            val result = shortcuts.pin(room)
            assertEquals(if (kind == "unsupported") RoomShortcutState.UNSUPPORTED else RoomShortcutState.REJECTED, result.state)
            assertTrue(result.manualAvailable); assertEquals(1, launcher.published.size); assertNull(shortcuts.token(room.id))
        }
    }
    @Test fun callbacksAreBoundToRequestInstalledRoomAndActualPin() {
        val launcher = Launcher(); var installed = true
        val shortcuts = RoomShortcuts(context, launcher, { installed })
        shortcuts.pin(room); val token = shortcuts.token(room.id); launcher.pinned.add(RoomShortcuts.id(room.id))
        assertFalse(shortcuts.confirm(callback("wrong-token")))
        assertFalse(shortcuts.confirm(callback(token, "../system-files")))
        assertFalse(shortcuts.confirm(callback(token).setAction("forged")))
        installed = false; assertFalse(shortcuts.confirm(callback(token)))
        assertTrue(runCatching { shortcuts.pin(room) }.isFailure)
        val settings = shortcuts.settingsIntent(); assertEquals(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, settings.action)
        assertEquals("package:${context.packageName}", settings.data.toString())
        val receiver = context.packageManager.getReceiverInfo(android.content.ComponentName(context, RoomShortcutPinnedReceiver::class.java), 0)
        assertFalse(receiver.exported)
    }
}
