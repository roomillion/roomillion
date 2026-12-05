package io.roomillion.android

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.json.JSONObject
import java.io.File
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID

@RunWith(AndroidJUnit4::class)
class RoomNetworkBrokerTest {
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private fun room(): InstalledRoom {
        val root = File(context.cacheDir, "network-test-${UUID.randomUUID()}").apply { mkdirs() }
        val permissions = JSONObject().put("network", org.json.JSONArray(listOf("https://service.example.test")))
            .put("credentials", org.json.JSONArray(listOf("service-key"))).put("media", org.json.JSONArray(listOf("microphone")))
        val manifest = JSONObject().put("id", "cn.test.${UUID.randomUUID().toString().take(12)}").put("permissions", permissions)
        return InstalledRoom(manifest.getString("id"), "测试", "1.0.0", "app/index.html", manifest, root, File(root, "data"))
    }
    @Test fun ownedCredentialsAreEncryptedBoundToOriginAndIsolatedAcrossRooms() {
        val first = room(); val second = room(); val store = RoomCredentialStore(context); val grants = RoomGrants(network=true,credentials=true,microphone=true)
        val input = JSONObject().put("alias","service-key").put("origin","https://service.example.test").put("value","synthetic-secret").put("remember",true).put("headerName","api-key").put("prefix","")
        try {
            val saved = store.set(first, grants, input); assertFalse(saved.toString().contains("synthetic-secret")); assertTrue(saved.getBoolean("available"))
            assertEquals("synthetic-secret", RoomCredentialStore(context).resolve(first,grants,"service-key","https://service.example.test/v1").second)
            assertEquals(0,store.list(second,grants).length())
            assertTrue(runCatching { store.resolve(first,grants,"service-key","https://evil.example.test") }.isFailure)
            assertTrue(runCatching { store.set(first,grants.copy(credentials=false),input) }.isFailure)
            assertTrue(runCatching { store.set(first,grants.copy(network=false),input) }.isFailure)
            assertTrue(runCatching { store.set(first,grants,JSONObject(input.toString()).put("headerName","cookie")) }.isFailure)
            assertTrue(runCatching { store.set(first,grants,JSONObject(input.toString()).put("value","bad\nvalue")) }.isFailure)
            assertFalse(File(context.applicationInfo.dataDir,"shared_prefs/room-owned-credentials.xml").readText().contains("synthetic-secret"))
            store.remove(second,grants,"service-key"); assertTrue(store.list(first,grants).getJSONObject(0).getBoolean("available"))
            store.removeRoom(first); assertEquals(0,store.list(first,grants).length())
        } finally { store.removeRoom(first);store.removeRoom(second);first.program.deleteRecursively();second.program.deleteRecursively() }
    }
    @Test fun httpsTransportInjectsOwnedCredentialStagesLargeBodyAndReturnsChunkedResponse() {
        val room=room();val grants=RoomGrants(network=true,credentials=true);val credentials=RoomCredentialStore(context)
        RoomNetworkBroker.setEnabled(context,true)
        credentials.set(room,grants,JSONObject().put("alias","service-key").put("origin","https://service.example.test").put("headerName","api-key").put("prefix","").put("value","test-key"))
        val sent=ByteArrayOutputStream();val properties=mutableMapOf<String,String>()
        val connection=object:HttpURLConnection(URL("https://service.example.test/v1")){
            override fun connect(){};override fun disconnect(){};override fun usingProxy()=false
            override fun getOutputStream()=sent;override fun getInputStream()=ByteArrayInputStream("第一段\n第二段".toByteArray())
            override fun getResponseCode()=200;override fun getResponseMessage()="OK"
            override fun getHeaderFields():Map<String,List<String>> = mapOf("Content-Type" to listOf("text/event-stream"),"Set-Cookie" to listOf("hidden=value"))
            override fun setRequestProperty(key:String,value:String){properties[key]=value}
        }
        val broker=RoomNetworkBroker(context,room,grants){connection}
        try {
            val body=broker.beginBody().getString("token");val bytes=ByteArray(200000){'x'.code.toByte()};repeat(4){broker.writeBody(body,android.util.Base64.encodeToString(bytes,android.util.Base64.NO_WRAP))}
            val request=broker.prepare(JSONObject().put("url","https://service.example.test/v1").put("method","POST").put("bodyToken",body).put("credentialAlias","service-key").put("requestId","test"))
            val response=broker.open(request);assertEquals("test-key",properties["api-key"]);assertEquals(800000,sent.size());assertFalse(response.toString().contains("hidden=value"));assertFalse(response.toString().contains("test-key"))
            val chunk=broker.read(response.getString("token"),JSONObject().put("maxBytes",256));assertTrue(chunk.getInt("bytes")>0)
            assertTrue(broker.read(response.getString("token"),JSONObject()).getBoolean("done"))
            assertFalse(broker.cancel("test"))
        } finally {broker.destroy();credentials.removeRoom(room);room.program.deleteRecursively()}
    }
    @Test fun missingGrantDisabledNetworkAndCrossOriginRequestsAreRejectedBeforeConnecting() {
        val room=room();val broker=RoomNetworkBroker(context,room,RoomGrants(network=true)){error("不应该连接")}
        try {
            RoomNetworkBroker.setEnabled(context,false);assertTrue(runCatching{broker.prepare(JSONObject().put("url","https://service.example.test"))}.isFailure)
            RoomNetworkBroker.setEnabled(context,true);assertTrue(runCatching{broker.prepare(JSONObject().put("url","https://other.example.test"))}.isFailure)
            assertTrue(runCatching{broker.prepare(JSONObject().put("url","http://service.example.test"))}.isFailure)
            val pending=broker.prepare(JSONObject().put("url","https://service.example.test").put("requestId","same"))
            assertTrue(runCatching{broker.prepare(JSONObject().put("url","https://service.example.test").put("requestId","same"))}.isFailure)
            assertTrue(broker.cancel("same"));assertTrue(runCatching{broker.open(pending)}.isFailure)
        }finally{broker.destroy();RoomNetworkBroker.setEnabled(context,true);room.program.deleteRecursively()}
    }
}
