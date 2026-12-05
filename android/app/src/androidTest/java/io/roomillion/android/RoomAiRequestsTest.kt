package io.roomillion.android

import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class RoomAiRequestsTest {
    @Test fun cancellationIsPageScopedAndCompletedRequestsCanReuseIds() {
        val first = RoomAiRequests(); val second = RoomAiRequests()
        val (id, a) = first.begin("same-id"); val (_, b) = second.begin("same-id")
        assertTrue(first.cancel(id).getBoolean("cancelled")); assertTrue(a.isCancelled); assertFalse(b.isCancelled)
        assertTrue(runCatching { first.begin(id) }.isFailure)
        first.finish(id, a); assertFalse(first.cancel(id).getBoolean("cancelled"))
        val (_, next) = first.begin(id); first.finish(id, a); assertTrue(first.cancel(id).getBoolean("cancelled")); assertTrue(next.isCancelled)
        first.cancelAll(); second.cancelAll(); assertTrue(b.isCancelled); assertFalse(second.cancel(id).getBoolean("cancelled"))
    }
    @Test fun malformedRequestIdsAreRejectedBeforeCreatingOrCancellingRequests() {
        val requests = RoomAiRequests()
        for (id in listOf("", "../room", "bad id", "x".repeat(102))) {
            assertTrue(runCatching { requests.begin(id) }.isFailure); assertTrue(runCatching { requests.cancel(id) }.isFailure)
        }
        val (id, pending) = requests.begin(); requests.cancelAll(); assertTrue(pending.isCancelled); assertFalse(requests.cancel(id).getBoolean("cancelled"))
    }
}
