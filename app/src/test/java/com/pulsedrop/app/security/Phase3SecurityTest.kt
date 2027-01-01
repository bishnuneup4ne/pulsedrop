package com.pulsedrop.app.security

import androidx.biometric.BiometricManager
import com.pulsedrop.app.ui.components.SecureWindowRefCount
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Phase 3 pure logic: provider choice, biometric policy, FLAG_SECURE refcount. */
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
    fun `biometric gate allows when lock is off regardless of hardware`() {
        assertEquals(
            BiometricGate.Decision.ALLOW,
            BiometricGate.decide(lockEnabled = false, BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE)
        )
        assertEquals(
            BiometricGate.Decision.ALLOW,
            BiometricGate.decide(lockEnabled = false, BiometricManager.BIOMETRIC_SUCCESS)
        )
    }

    @Test
    fun `biometric gate prompts only when an authenticator is ready`() {
        assertEquals(
            BiometricGate.Decision.PROMPT,
            BiometricGate.decide(lockEnabled = true, BiometricManager.BIOMETRIC_SUCCESS)
        )
        // Lock on but nothing enrolled: deny, never silently allow.
        assertEquals(
            BiometricGate.Decision.DENY_UNAVAILABLE,
            BiometricGate.decide(lockEnabled = true, BiometricManager.BIOMETRIC_ERROR_NONE_ENROLLED)
        )
        assertEquals(
            BiometricGate.Decision.DENY_UNAVAILABLE,
            BiometricGate.decide(lockEnabled = true, BiometricManager.BIOMETRIC_ERROR_NO_HARDWARE)
        )
    }

    @Test
    fun `authenticator combination matches what each API level supports`() {
        val strong = BiometricManager.Authenticators.BIOMETRIC_STRONG
        val weak = BiometricManager.Authenticators.BIOMETRIC_WEAK
        val credential = BiometricManager.Authenticators.DEVICE_CREDENTIAL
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
