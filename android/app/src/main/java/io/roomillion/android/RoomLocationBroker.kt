package io.roomillion.android

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.location.Geocoder
import android.location.Location
import android.location.LocationManager
import android.location.LocationRequest
import android.os.Build
import android.os.Handler
import android.os.Looper
import org.json.JSONObject
import java.util.Locale
import java.util.concurrent.Executors
import kotlin.math.max
import kotlin.math.round

internal data class RoomPosition(val latitude: Double, val longitude: Double, val accuracy: Double,
    val timestamp: Long, val city: String = "", val region: String = "", val country: String = "")

internal fun interface RoomLocationProvider {
    /** The returned function cancels both location and any pending address lookup. */
    fun get(reply: (Result<RoomPosition>) -> Unit): () -> Unit
}

/** Per-page, foreground-only single fixes. No watch API, shared cache or precise coordinates. */
internal class RoomLocationBroker(private val room: InstalledRoom, private val grants: RoomGrants,
    private val foreground: () -> Boolean, private val requestPermission: ((Boolean) -> Unit) -> Unit,
    private val provider: RoomLocationProvider) {
    private val handler = Handler(Looper.getMainLooper())
    private var pending: ((Result<JSONObject>) -> Unit)? = null
    private var stop: (() -> Unit)? = null
    private var generation = 0
    fun get(options: JSONObject, reply: (Result<JSONObject>) -> Unit) {
        require(grants.location && RoomCredentialStore.declared(room, "location").contains("approximate")) { "请在房间权限中允许获取大致位置" }
        check(foreground()) { "请在前台打开房间后获取位置" }
        require(options.keys().asSequence().all { it == "timeoutMs" }) { "定位选项只支持 timeoutMs" }
        val value = options.opt("timeoutMs") ?: 20_000
        require(value is Number && value.toDouble() == value.toInt().toDouble() && value.toInt() in 1000..30_000) { "定位超时需为 1000–30000 毫秒整数" }
        check(pending == null) { "正在获取位置，请稍候" }
        val current = ++generation
        pending = reply
        handler.postDelayed({ finish(current, Result.failure(IllegalStateException("定位超时，请在手机设置开启定位，或手动填写城市"))) }, value.toLong())
        try {
            requestPermission { allowed ->
                if (generation != current || pending == null) return@requestPermission
                if (!allowed || !foreground()) { finish(current, Result.failure(SecurityException("未获准定位；可以手动填写城市"))); return@requestPermission }
                try {
                    val cancel = provider.get { result -> handler.post {
                        if (!foreground()) finish(current, Result.failure(IllegalStateException("房间已离开前台，定位已取消")))
                        else finish(current, result.mapCatching(::publicPosition))
                    } }
                    if (pending == null || generation != current) cancel() else stop = cancel
                } catch (error: Exception) { finish(current, Result.failure(error)) }
            }
        } catch (error: Exception) { finish(current, Result.failure(error)) }
    }
    fun cancel() { finish(generation, Result.failure(IllegalStateException("定位已取消，请回到房间后重试"))) }
    private fun finish(current: Int, result: Result<JSONObject>) {
        if (current != generation) return
        val reply = pending ?: return
        pending = null; generation++; handler.removeCallbacksAndMessages(null)
        runCatching { stop?.invoke() }; stop = null; reply(result)
    }
    private fun publicPosition(position: RoomPosition): JSONObject {
        require(position.latitude.isFinite() && position.latitude in -90.0..90.0 && position.longitude.isFinite() && position.longitude in -180.0..180.0 &&
            position.accuracy.isFinite() && position.accuracy >= 0 && kotlin.math.abs(System.currentTimeMillis() - position.timestamp) <= 120_000) { "未获得近期有效位置，请重试或手动填写城市" }
        return JSONObject().put("latitude", round(position.latitude * 100) / 100).put("longitude", round(position.longitude * 100) / 100)
            .put("accuracy", max(1600.0, position.accuracy)).put("timestamp", position.timestamp).put("approximate", true)
            .put("city", position.city.take(100)).put("region", position.region.take(100)).put("country", position.country.take(100))
    }
}

/** Uses Android system providers, including devices without Google Play services. */
internal class AndroidRoomLocationProvider(private val context: Context) : RoomLocationProvider {
    companion object { private val geocoding = Executors.newFixedThreadPool(2) }
    @SuppressLint("MissingPermission")
    override fun get(reply: (Result<RoomPosition>) -> Unit): () -> Unit {
        check(context.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED) { "未获准访问大致位置" }
        val manager = context.getSystemService(LocationManager::class.java)
        check(manager.isLocationEnabled) { "手机定位已关闭，请在系统设置中开启，或手动填写城市" }
        val handler = Handler(Looper.getMainLooper())
        val listeners = mutableListOf<android.location.LocationListener>()
        var cancelled = false; var located = false
        fun deliver(location: Location, city: String = "", region: String = "", country: String = "") {
            if (!cancelled) reply(Result.success(RoomPosition(location.latitude, location.longitude, location.accuracy.toDouble(), location.time, city, region, country)))
        }
        fun located(location: Location?) {
            if (cancelled || located || location == null || android.os.SystemClock.elapsedRealtimeNanos() - location.elapsedRealtimeNanos > 120_000_000_000) return
            located = true; listeners.forEach { runCatching { manager.removeUpdates(it) } }
            // Reverse geocoding is optional. Coordinates alone can locate weather;
            // never block the main thread or require Google Play services.
            if (!RoomNetworkBroker.enabled(context) || !Geocoder.isPresent()) { deliver(location); return }
            handler.postDelayed({ deliver(location) }, 3000)
            fun address(addresses: List<android.location.Address>) { handler.post {
                val address = addresses.firstOrNull()
                deliver(location, address?.locality ?: address?.subAdminArea ?: "", address?.adminArea ?: "", address?.countryName ?: "")
            } }
            val coder = Geocoder(context, Locale.SIMPLIFIED_CHINESE)
            val latitude = round(location.latitude * 100) / 100
            val longitude = round(location.longitude * 100) / 100
            if (Build.VERSION.SDK_INT >= 33) {
                try { coder.getFromLocation(latitude, longitude, 1, object : Geocoder.GeocodeListener {
                    override fun onGeocode(addresses: MutableList<android.location.Address>) = address(addresses)
                    override fun onError(errorMessage: String?) { handler.post { deliver(location) } }
                }) } catch (_: Exception) { deliver(location) }
            } else geocoding.execute {
                @Suppress("DEPRECATION") val addresses = runCatching { coder.getFromLocation(latitude, longitude, 1) }.getOrNull().orEmpty()
                address(addresses)
            }
        }
        val providers = manager.getProviders(true).filter { it in setOf("fused", LocationManager.NETWORK_PROVIDER, LocationManager.GPS_PROVIDER) }
        check(providers.isNotEmpty()) { "手机没有可用的定位服务，请手动填写城市" }
        for (provider in providers) {
            // Do not let a provider consume its one-shot reply with an old cached
            // fix: the caller may have moved to another city since the last query.
            val request = LocationRequest.Builder(0).setMaxUpdates(1).setDurationMillis(20_000)
                .setQuality(LocationRequest.QUALITY_BALANCED_POWER_ACCURACY).build()
            val listener = android.location.LocationListener { location -> located(location) }; listeners.add(listener)
            runCatching { manager.requestLocationUpdates(provider, request, context.mainExecutor, listener) }
        }
        return { cancelled = true; handler.removeCallbacksAndMessages(null); listeners.forEach { runCatching { manager.removeUpdates(it) } } }
    }
}
