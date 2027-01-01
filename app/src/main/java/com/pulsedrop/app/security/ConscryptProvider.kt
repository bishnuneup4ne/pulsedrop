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

    /**
     * True on a host JVM running the unit tests, never on a device: Robolectric is a
     * testImplementation dependency, so its classes are not in the APK. Checked by name
     * (without initialising the class) so production code gains no test dependency.
     *
     * Skipping there matters twice over. The bundled conscrypt-android native library
     * is built for Android ABIs and cannot load on the host JVM, and Robolectric has
     * already installed its own JVM Conscrypt provider before Application.onCreate
     * runs — inserting a second one from the app classloader would shadow it in the
     * JVM-global provider list and break later JCA/SSL lookups in unrelated tests.
     */
    internal fun isUnitTestEnvironment(): Boolean = try {
        Class.forName("org.robolectric.Robolectric", false, javaClass.classLoader)
        true
    } catch (_: Throwable) {
        false
    }

    /** Returns true if bundled Conscrypt is now the first provider. */
    fun install(): Boolean {
        if (isUnitTestEnvironment()) return false
        return try {
            val names = Security.getProviders().map { it.name }
            if (!shouldInstall(names)) return true
            // Ask before constructing/inserting: newProvider() throws
            // UnsatisfiedLinkError when the native library cannot load, and a
            // provider must never be left half-registered at position 1.
            if (!Conscrypt.isAvailable()) return false
            Security.insertProviderAt(Conscrypt.newProvider(), 1) != -1
        } catch (_: Throwable) {
            // UnsatisfiedLinkError / NoClassDefFoundError on exotic devices:
            // platform TLS still works, just without the PQC guarantee.
            false
        }
    }
}
