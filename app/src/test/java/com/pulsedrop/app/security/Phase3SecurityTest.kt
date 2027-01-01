package com.pulsedrop.app.security

import com.pulsedrop.app.ui.components.SecureWindowRefCount
import java.security.Security
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Phase 3 pure logic: provider choice, biometric policy, FLAG_SECURE refcount.
 *
 * Plain JUnit on purpose — no Robolectric runner. Nothing here needs the Android
 * framework, biometric hardware or AndroidKeyStore, and a Robolectric runner would
 * instantiate PulseDropApp, dragging app-startup side effects into a logic test.
 * For the same reason the androidx.biometric result codes are spelled as literals
 * (BIOMETRIC_SUCCESS = 0, BIOMETRIC_ERROR_NONE_ENROLLED = 11,
 * BIOMETRIC_ERROR_NO_HARDWARE = 12; Authenticators.BIOMETRIC_STRONG = 0x000F,
 * BIOMETRIC_WEAK = 0x00FF, DEVICE_CREDENTIAL = 0x8000) instead of referencing
 * BiometricManager, whose constants chain into android.hardware.biometrics stubs
 * that plain JUnit cannot class-load safely.
 */
class Phase3SecurityTest {

    @Test
    fun `conscrypt installs unless it is already the first provider`() {
        assertTrue(ConscryptProvider.shouldInstall(emptyList()))
        assertTrue(ConscryptProvider.shouldInstall(listOf("AndroidOpenSSL", "BC")))
        assertFalse(ConscryptProvider.shouldInstall(listOf("Conscrypt", "BC")))
        assertFalse(ConscryptProvider.shouldInstall(listOf("conscrypt")))
        // Conscrypt present but not first still needs installing at position 1.
        assertTrue(ConscryptProvider.shouldInstall(listOf("BC", "Conscrypt")))
    }

    @Test
    fun `conscrypt install is a no-op under unit tests and leaves providers untouched`() {
        // Robolectric is on the unit-test classpath (testImplementation) but never in
        // the APK, so install() must skip here: the bundled Android native library
        // cannot load on the host JVM, and registering anything at position 1 would
        // mutate the JVM-global provider list for every later test in this fork.
        assertTrue(ConscryptProvider.isUnitTestEnvironment())
        val before = Security.getProviders().map { it.name }
        assertFalse(ConscryptProvider.install())
        assertEquals(before, Security.getProviders().map { it.name })
    }

    @Test
    fun `biometric gate allows when lock is off regardless of hardware`() {
        assertEquals(
            BiometricGate.Decision.ALLOW,
            BiometricGate.decide(lockEnabled = false, canAuthenticateCode = 12)
        )
        assertEquals(
            BiometricGate.Decision.ALLOW,
            BiometricGate.decide(lockEnabled = false, canAuthenticateCode = 0)
        )
    }

    @Test
    fun `biometric gate prompts only when an authenticator is ready`() {
        assertEquals(
            BiometricGate.Decision.PROMPT,
            BiometricGate.decide(lockEnabled = true, canAuthenticateCode = 0)
        )
        // Lock on but nothing enrolled: deny, never silently allow.
        assertEquals(
            BiometricGate.Decision.DENY_UNAVAILABLE,
            BiometricGate.decide(lockEnabled = true, canAuthenticateCode = 11)
        )
        assertEquals(
            BiometricGate.Decision.DENY_UNAVAILABLE,
            BiometricGate.decide(lockEnabled = true, canAuthenticateCode = 12)
        )
    }

    @Test
    fun `authenticator combination matches what each API level supports`() {
        val strong = 0x000F
        val weak = 0x00FF
        val credential = 0x8000
        assertEquals(weak, BiometricGate.authenticatorsForSdk(24))
        assertEquals(weak, BiometricGate.authenticatorsForSdk(27))
        assertEquals(strong, BiometricGate.authenticatorsForSdk(28))
        assertEquals(strong, BiometricGate.authenticatorsForSdk(29))
        assertEquals(strong or credential, BiometricGate.authenticatorsForSdk(30))
        assertEquals(strong or credential, BiometricGate.authenticatorsForSdk(36))
        assertTrue(BiometricGate.needsNegativeButton(29))
        assertFalse(BiometricGate.needsNegativeButton(30))
    }

    @Test
    fun `secure window flag is reference counted`() {
        val ref = SecureWindowRefCount()
        assertTrue("first acquire sets the flag", ref.acquire())
        assertFalse("second acquire does not re-set", ref.acquire())
        assertFalse("first release must not clear under the second surface", ref.release())
        assertTrue("last release clears", ref.release())
        assertTrue("re-acquire after clear sets again", ref.acquire())
    }
}
