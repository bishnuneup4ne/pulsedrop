package com.bylane.app.diag

import java.net.URLDecoder
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The prefilled issue is the one place report text may enter a URL, and only on a user tap.
 * These tests pin the contract: redacted, capped, and addressed to this project's tracker.
 */
class CrashIssueLinkTest {

    private val report = """
        **Detected:** 2027-01-02 21:27:31
        | App | 3.0.0 (build 16) |
        java.lang.NullPointerException: boom at 192.168.1.42:8080
            at com.bylane.app.Radar.scan(Radar.kt:12)
        path /data/user/0/com.pulsedrop.app/files/secret.txt pin=123456
        token=ghp_1234567890abcdefghijklmnopqrstuv user@example.com
        peer fe80::1ff:fe23:4567
    """.trimIndent()

    @Test
    fun `redaction removes paths addresses pins tokens and emails`() {
        val redacted = CrashIssueLink.redact(report)
        for (leak in listOf(
            "192.168.1.42", "/data/user", "123456", "ghp_", "user@example.com", "fe80::"
        )) {
            assertFalse("leaked $leak in:\n$redacted", redacted.contains(leak))
        }
        assertTrue(redacted.contains("NullPointerException"))
        assertTrue(redacted.contains("2027-01-02 21:27:31"))
    }

    @Test
    fun `url is the bylane new issue form with encoded title and body`() {
        val url = CrashIssueLink.url(report)
        assertTrue(url.startsWith("https://github.com/bishnuneup4ne/bylane/issues/new?title="))
        val body = URLDecoder.decode(url.substringAfter("&body="), "UTF-8")
        assertEquals(CrashIssueLink.redact(report), body)
        val title = URLDecoder.decode(
            url.substringAfter("?title=").substringBefore("&body="), "UTF-8"
        )
        assertEquals("Crash: java.lang.NullPointerException", title)
    }

    @Test
    fun `body is length capped with a truncation note`() {
        val huge = "java.lang.RuntimeException\n" + "x".repeat(50_000)
        val redacted = CrashIssueLink.redact(huge)
        assertTrue(redacted.length < 6_500)
        assertTrue(redacted.contains("truncated for the issue link"))
    }

    @Test
    fun `title falls back when no exception line exists`() {
        assertEquals("Crash report", CrashIssueLink.title("something odd happened"))
    }
}
