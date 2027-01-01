package com.pulsedrop.app.security

import java.security.Security
import org.conscrypt.Conscrypt

/**
 * Bundled Conscrypt as the top JCA provider (Phase 3).
 *
 * Why: the phone's built-in Conscrypt module decides whether TLS offers the
 * post-quantum hybrid group X25519MLKEM768, and that varies by device and
 * module version. The bundled build (2.10.0) offers it by default (since
 * 2.7.0), so HTTPS from this app is quantum-hybrid regardless of the OS
 * module. It also gives every supported device the same TLS behaviour.
 *
 * Failure is non-fatal by design: if the native library cannot load on some
 * device, the app must still start and fall back to the platform provider
 * rather than crash in Application.onCreate.
 */
object ConscryptProvider {

    /** Pure decision, unit-tested: install unless a Conscrypt provider is already first. */
    fun shouldInstall(existingProviderNames: List<String>): Boolean =
        existingProviderNames.firstOrNull()?.equals("Conscrypt", ignoreCase = true) != true

    /** Returns true if bundled Conscrypt is now the first provider. */
    fun install(): Boolean {
        return try {
            val names = Security.getProviders().map { it.name }
            if (!shouldInstall(names)) return true
            Security.insertProviderAt(Conscrypt.newProvider(), 1) != -1
        } catch (_: Throwable) {
            // UnsatisfiedLinkError / NoClassDefFoundError on exotic devices:
            // platform TLS still works, just without the PQC guarantee.
            false
        }
    }
}
