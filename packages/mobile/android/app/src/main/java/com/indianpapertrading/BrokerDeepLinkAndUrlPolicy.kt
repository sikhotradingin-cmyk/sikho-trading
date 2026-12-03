package com.indianpapertrading

import java.net.URI
import java.net.URLDecoder

data class BrokerCallbackEvent(
    val broker: String,
    val status: String,
    val reason: String = ""
)

/**
 * Pure-JVM security policy for external HTTPS links and `sikhotrading://broker-callback` deep links.
 * Kept free of android.* imports so it is directly unit-tested by JUnit without Robolectric.
 */
object BrokerDeepLinkAndUrlPolicy {

    val DEFAULT_EXTERNAL_LINK_ALLOWED_HOSTS: Set<String> = setOf(
        "sikhotrading.in",
        "www.sikhotrading.in",
        "tradingview.com",
        "www.tradingview.com",
        "upstox.com",
        "www.upstox.com",
        "account.upstox.com",
        "api.upstox.com",
        "link.upstox.com",
        "fyers.in",
        "www.fyers.in",
        "myapi.fyers.in",
        "api.fyers.in",
        "api-t1.fyers.in",
        "open-account.fyers.in",
        "angelone.in",
        "www.angelone.in",
        "angel-one.onelink.me",
        "play.google.com"
    )

    private val ALLOWED_BROKERS = setOf("upstox", "fyers", "angelone")
    private val ALLOWED_STATUSES = setOf("success", "error")
    private val SAFE_REASON_REGEX = Regex("^[a-z0-9_]{1,48}$")
    private val SAFE_HOST_REGEX = Regex("^[a-z0-9.-]{3,128}$")

    fun resolveAllowedHosts(extraHostsCsv: String = ""): Set<String> {
        if (extraHostsCsv.isBlank()) return DEFAULT_EXTERNAL_LINK_ALLOWED_HOSTS
        val merged = LinkedHashSet(DEFAULT_EXTERNAL_LINK_ALLOWED_HOSTS)
        extraHostsCsv.split(",").forEach { raw ->
            val host = raw.trim().lowercase()
            if (host.isNotEmpty() && SAFE_HOST_REGEX.matches(host) && !host.startsWith(".") && !host.endsWith(".")) {
                merged.add(host)
            }
        }
        return merged
    }

    /**
     * Validates a link the WebView wants to hand to the system browser.
     * Strictly HTTPS only, exact host match (no suffix bypass), no credentials, no custom ports.
     */
    fun isAllowedExternalUrl(
        rawUrl: String?,
        allowedHosts: Set<String> = DEFAULT_EXTERNAL_LINK_ALLOWED_HOSTS
    ): Boolean {
        if (rawUrl.isNullOrBlank()) return false
        return try {
            val uri = URI(rawUrl.trim())
            if (uri.scheme?.lowercase() != "https") return false
            if (!uri.rawUserInfo.isNullOrEmpty()) return false
            val port = uri.port
            if (port != -1 && port != 443) return false
            val host = uri.host?.lowercase() ?: return false
            allowedHosts.contains(host)
        } catch (_: Exception) {
            false
        }
    }

    /**
     * Parses `sikhotrading://broker-callback?broker=<id>&status=success|error[&reason=...]`.
     * Only whitelisted broker IDs, status values, and sanitized error reason codes are extracted.
     * Authorization codes, access tokens, and unknown parameters are deliberately ignored.
     */
    fun parseBrokerCallbackUri(rawUri: String?): BrokerCallbackEvent? {
        if (rawUri.isNullOrBlank()) return null
        return try {
            val uri = URI(rawUri.trim())
            if (uri.scheme?.lowercase() != "sikhotrading") return null
            if (uri.host?.lowercase() != "broker-callback") return null

            val params = parseQueryParams(uri.rawQuery)
            val broker = params["broker"]?.trim()?.lowercase() ?: return null
            val status = params["status"]?.trim()?.lowercase() ?: return null
            if (broker !in ALLOWED_BROKERS) return null
            if (status !in ALLOWED_STATUSES) return null

            val rawReason = params["reason"]?.trim()?.lowercase().orEmpty()
            val reason = if (rawReason.isNotEmpty() && SAFE_REASON_REGEX.matches(rawReason)) rawReason else ""
            BrokerCallbackEvent(broker = broker, status = status, reason = reason)
        } catch (_: Exception) {
            null
        }
    }

    private fun parseQueryParams(rawQuery: String?): Map<String, String> {
        if (rawQuery.isNullOrBlank()) return emptyMap()
        val result = HashMap<String, String>()
        rawQuery.split("&").forEach { pair ->
            if (pair.isBlank()) return@forEach
            val idx = pair.indexOf('=')
            val key = if (idx >= 0) pair.substring(0, idx) else pair
            val value = if (idx >= 0) pair.substring(idx + 1) else ""
            val decodedKey = URLDecoder.decode(key, "UTF-8").lowercase()
            // Strictly ignore sensitive query keys so they are never even parsed into memory maps.
            if (decodedKey == "broker" || decodedKey == "status" || decodedKey == "reason") {
                result[decodedKey] = URLDecoder.decode(value, "UTF-8")
            }
        }
        return result
    }
}
