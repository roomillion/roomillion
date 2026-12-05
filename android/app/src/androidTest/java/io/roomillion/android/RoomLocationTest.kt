package io.roomillion.android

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

@RunWith(AndroidJUnit4::class)
class RoomLocationTest {
    private val inst get() = InstrumentationRegistry.getInstrumentation()
    private val context get() = inst.targetContext
    private fun room(declared: Boolean = true): InstalledRoom {
        val root = File(context.cacheDir, "location-${UUID.randomUUID()}").apply { mkdirs() }
        val manifest = JSONObject().put("permissions", JSONObject().put("location", JSONArray(if (declared) listOf("approximate") else emptyList<String>())))
        File(root, "manifest.json").writeText(manifest.toString())
        return InstalledRoom("cn.test.${UUID.randomUUID()}", "位置测试", "1.0.0", "app/index.html", manifest, root, File(root, "data"))
    }
    @Test fun declarationAndUserGrantAreRequiredAndManifestChangesInvalidateGrant() {
        val first = room(); val other = room(false); val store = RoomPermissionStore(context)
        try {
            assertTrue(store.requested(first).location); assertFalse(store.requested(other).location)
            store.save(first, RoomGrants(location=true)); assertTrue(store.read(first)!!.location)
            assertNull(store.read(other)); assertTrue(runCatching { store.save(other, RoomGrants(location=true)) }.isFailure)
            File(first.program, "manifest.json").appendText(" "); assertNull(store.read(first))
            inst.runOnMainSync {
                val source = RoomLocationProvider { error("must not read device") }
                for ((r, grants) in listOf(first to RoomGrants(), other to RoomGrants(location=true))) {
                    val broker = RoomLocationBroker(r, grants, { true }, { it(true) }, source)
                    assertTrue(runCatching { broker.get(JSONObject()) {} }.isFailure)
                }
            }
        } finally { store.revoke(first); store.revoke(other); first.program.deleteRecursively(); other.program.deleteRecursively() }
    }
    @Test fun positionIsRoundedAndAddressIsOptionalWithoutNetwork() {
        val room = room(); val done = CountDownLatch(1); var result: JSONObject? = null
        try {
            inst.runOnMainSync {
                val broker = RoomLocationBroker(room, RoomGrants(location=true), { true }, { it(true) }, RoomLocationProvider { reply ->
                    reply(Result.success(RoomPosition(31.234567, 121.476543, 30.0, System.currentTimeMillis()))); {}
                })
                broker.get(JSONObject()) { result = it.getOrThrow(); done.countDown() }
            }
            assertTrue(done.await(5, TimeUnit.SECONDS))
            assertEquals(31.23, result!!.getDouble("latitude"), 0.000001); assertEquals(121.48, result!!.getDouble("longitude"), 0.000001)
            assertEquals(1600.0, result!!.getDouble("accuracy"), 0.1); assertTrue(result!!.getBoolean("approximate")); assertEquals("", result!!.getString("city"))
        } finally { room.program.deleteRecursively() }
    }
    @Test fun deniedAndBackgroundRequestsNeverStartProviderAndBadOptionsFail() {
        val room = room()
        try { inst.runOnMainSync {
            val source = RoomLocationProvider { error("must not read device") }
            val denied = RoomLocationBroker(room, RoomGrants(location=true), { true }, { it(false) }, source)
            var rejected = false; denied.get(JSONObject()) { rejected = it.isFailure }; assertTrue(rejected)
            val background = RoomLocationBroker(room, RoomGrants(location=true), { false }, { error("must not request permission") }, source)
            assertTrue(runCatching { background.get(JSONObject()) {} }.isFailure)
            for (options in listOf(JSONObject().put("timeoutMs", "1000"), JSONObject().put("timeoutMs", 1.5), JSONObject().put("timeoutMs", 0), JSONObject().put("enableHighAccuracy", true))) {
                assertTrue(runCatching { denied.get(options) {} }.isFailure)
            }
        } } finally { room.program.deleteRecursively() }
    }
    @Test fun cancellationIsPageScopedLateCallbacksIgnoredAndTimeoutCompletes() {
        val room = room(); val done = CountDownLatch(1); var timedOut = false
        try {
            inst.runOnMainSync {
                var callback: ((Result<RoomPosition>) -> Unit)? = null; var cancelled = false; var replies = 0
                val source = RoomLocationProvider { callback = it; { cancelled = true } }
                val first = RoomLocationBroker(room, RoomGrants(location=true), { true }, { it(true) }, source)
                first.get(JSONObject()) { replies++; assertTrue(it.isFailure) }
                assertTrue(runCatching { first.get(JSONObject()) {} }.isFailure)
                first.cancel(); assertTrue(cancelled); assertEquals(1, replies)
                callback!!(Result.success(RoomPosition(1.0, 2.0, 100.0, System.currentTimeMillis())))
                val second = RoomLocationBroker(room, RoomGrants(location=true), { true }, { it(true) }, RoomLocationProvider { {} })
                second.get(JSONObject().put("timeoutMs", 1000)) { timedOut = it.exceptionOrNull()?.message?.contains("超时") == true; done.countDown() }
                first.cancel(); assertEquals(1, replies)
            }
            assertTrue(done.await(5, TimeUnit.SECONDS)); assertTrue(timedOut)
        } finally { room.program.deleteRecursively() }
    }
    @Test fun invalidAndStaleFixesAreRejected() {
        val room = room()
        try {
            for (position in listOf(RoomPosition(Double.NaN, 2.0, 100.0, System.currentTimeMillis()), RoomPosition(91.0, 2.0, 100.0, System.currentTimeMillis()), RoomPosition(1.0, 2.0, 100.0, 100))) {
                val done = CountDownLatch(1); var failed = false
                inst.runOnMainSync {
                    val broker = RoomLocationBroker(room, RoomGrants(location=true), { true }, { it(true) }, RoomLocationProvider { reply -> reply(Result.success(position)); {} })
                    broker.get(JSONObject()) { failed = it.isFailure; done.countDown() }
                }
                assertTrue(done.await(5, TimeUnit.SECONDS)); assertTrue(failed)
            }
        } finally { room.program.deleteRecursively() }
    }
    @Test fun cleanupFailureCannotStrandTheRoomPromise() {
        val room = room()
        try { inst.runOnMainSync {
            val broker = RoomLocationBroker(room, RoomGrants(location=true), { true }, { it(true) }, RoomLocationProvider { { error("permission changed during cleanup") } })
            var completed = false; broker.get(JSONObject()) { completed = it.isFailure }; broker.cancel(); assertTrue(completed)
            broker.cancel()
        } } finally { room.program.deleteRecursively() }
    }
}
