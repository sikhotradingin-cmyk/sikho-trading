package com.indianpapertrading

import org.junit.Assert.*
import org.junit.Test

class BrokerDeepLinkAndUrlPolicyTest {

    @Test
    fun parsesValidBrokerCallbackAndIgnoresSecrets() {
        val parsed = BrokerDeepLinkAndUrlPolicy.parseBrokerCallbackUri(
            "sikhotrading://broker-callback?broker=upstox&status=success&code=SECRET_CODE&token=SECRET_TOK"
        )
        assertNotNull(parsed)
        assertEquals("upstox", parsed!!.broker)
        assertEquals("success", parsed.status)
        assertEquals("", parsed.reason)
    }

    @Test
    fun parsesErrorCallbackWithSanitizedReason() {
        val parsed = BrokerDeepLinkAndUrlPolicy.parseBrokerCallbackUri(
            "sikhotrading://broker-callback?broker=FYERS&status=error&reason=user_cancelled"
        )
        assertNotNull(parsed)
        assertEquals("fyers", parsed!!.broker)
        assertEquals("error", parsed.status)
        assertEquals("user_cancelled", parsed.reason)
    }

    @Test
    fun rejectsUnknownBrokerStatusSchemeOrInjectedReason() {
        assertNull(BrokerDeepLinkAndUrlPolicy.parseBrokerCallbackUri("https://sikhotrading.in/broker-callback?broker=upstox&status=success"))
        assertNull(BrokerDeepLinkAndUrlPolicy.parseBrokerCallbackUri("sikhotrading://other-host?broker=upstox&status=success"))
        assertNull(BrokerDeepLinkAndUrlPolicy.parseBrokerCallbackUri("sikhotrading://broker-callback?broker=evilbroker&status=success"))
        assertNull(BrokerDeepLinkAndUrlPolicy.parseBrokerCallbackUri("sikhotrading://broker-callback?broker=upstox&status=pending"))

        assertNull(
            BrokerDeepLinkAndUrlPolicy.parseBrokerCallbackUri(
                "sikhotrading://broker-callback?broker=upstox&status=error&reason=bad<script>alert(1)</script>"
            )
        )

        val withBadReason = BrokerDeepLinkAndUrlPolicy.parseBrokerCallbackUri(
            "sikhotrading://broker-callback?broker=upstox&status=error&reason=bad%3Cscript%3Ealert(1)%3C%2Fscript%3E"
        )
        assertNotNull(withBadReason)
        assertEquals("", withBadReason!!.reason)
    }

    @Test
    fun externalUrlAllowlistEnforcesHttpsAndApprovedBrokerHosts() {
        val allowed = listOf(
            "https://sikhotrading.in/privacy",
            "https://www.tradingview.com/",
            "https://api.upstox.com/v2/login/authorization/dialog?client_id=abc",
            "https://upstox.com/open-demat-account/",
            "https://link.upstox.com/abc",
            "https://api-t1.fyers.in/api/v3/generate-authcode",
            "https://fyers.in/",
            "https://angelone.in/",
            "https://angel-one.onelink.me/abc",
            "https://play.google.com/store/apps/details?id=com.indianpapertrading"
        )
        for (url in allowed) {
            assertTrue("Expected allowed: $url", BrokerDeepLinkAndUrlPolicy.isAllowedExternalUrl(url))
        }

        val rejected = listOf(
            "http://api.upstox.com/v2/login",
            "https://upstox.com.evil.tld/phish",
            "https://evil.com/redirect",
            "javascript:alert(1)",
            "https://user:pass@api.upstox.com/v2/login",
            "https://api.upstox.com:8443/v2/login"
        )
        for (url in rejected) {
            assertFalse("Expected rejected: $url", BrokerDeepLinkAndUrlPolicy.isAllowedExternalUrl(url))
        }
    }

    @Test
    fun extraConfiguredHostsExtendAllowlistSafely() {
        val hosts = BrokerDeepLinkAndUrlPolicy.resolveAllowedHosts("partner.upstox.com, bad host!, .leadingdot.com")
        assertTrue(hosts.contains("partner.upstox.com"))
        assertFalse(hosts.contains("bad host!"))
        assertFalse(hosts.contains(".leadingdot.com"))
        assertTrue(BrokerDeepLinkAndUrlPolicy.isAllowedExternalUrl("https://partner.upstox.com/ref", hosts))
    }
}
