package com.bylane.app.diag

import java.net.URLEncoder

/**
 * Builds the prefilled GitHub issue a user may choose to file from the crash screen.
 *
 * This is deliberately not automatic reporting: filing an issue needs a GitHub account, and a
 * token compiled into an APK would be the same key in every copy. Nothing is sent by the app.
 * Only when the user taps "Report on GitHub" does the browser open GitHub's new-issue form with
 * the title and body below already filled in; the user reviews, edits and submits it there.
 *
 * The body is redacted before it ever reaches a URL (paths, IP addresses, PINs, tokens, email
 * addresses) and length-capped, because a URL can sit in browser history. The full, unredacted
 * report stays on the phone and remains available through copy/share on the crash screen.
 */
internal object CrashIssueLink {

    private const val NEW_ISSUE_URL = "https://github.com/bishnuneup4ne/bylane/issues/new"
    private const val MAX_BODY_CHARS = 6_000
    private const val MAX_TITLE_CHARS = 120

    private val redactions: List<Pair<Regex, String>> = listOf(
        // GitHub / bearer / generic secret assignments, before anything else can keep a fragment.
        Regex("""(?i)\b(ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b""") to "[redacted-token]",
        Regex("""(?i)\bgithub_pat_[A-Za-z0-9_]{20,}\b""") to "[redacted-token]",
        Regex("""(?i)\bBearer\s+\S+""") to "Bearer [redacted-token]",
        Regex("""(?i)\b(token|api[_-]?key|secret|password|passwd|authorization)\b\s*[:=]\s*\S+""")
            to "$1=[redacted]",
        // Pairing PINs, in the shapes logs and URLs actually carry them.
        Regex("""(?i)\b(pin)\b\s*[:=]?\s*\d{4,8}\b""") to "$1=[redacted]",
        // Email addresses.
        Regex("""\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b""") to "[redacted-email]",
        // Filesystem paths that name the user, the app sandbox or shared storage.
        Regex("""(?i)(/data/(?:user|data)/\d*/[^\s"')\]]+|/storage/emulated/\d+/[^\s"')\]]+|/sdcard/[^\s"')\]]+|/home/[^/\s"')\]]+/[^\s"')\]]*)""")
            to "[redacted-path]",
        Regex("""(?i)\b[A-Za-z]:\\Users\\[^\s"')\]]+""") to "[redacted-path]",
        // LAN / public addresses, with or without a port.
        Regex("""\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b""") to "[redacted-ip]",
        Regex("""(?i)\b(?=[0-9a-f:]*[a-f])[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7}\b""") to "[redacted-ip]",
        // Long hex/base64 blobs: keys, hashes and session ids have no place in an issue URL.
        Regex("""\b[0-9a-fA-F]{32,}\b""") to "[redacted-hex]",
        Regex("""\b[A-Za-z0-9+/=_-]{40,}\b""") to "[redacted-blob]"
    )

    /** The report as it may appear in a URL: redacted and capped. */
    internal fun redact(report: String): String {
        var out = report
        for ((pattern, replacement) in redactions) out = pattern.replace(out, replacement)
        if (out.length > MAX_BODY_CHARS) {
            out = out.substring(0, MAX_BODY_CHARS) + "\n\n… truncated for the issue link; " +
                "the full report is still on the phone (Copy report on the crash screen)."
        }
        return out
    }

    /** A title naming the failure, never the device. */
    internal fun title(report: String): String {
        val exception = report.lineSequence()
            .map { it.trim() }
            .firstOrNull { it.contains("Exception") || it.contains("Error") }
            ?.substringBefore(":")
            ?.take(MAX_TITLE_CHARS - "Crash: ".length)
            ?.takeIf { it.isNotBlank() }
        return if (exception == null) "Crash report" else "Crash: $exception"
    }

    /** GitHub new-issue URL with redacted title/body prefilled; the user submits it there. */
    internal fun url(report: String): String {
        val title = URLEncoder.encode(title(report), "UTF-8")
        val body = URLEncoder.encode(redact(report), "UTF-8")
        return "$NEW_ISSUE_URL?title=$title&body=$body"
    }
}
