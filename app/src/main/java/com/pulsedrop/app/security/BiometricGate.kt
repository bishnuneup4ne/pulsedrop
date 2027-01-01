package com.pulsedrop.app.security

import android.annotation.SuppressLint
import android.os.Build
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricPrompt
import androidx.core.content.ContextCompat
import androidx.fragment.app.FragmentActivity

/**
 * Opt-in app lock (Phase 3): gate sensitive actions (changing/regenerating
 * the browser PIN, opening paired devices) behind biometrics or the device
 * credential, when the user has turned the lock on.
 *
 * The decision logic is pure and unit-tested; only [authenticate] touches
 * Android. Policy:
 * - Lock off: always allow (no behaviour change for existing users).
 * - Lock on + authenticator available: prompt.
 * - Lock on + nothing enrolled / no hardware: deny the sensitive action and
 *   tell the user why, rather than silently allowing it — silently allowing
 *   would make the lock theatre. Turning the lock off also requires passing
 *   the gate, so a borrowed unlocked phone cannot just switch it off; if the
 *   user removes all biometrics from system settings they can still use the
 *   device credential where the API level supports combining it.
 */
object BiometricGate {

    enum class Decision { ALLOW, PROMPT, DENY_UNAVAILABLE }

    // androidx.biometric values, spelled as literals so the pure logic below never
    // class-loads BiometricManager: these run in plain JUnit (no Robolectric, no
    // hardware, no AndroidKeyStore), where touching the androidx class — whose
    // constants chain into android.hardware.biometrics stubs — is not safe to
    // rely on. BIOMETRIC_SUCCESS = 0; Authenticators.BIOMETRIC_STRONG = 0x000F,
    // BIOMETRIC_WEAK = 0x00FF, DEVICE_CREDENTIAL = 0x8000.
    private const val BIOMETRIC_SUCCESS = 0
    private const val AUTHENTICATOR_STRONG = 0x000F
    private const val AUTHENTICATOR_WEAK = 0x00FF
    private const val AUTHENTICATOR_DEVICE_CREDENTIAL = 0x8000

    /**
     * [canAuthenticateCode] is a BiometricManager.BIOMETRIC_* result code,
     * passed as an Int so this stays testable without Android.
     */
    fun decide(lockEnabled: Boolean, canAuthenticateCode: Int): Decision {
        if (!lockEnabled) return Decision.ALLOW
        return if (canAuthenticateCode == BIOMETRIC_SUCCESS) {
            Decision.PROMPT
        } else {
            Decision.DENY_UNAVAILABLE
        }
    }

    /**
     * Authenticators to offer. BIOMETRIC_STRONG | DEVICE_CREDENTIAL is only
     * supported from API 30; on 28-29 the combination throws, and below 28
     * only weak biometrics are available through the compat prompt.
     */
    fun authenticatorsForSdk(sdkInt: Int): Int = when {
        sdkInt >= 30 -> AUTHENTICATOR_STRONG or AUTHENTICATOR_DEVICE_CREDENTIAL
        sdkInt >= 28 -> AUTHENTICATOR_STRONG
        else -> AUTHENTICATOR_WEAK
    }

    /** Whether a negative ("Cancel") button is required for this SDK/authenticator set. */
    fun needsNegativeButton(sdkInt: Int): Boolean = sdkInt < 30

    // WrongConstant: the authenticator set is computed by authenticatorsForSdk()
    // (unit-tested per API level), so lint cannot see it is a valid @IntDef combo.
    @SuppressLint("WrongConstant")
    fun authenticate(
        activity: FragmentActivity,
        lockEnabled: Boolean,
        title: String,
        subtitle: String,
        onResult: (Boolean) -> Unit
    ) {
        val authenticators = authenticatorsForSdk(Build.VERSION.SDK_INT)
        val code = BiometricManager.from(activity).canAuthenticate(authenticators)
        when (decide(lockEnabled, code)) {
            Decision.ALLOW -> onResult(true)
            Decision.DENY_UNAVAILABLE -> onResult(false)
            Decision.PROMPT -> {
                val prompt = BiometricPrompt(
                    activity,
                    ContextCompat.getMainExecutor(activity),
                    object : BiometricPrompt.AuthenticationCallback() {
                        override fun onAuthenticationSucceeded(
                            result: BiometricPrompt.AuthenticationResult
                        ) = onResult(true)

                        override fun onAuthenticationError(errorCode: Int, errString: CharSequence) =
                            onResult(false)
                        // onAuthenticationFailed (one bad finger) is not terminal:
                        // the prompt stays up for another try.
                    }
                )
                val builder = BiometricPrompt.PromptInfo.Builder()
                    .setTitle(title)
                    .setSubtitle(subtitle)
                    .setAllowedAuthenticators(authenticators)
                if (needsNegativeButton(Build.VERSION.SDK_INT)) {
                    builder.setNegativeButtonText("Cancel")
                }
                prompt.authenticate(builder.build())
            }
        }
    }
}
