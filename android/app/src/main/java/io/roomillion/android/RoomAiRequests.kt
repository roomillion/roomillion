package io.roomillion.android

import org.json.JSONObject
import java.util.UUID

/** Owned by one room page; a matching ID in another room is unrelated. */
internal class RoomAiRequests {
    private val requests = mutableMapOf<String, AiRequestCancellation>()
    private fun validate(id: String): String {
        require(id.matches(Regex("[A-Za-z0-9][A-Za-z0-9._:-]{0,100}"))) { "AI 请求标识无效" }
        return id
    }
    @Synchronized fun begin(id: String = UUID.randomUUID().toString()): Pair<String, AiRequestCancellation> {
        validate(id); require(!requests.containsKey(id)) { "AI 请求标识正在使用，请为每次请求创建新标识" }
        val cancellation = AiRequestCancellation(); requests[id] = cancellation
        return id to cancellation
    }
    @Synchronized fun finish(id: String, cancellation: AiRequestCancellation) {
        if (requests[id] === cancellation) requests.remove(id)
    }
    @Synchronized fun cancel(id: String): JSONObject {
        validate(id); val request = requests[id]; request?.cancel()
        return JSONObject().put("cancelled", request != null)
    }
    @Synchronized fun cancelAll() { requests.values.forEach { it.cancel() }; requests.clear() }
}
